import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { processEnvOf } from "../compose/plan";
import { createLog } from "../debug";
import { loadWorkspaceConfig } from "../config/loader";
import type { PlannedServices } from "../discovery/ports";
import {
  buildEndpointRegistry,
  buildServiceEnv,
  findLeftOut,
  type EndpointRegistry,
} from "../discovery/registry";
import { composeDown, removeComposeNetwork, removeComposeVolumes } from "../runner/compose";
import { networkId, projectId, readLastProject } from "../compose/generate";
import { isTreeAlive, stopProcessTree } from "../runner/process-tree";
import { executeHook } from "../hooks/executor";
import {
  readState as defaultReadState,
  removeState as defaultRemoveState,
  writeState,
} from "./state";
import { applyStartOptions, loadPlans } from "./load";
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
  removeVolumes: (projectName: string) => Promise<string[]>;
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
    removeVolumes: (project) => removeComposeVolumes(project),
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

type StopServicesContext = Omit<ServicePreStopContext, "handle" | "config" | "registry"> & {
  config: WorkspaceConfig | null;
  plannedServices?: PlannedServices;
  planTimeoutMs: number;
};

/**
 * What preStop hooks need to know about other services. The lo1 that started a service has its
 * variables in memory. They can hold passwords, so they aren't in the state file, and any other
 * lo1 has to ask the plugins again.
 */
async function loadHookRegistry(
  handles: ServiceHandle[],
  config: WorkspaceConfig,
  { plannedServices = {}, workspaceDir, planTimeoutMs: timeoutMs, emit }: StopServicesContext,
): Promise<EndpointRegistry> {
  const needsPlans = handles.some(
    ({ serviceName, running, env }) =>
      running && !env && config.services[serviceName]?.hooks?.preStop,
  );
  if (!needsPlans) return buildEndpointRegistry(config, plannedServices);

  const { plans, planFailures } = await loadPlans(
    { config, plugins: new Map() },
    { plannedServices, workspaceDir, emit, timeoutMs },
  );
  return { ...buildEndpointRegistry(config, plannedServices, plans), planFailures };
}

/** Stops each service, running its preStop hook first while it is still running. */
async function stopServiceHandles(
  handles: ServiceHandle[],
  ctx: StopServicesContext,
): Promise<void> {
  if (handles.length === 0) return;

  const { config } = ctx;
  ctx.emit({ kind: "phase", phase: "Stopping services" });
  const registry = config && (await loadHookRegistry(handles, config, ctx));
  for (const handle of handles) {
    // Finished init tasks and replaced processes have nothing left to stop.
    if (handle.type === "process" && !handle.running) continue;
    ctx.emit({ kind: "service", service: handle.serviceName, status: "stopping" });
    if (config && registry && handle.running) {
      await runServicePreStop({ ...ctx, handle, config, registry });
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

/**
 * The config, changed by the options in the state file that `lo1 up` ran with if there is one.
 * Null if the config can't be read.
 */
async function readStartedConfig(
  state: WorkspaceState | null,
  loadConfig: StopDeps["loadConfig"],
): Promise<WorkspaceConfig | null> {
  let declared: WorkspaceConfig;
  try {
    declared = await loadConfig();
  } catch {
    return null;
  }
  return state ? applyStartOptions(declared, state) : declared;
}

/**
 * Stops only the caller's own services, and says what may be left. There can be no state file
 * when .lo1 was deleted while `lo1 up` was running, for example.
 */
async function stopWithoutState(handles: ServiceHandle[], ctx: StopServicesContext): Promise<void> {
  ctx.emit({
    kind: "error",
    message: "The state file is missing, so shared infrastructure may be left running",
  });
  await stopServiceHandles(handles, ctx);
}

/**
 * The caller's own handles and any other processes in the state file, or everything in the state
 * file for a caller that has no handles.
 */
function findHandlesToStop(
  state: WorkspaceState,
  own: ServiceHandle[] | undefined,
  exec: StopDeps["exec"],
): ServiceHandle[] {
  if (!own) return hydrateHandles(state, exec);
  return [...own, ...untrackedProcessHandles(state, own, exec)];
}

/** Removes the run's containers and network, then its state file unless another run has it. */
async function removeRun(
  state: WorkspaceState,
  { workspaceDir, emit }: StopServicesContext,
  clean: boolean | undefined,
  deps: StopDeps,
): Promise<void> {
  const phase = clean ? "Removing infrastructure (volumes + orphans)" : "Stopping infrastructure";
  emit({ kind: "phase", phase });
  await removeInfrastructure(state, { clean }, deps);

  if (!(await isReplaced(deps.readState, workspaceDir, state.runId))) {
    await deps.removeState(workspaceDir);
  }
}

/** With `clean`, removes the volumes that the workspace kept when it stopped earlier. */
async function cleanStoppedWorkspace(
  { clean, workspaceDir = "." }: StopOptions,
  emit: (event: OrchestratorEvent) => void,
  { loadConfig, removeVolumes }: StopDeps,
): Promise<void> {
  if (!clean) return emit({ kind: "phase", phase: "No running workspace found" });

  // The name in lo1.yaml can have changed since, and could now be another workspace's.
  const project =
    (await readLastProject(workspaceDir)) ??
    projectId((await loadConfig(join(workspaceDir, "lo1.yaml"))).name);
  const volumes = await removeVolumes(project);
  const phase = volumes.length
    ? `Removed volumes: ${volumes.join(", ")}`
    : "Nothing is running, and there are no volumes to remove";
  emit({ kind: "phase", phase });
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
  if (!state && !options.handles?.length) return cleanStoppedWorkspace(options, emit, deps);

  const config = await readStartedConfig(state, deps.loadConfig);
  const servicesContext = {
    config,
    workspaceDir,
    plannedServices: state?.plannedServices,
    executeHook: deps.executeHook,
    planTimeoutMs: deps.planTimeoutMs,
    emit,
    signal: options.signal,
  };

  if (!state) return stopWithoutState(options.handles ?? [], servicesContext);

  if (config) await runWorkspacePreStop(config, servicesContext);

  // Read again, as the hook could have run `lo1 restart`, which records a new process.
  const latest = (await deps.readState(workspaceDir)) ?? state;
  if (latest.runId !== state.runId) {
    emit({ kind: "phase", phase: REPLACED_MESSAGE });
    await stopOwnProcesses(options.handles);
    return;
  }

  const handles = findHandlesToStop(latest, options.handles, deps.exec);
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

  await removeRun(state, servicesContext, options.clean, deps);
  emit({ kind: "phase", phase: "Stopped" });
}

export type ServicePreStopContext = {
  handle: ServiceHandle;
  config: WorkspaceConfig;
  workspaceDir: string;
  registry: EndpointRegistry;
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
  const { env, omit } = ctx.handle;
  const variables = env ? { env, omit } : rebuildHookEnv(name, declared, ctx);

  try {
    await ctx.executeHook(`${name}:preStop`, command, {
      cwd: resolve(ctx.workspaceDir, declared.path),
      ...variables,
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

/**
 * The variables a service was started with, as far as they can still be worked out. `omit` has
 * the others, so that a hook doesn't use one of the same name from the user's shell instead.
 */
function rebuildHookEnv(
  name: string,
  service: ServiceConfig,
  { handle, registry, emit }: ServicePreStopContext,
): { env: Record<string, string>; omit: string[] } {
  const missing: string[] = [];
  const reportMissing = (what: string, reason: string) => {
    missing.push(what);
    emit({
      kind: "error",
      message: `The preStop hook of "${name}" runs without ${what}: ${reason}`,
    });
  };
  const failure = registry.planFailures?.get(name);
  if (failure !== undefined) reportMissing("the variables that plugins set for it", failure);

  const consumerMode = handle.type === "process" ? "host" : "container";
  const plannedEnv = processEnvOf(registry.plans.get(name));
  const env = buildServiceEnv(name, service, registry, consumerMode, {
    plannedEnv,
    onProblem: reportMissing,
    onLeftOut: reportMissing,
  });
  return { env, omit: findLeftOut(env, missing) };
}
