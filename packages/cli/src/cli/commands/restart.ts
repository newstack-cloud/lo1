import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Command } from "commander";
import type { ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { loadWorkspaceConfig } from "../../config/loader";
import { checkReferences } from "../../discovery/check-references";
import { buildEndpointRegistry } from "../../discovery/registry";
import { appendLog } from "../../logs/writer";
import { createEventFormatter } from "../../output/format";
import {
  applyStartOptions,
  loadNeededPlugins,
  loadPlans,
  type StartedWith,
} from "../../orchestrator/load";
import {
  defaultRestartDeps,
  planRestart,
  RestartError,
  restartService,
  untilInterrupted,
  type RestartContext,
} from "../../orchestrator/restart";
import type { ServiceHandle } from "../../orchestrator/service";
import { buildServiceState } from "../../orchestrator/start";
import { readState, writeState } from "../../orchestrator/state";
import { hydrateHandles } from "../../orchestrator/stop";
import { waitForHolder, withStateLock, withWorkspaceLock } from "../../orchestrator/lock";
import { isTreeAlive } from "../../runner/process-tree";
import type { OrchestratorEvent, ServiceState, WorkspaceState } from "../../orchestrator/types";
import { reportStrayFailures } from "../stray-failures";

export function validateRestartTargets(names: string[], config: WorkspaceConfig): void {
  for (const name of names) {
    const service = config.services[name];
    if (!service) {
      throw new RestartError(`Unknown service "${name}". Check the services in lo1.yaml.`);
    }
    if (service.mode === "skip") {
      throw new RestartError(`Service "${name}" has mode: skip, so lo1 does not run it.`);
    }
  }
}

function createRestartEventHandler(workspaceDir: string): (event: OrchestratorEvent) => void {
  const format = createEventFormatter();
  return (event) => {
    if (event.kind === "output") {
      void appendLog(workspaceDir, event.line.service, event.line.text).catch(() => {});
    } else if (event.kind === "hook") {
      void appendLog(workspaceDir, "hooks", event.output.text).catch(() => {});
    }
    const message = format(event);
    if (message) process.stdout.write(message.trimEnd() + "\n");
  };
}

/** The running workspace's state. With `runId`, only if that `lo1 up` still runs it. */
export async function requireRunningWorkspace(
  workspaceDir: string,
  runId?: string,
): Promise<WorkspaceState> {
  const state = await readState(workspaceDir);
  if (state && runId && state.runId !== runId) {
    throw new RestartError("Another lo1 up has replaced this run");
  }

  if (!state) {
    throw new RestartError("No running workspace found. Start one with lo1 up.", "NoWorkspace");
  }

  return state;
}

/**
 * Checks that a restart can still go ahead once its plugins have loaded, which can take a
 * while. `lo1 down` goes ahead without a restart that doesn't react when it's told to stop, so
 * the workspace can have changed.
 */
export async function assertCanRestart(
  names: string[],
  state: WorkspaceState,
  workspaceDir: string,
  signal: AbortSignal,
): Promise<void> {
  const current = await requireRunningWorkspace(workspaceDir);
  if (signal.aborted) throw new RestartError("Restart interrupted. Nothing was restarted.");
  // Others can change if a hook runs this while `lo1 up` is still starting them.
  const hasChanged = names.some(
    (name) => !isDeepStrictEqual(current.services[name], state.services[name]),
  );
  if (current.runId !== state.runId || hasChanged) {
    throw new RestartError(
      "Another lo1 command changed this workspace while the plugins were loading. " +
        "Nothing was restarted. Run lo1 restart again.",
    );
  }
}

export const restartCommand = new Command("restart")
  .description("Restart services, or run init tasks again, in the running workspace")
  .argument("<services...>", "Services or init tasks to restart, in order")
  .action(async (names: string[]) => {
    const workspaceDir = process.cwd();
    const controller = new AbortController();
    // SIGTERM is how lo1 up stops a hook that's running this.
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => controller.abort());
    }
    const emit = createRestartEventHandler(workspaceDir);
    reportStrayFailures(emit);

    // Held from reading the state to writing it, so that no other command changes the
    // workspace meanwhile.
    await withWorkspaceLock(
      workspaceDir,
      () => restartServices(names, workspaceDir, controller.signal),
      {
        purpose: "restart",
        signal: controller.signal,
        whileHeld: waitForHolder({ onWaiting: (phase) => emit({ kind: "phase", phase }) }),
        onStopRequest: () => controller.abort(),
        onLost: () => controller.abort(),
      },
    );
  });

/** `lo1.yaml` as it is now, with the running workspace's `--mode` and `--services`. */
export async function loadRestartConfig(
  names: string[],
  workspaceDir: string,
  startedWith: StartedWith,
): Promise<WorkspaceConfig> {
  const declared = await loadWorkspaceConfig(join(workspaceDir, "lo1.yaml"));
  const config = applyStartOptions(declared, startedWith, names);
  validateRestartTargets(names, config);
  return config;
}

export async function restartServices(
  names: string[],
  workspaceDir: string,
  signal: AbortSignal,
  deps = defaultRestartDeps,
): Promise<void> {
  const state = await requireRunningWorkspace(workspaceDir);
  const config = await loadRestartConfig(names, workspaceDir, state);

  const emit = createRestartEventHandler(workspaceDir);
  const plannedServices = state.plannedServices ?? {};
  const load = async () => {
    const needed = await loadNeededPlugins(names, config, workspaceDir, emit);
    // `planRestart` plans the others, since it also checks that a restart can apply the plan.
    return loadPlans(needed, { plannedServices, workspaceDir, emit, except: names });
  };
  const loaded = await untilInterrupted(load(), signal);
  const ctx: RestartContext = {
    config: loaded.config,
    plugins: loaded.plugins,
    workspaceDir,
    registry: {
      ...buildEndpointRegistry(loaded.config, plannedServices, loaded.plans),
      planFailures: loaded.planFailures,
    },
    plannedServices,
    pluginEnvVars: state.pluginEnvVars ?? {},
    compose: { projectName: state.projectName, fileArgs: state.fileArgs, cwd: workspaceDir },
    detached: true,
    signal,
    emit,
    deps,
  };
  // All of them first, so that a mistake in one is found before any other has restarted.
  const plans = new Map<string, ServicePlan | undefined>();
  for (const name of names) {
    const plan = await planRestart(name, ctx);
    plans.set(name, plan);
    if (plan) ctx.registry.plans.set(name, plan);
  }
  checkReferences(ctx.registry, names);
  await assertCanRestart(names, state, workspaceDir, signal);

  const current = new Map(hydrateHandles(state).map((handle) => [handle.serviceName, handle]));
  const records = new Map(
    names.map((name) => [name, createServiceRecord(workspaceDir, name, state)]),
  );
  for (const name of names) {
    if (signal.aborted) throw new RestartError(`Restart interrupted before "${name}"`);
    const record = records.get(name)!;
    await restartAndRecord(name, current, { ctx, record, plan: plans.get(name) });
  }
}

export type ServiceRecord = {
  /** Points the state file at a new instance. Returns false, saving nothing, if it can't. */
  save(handle: ServiceHandle): Promise<boolean>;
  /** Takes out a process that has ended, whose pid something else could have later. */
  forgetEnded(): Promise<void>;
};

/**
 * What the state file holds for one service during a restart, starting from `state`. If that has
 * changed, or the file has gone, `lo1 down` or another `lo1 up` has run since, so nothing more is
 * saved. Other services are left as they are at the time.
 */
export function createServiceRecord(
  workspaceDir: string,
  name: string,
  { runId, services }: WorkspaceState,
): ServiceRecord {
  let saved: ServiceState | undefined = services[name];
  const replace = async (next: ServiceState | undefined) => {
    const latest = await readState(workspaceDir);
    if (!latest || latest.runId !== runId) return false;
    if (!isDeepStrictEqual(latest.services[name], saved)) return false;

    const { [name]: _previous, ...others } = latest.services;
    await writeState(
      { ...latest, services: { ...others, ...(next && { [name]: next }) } },
      workspaceDir,
    );
    saved = next;
    return true;
  };
  const replaceWith = (next: ServiceState | undefined) =>
    withStateLock(workspaceDir, () => replace(next));

  return {
    save: (handle) => replaceWith(buildServiceState([handle])[name]),
    forgetEnded: async () => {
      const pid = saved?.runner === "process" ? saved.pid : undefined;
      if (pid !== undefined && !isTreeAlive(pid)) await replaceWith(undefined);
    },
  };
}

/** For a new instance that can't be recorded, which nothing could stop later. */
export function describeLostRun(name: string): RestartError {
  return new RestartError(
    `Another lo1 command changed this workspace while "${name}" was restarting, so its new ` +
      `instance has been stopped`,
  );
}

type RestartOptions = { ctx: RestartContext; record: ServiceRecord; plan?: ServicePlan };

/** Restarts a service, keeping the state file and `current` pointing at its running instance. */
async function restartAndRecord(
  name: string,
  current: Map<string, ServiceHandle>,
  { ctx, record, plan }: RestartOptions,
): Promise<void> {
  const onStarted = async (handle: ServiceHandle) => {
    if (!(await record.save(handle))) throw describeLostRun(name);
    // A name given twice restarts the replacement, not the original again.
    current.set(name, handle);
  };

  const finish = async (handle: ServiceHandle) => {
    handle.releaseLogs?.();
    handle.detach?.();
    // Again, because an init task has finished by now, and its pid could be reused.
    const isRecorded = await record.save(handle);
    // `lo1 down` can have read the state before this process was in it, and removed it since.
    if (!isRecorded && handle.type === "process" && handle.running) {
      await handle.stop();
      throw describeLostRun(name);
    }
  };

  const previous = current.get(name);
  try {
    await restartService(name, previous, { ...ctx, onStarted }, plan);
  } finally {
    const latest = current.get(name);
    if (latest && latest !== previous) await finish(latest);
    else await record.forgetEnded();
  }
}
