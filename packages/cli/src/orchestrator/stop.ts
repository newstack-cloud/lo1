import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceConfig } from "@lo1/sdk";
import { createLog } from "../debug";
import { loadWorkspaceConfig } from "../config/loader";
import { findPlannedService, type PlannedServices } from "../discovery/ports";
import {
  buildEndpointRegistry,
  buildServiceEnv,
  type EndpointRegistry,
} from "../discovery/registry";
import { composeDown, removeComposeNetwork } from "../runner/compose";
import { networkId } from "../compose/generate";
import { isTreeAlive, stopProcessTree } from "../runner/process-tree";
import { executeHook } from "../hooks/executor";
import {
  readState as defaultReadState,
  removeState as defaultRemoveState,
  writeState,
} from "./state";
import { loadPlannedEnv } from "./load";
import type { ServiceHandle } from "./service";
import type {
  OrchestratorDeps,
  OrchestratorEvent,
  StopOptions,
  ServiceState,
  WorkspaceState,
} from "./types";

const debug = createLog("orchestrator");

const defaultExec = promisify(execFile);

export type StopDeps = Pick<
  OrchestratorDeps,
  "loadConfig" | "composeDown" | "executeHook" | "readState" | "removeState"
> & {
  exec?: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  removeNetwork: (projectName: string, networkKey: string) => Promise<void>;
  /** How long to wait for a plugin to say what a process's variables were. */
  planTimeoutMs: number;
};

function createDefaultStopDeps(): StopDeps {
  return {
    loadConfig: loadWorkspaceConfig,
    composeDown,
    executeHook,
    readState: defaultReadState,
    removeState: defaultRemoveState,
    exec: defaultExec,
    removeNetwork: (project, key) => removeComposeNetwork(project, key),
    planTimeoutMs: 10_000,
  };
}

/**
 * Reconstruct ServiceHandles from persisted WorkspaceState.
 * Used for recovery (e.g. `lo1 down` from a separate terminal) or
 * stale-workspace cleanup before a fresh `lo1 up`.
 */
export function hydrateHandles(
  state: WorkspaceState,
  exec?: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
): ServiceHandle[] {
  const execFn = exec ?? defaultExec;
  return Object.entries(state.services).map(([name, svc]) =>
    hydrateHandle(name, svc, state.workspaceName, execFn),
  );
}

function hydrateHandle(
  name: string,
  svc: ServiceState,
  workspaceName: string,
  exec: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
): ServiceHandle {
  if (svc.runner === "process") {
    return {
      serviceName: name,
      type: "process",
      pid: svc.pid,
      running: true,
      async stop(timeoutMs = 5000) {
        if (svc.pid) await stopProcessTree(svc.pid, timeoutMs);
      },
    };
  }

  if (svc.runner === "container") {
    const id = svc.containerId ?? `lo1-${workspaceName}-${name}`;
    return {
      serviceName: name,
      type: "container",
      containerId: svc.containerId,
      running: true,
      async stop(timeoutMs = 10000) {
        const timeoutSec = String(Math.ceil(timeoutMs / 1000));
        try {
          await exec("docker", ["stop", "-t", timeoutSec, id]);
        } catch {
          // Container may have already stopped
        }
        try {
          await exec("docker", ["rm", id]);
        } catch {
          // Container may have already been removed
        }
      },
    };
  }

  // compose-runner services are managed by composeDown
  return {
    serviceName: name,
    type: "compose",
    running: true,
    async stop() {},
  };
}

/**
 * Processes recorded in the state file that the caller holds no handle for,
 * such as a service `lo1 restart` started while `lo1 up` was in the foreground.
 */
function untrackedProcessHandles(
  state: WorkspaceState,
  known: ServiceHandle[],
  exec: StopDeps["exec"],
): ServiceHandle[] {
  const knownPids = new Set(known.map((h) => h.pid).filter((pid) => pid !== undefined));
  return hydrateHandles(state, exec).filter(
    (h) => h.type === "process" && h.pid !== undefined && !knownPids.has(h.pid),
  );
}

/**
 * Stops the host processes and leaves the containers running. A later `lo1 down` reads the
 * state file, so those that stopped are taken out: something else could have their pids then.
 */
export async function stopHostProcesses(
  workspaceDir: string,
  handles: ServiceHandle[] = [],
): Promise<void> {
  const state = await defaultReadState(workspaceDir);
  const recorded = state ? untrackedProcessHandles(state, handles, undefined) : [];
  const processes = [...handles, ...recorded].filter(({ type }) => type === "process");
  await Promise.all(processes.map((handle) => handle.stop()));

  // Read again, as what `lo1 restart` recorded while the old ones stopped has to be kept.
  const latest = await defaultReadState(workspaceDir);
  if (!latest) return;
  const remaining = Object.entries(latest.services).filter(
    ([, { runner, pid }]) => runner !== "process" || (pid !== undefined && isTreeAlive(pid)),
  );
  await writeState({ ...latest, services: Object.fromEntries(remaining) }, workspaceDir);
}

export const REPLACED_MESSAGE = "Another lo1 up has replaced this run";

/**
 * Whether another run has the workspace now. That's only possible for a lo1 that was suspended
 * part-way: `lo1 down` went ahead without it, and `lo1 up` ran again before it was resumed.
 */
export async function isReplaced(
  readState: StopDeps["readState"],
  workspaceDir: string,
  runId: string | undefined,
): Promise<boolean> {
  const state = await readState(workspaceDir);
  return state !== null && state.runId !== runId;
}

/** Stops the host processes that this lo1 started, whatever has become of the rest of its run. */
export async function stopOwnProcesses(handles: ServiceHandle[] = []): Promise<void> {
  const running = handles.filter(({ type, running }) => type === "process" && running);
  await Promise.all(running.map((handle) => handle.stop()));
}

/** Removes the containers and network of a run whose services have already been stopped. */
export async function removeInfrastructure(
  saved: WorkspaceState,
  { clean = false }: { clean?: boolean } = {},
  deps: Pick<StopDeps, "composeDown" | "removeNetwork"> = createDefaultStopDeps(),
): Promise<void> {
  const { projectName, fileArgs, workspaceDir, workspaceName } = saved;
  await deps.composeDown({ projectName, fileArgs, cwd: workspaceDir, clean });
  await deps.removeNetwork(projectName, networkId(workspaceName));
}

type StopServicesContext = Omit<
  ServicePreStopContext,
  "handle" | "config" | "registry" | "plannedEnv"
> & {
  config: WorkspaceConfig | null;
  plannedServices?: PlannedServices;
  planTimeoutMs: number;
};

/** A plugin's own code may never finish, which mustn't keep services from being stopped. */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    const message = `the plugin took longer than ${timeoutMs / 1000}s`;
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a plugin's plan set for a service's process, for its preStop hook. Only the lo1 that
 * started it has that in memory. It can hold passwords, so it isn't in the state file, and
 * any other lo1 has to ask the plugin again.
 */
async function findPlannedEnv(
  { serviceName, plannedEnv }: ServiceHandle,
  {
    config,
    plannedServices = {},
    workspaceDir,
    planTimeoutMs,
    emit,
  }: StopServicesContext & { config: WorkspaceConfig },
): Promise<Record<string, string> | undefined> {
  const hasHook = Boolean(config.services[serviceName]?.hooks?.preStop);
  const isPlannedProcess = findPlannedService(plannedServices, serviceName)?.kind === "process";
  if (plannedEnv || !hasHook || !isPlannedProcess) return plannedEnv;

  try {
    const planned = loadPlannedEnv(serviceName, config, workspaceDir, emit);
    return await withTimeout(planned, planTimeoutMs);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({
      kind: "error",
      message: `The preStop hook of "${serviceName}" runs without its plugin's variables: ${message}`,
    });
    return undefined;
  }
}

/** Stops each service, running its preStop hook first while it is still running. */
async function stopServiceHandles(
  handles: ServiceHandle[],
  ctx: StopServicesContext,
): Promise<void> {
  if (handles.length === 0) return;

  const { config } = ctx;
  const registry = config && buildEndpointRegistry(config, ctx.plannedServices);
  ctx.emit({ kind: "phase", phase: "Stopping services" });
  for (const handle of handles) {
    // Finished init tasks and replaced processes have nothing left to stop.
    if (handle.type === "process" && !handle.running) continue;
    ctx.emit({ kind: "service", service: handle.serviceName, status: "stopping" });
    if (config && registry && handle.running) {
      const plannedEnv = await findPlannedEnv(handle, { ...ctx, config });
      await runServicePreStop({ ...ctx, handle, config, registry, plannedEnv });
    }
    await handle.stop();
    ctx.emit({ kind: "service", service: handle.serviceName, status: "stopped" });
  }
}

async function runWorkspacePreStop(
  { hooks }: WorkspaceConfig,
  { workspaceDir, executeHook, emit, signal }: StopServicesContext,
): Promise<void> {
  if (!hooks?.preStop) return;

  emit({ kind: "phase", phase: "Running preStop hook" });
  try {
    await executeHook("workspace:preStop", hooks.preStop, {
      cwd: workspaceDir,
      env: {},
      signal,
      onOutput: (output) => emit({ kind: "hook", hook: "preStop", output }),
    });
  } catch (err) {
    // The interruption ended the hook, so it hasn't failed.
    if (signal?.aborted) return debug("the workspace's preStop hook was interrupted");
    // Reported like a service's own preStop, so that a broken hook can't keep services running.
    const message = err instanceof Error ? err.message : String(err);
    emit({ kind: "error", message: `The workspace's preStop hook failed: ${message}` });
  }
}

export async function stopWorkspace(
  options: StopOptions,
  overrides: Partial<StopDeps> = {},
): Promise<void> {
  const deps = { ...createDefaultStopDeps(), ...overrides };
  const emit = options.onEvent ?? (() => {});
  const workspaceDir = options.workspaceDir ?? ".";
  debug("stopWorkspace: dir=%s", workspaceDir);

  emit({ kind: "phase", phase: "Reading workspace state" });
  const state = await deps.readState(workspaceDir);
  if (!state && !options.handles?.length) {
    emit({ kind: "phase", phase: "No running workspace found" });
    return;
  }

  const config = await deps.loadConfig().catch(() => null);
  const servicesContext = {
    config,
    workspaceDir,
    plannedServices: state?.plannedServices,
    pluginEnvVars: state?.pluginEnvVars ?? {},
    executeHook: deps.executeHook,
    planTimeoutMs: deps.planTimeoutMs,
    emit,
    signal: options.signal,
  };

  if (!state) {
    // Such as when .lo1 was deleted while `lo1 up` was running.
    emit({
      kind: "error",
      message: "The state file is missing, so shared infrastructure may be left running",
    });
    await stopServiceHandles(options.handles ?? [], servicesContext);
    return;
  }

  if (config) await runWorkspacePreStop(config, servicesContext);

  // Read again, as the hook could have run `lo1 restart`, which records a new process.
  const latest = (await deps.readState(workspaceDir)) ?? state;
  if (latest.runId !== state.runId) {
    emit({ kind: "phase", phase: REPLACED_MESSAGE });
    await stopOwnProcesses(options.handles);
    return;
  }

  const handles = options.handles
    ? [...options.handles, ...untrackedProcessHandles(latest, options.handles, deps.exec)]
    : hydrateHandles(latest, deps.exec);
  debug("stopWorkspace: %d handles to stop", handles.length);

  await stopServiceHandles(handles, servicesContext);

  // Read again, as a service's preStop hook can have restarted one that had already been stopped.
  const recorded = (await deps.readState(workspaceDir)) ?? latest;
  if (recorded.runId !== state.runId) {
    emit({ kind: "phase", phase: REPLACED_MESSAGE });
    return;
  }

  const restarted = untrackedProcessHandles(recorded, handles, deps.exec);
  await Promise.all(restarted.map((handle) => handle.stop()));

  const phase = options.clean
    ? "Removing infrastructure (volumes + orphans)"
    : "Stopping infrastructure";
  emit({ kind: "phase", phase });
  await deps.composeDown({
    projectName: state.projectName,
    fileArgs: state.fileArgs,
    cwd: state.workspaceDir,
    clean: options.clean,
  });
  await deps.removeNetwork(state.projectName, networkId(state.workspaceName));

  if (!(await isReplaced(deps.readState, workspaceDir, state.runId))) {
    await deps.removeState(workspaceDir);
  }
  emit({ kind: "phase", phase: "Stopped" });
}

export type ServicePreStopContext = {
  handle: ServiceHandle;
  config: WorkspaceConfig;
  workspaceDir: string;
  registry: EndpointRegistry;
  /** The plugin variables the service was started with, as its other hooks get them. */
  pluginEnvVars?: Record<string, string>;
  /** What a plugin's plan set for the process. The service's own `env` wins. */
  plannedEnv?: Record<string, string>;
  executeHook: OrchestratorDeps["executeHook"];
  emit: (event: OrchestratorEvent) => void;
  signal?: AbortSignal;
};

/**
 * Runs a service's preStop hook with the same environment its other hooks get.
 * A failing hook is reported but does not stop the rest of the teardown.
 */
export async function runServicePreStop(ctx: ServicePreStopContext): Promise<void> {
  const name = ctx.handle.serviceName;
  const declared = ctx.config.services[name];
  const command = declared?.hooks?.preStop;
  if (!command) return;
  const service = { ...declared, env: { ...ctx.plannedEnv, ...declared.env } };

  const consumerMode = ctx.handle.type === "process" ? "host" : "container";
  const pluginEnvVars = ctx.pluginEnvVars ?? {};
  const env = buildServiceEnv(name, service, ctx.config, ctx.registry, pluginEnvVars, consumerMode);

  try {
    await ctx.executeHook(`${name}:preStop`, command, {
      cwd: resolve(ctx.workspaceDir, service.path),
      env,
      signal: ctx.signal,
      onOutput: (output) => ctx.emit({ kind: "hook", hook: name, output }),
    });
  } catch (err) {
    // The interruption ended the hook, so it hasn't failed.
    if (ctx.signal?.aborted) return debug("%s's preStop hook was interrupted", name);
    const message = err instanceof Error ? err.message : String(err);
    ctx.emit({ kind: "error", message: `preStop hook for "${name}" failed: ${message}` });
  }
}
