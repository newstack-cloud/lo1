import { isDeepStrictEqual } from "node:util";
import { Command } from "commander";
import type { Plugin, WorkspaceConfig } from "@lo1/sdk";
import { loadWorkspaceConfig } from "../../config/loader";
import { buildEndpointRegistry } from "../../discovery/registry";
import { Lo1Error } from "../../errors";
import { executeHook } from "../../hooks/executor";
import { appendLog } from "../../logs/writer";
import { createEventFormatter } from "../../output/format";
import { loadPlugins } from "../../plugin/loader";
import { resolvePluginSettings } from "../../plugin/settings";
import { restartService } from "../../orchestrator/restart";
import { startService } from "../../orchestrator/service";
import { applyModeOverride, buildServiceState, createLogger } from "../../orchestrator/start";
import { readState, writeState } from "../../orchestrator/state";
import { hydrateHandles } from "../../orchestrator/stop";
import { withWorkspaceLock } from "../../orchestrator/lock";
import type { OrchestratorEvent, WorkspaceState } from "../../orchestrator/types";

export class RestartError extends Lo1Error {
  constructor(message: string, code = "RestartError") {
    super(message, code);
    this.name = "RestartError";
  }
}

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

/**
 * Loads the plugins the named services need, and checks those services' settings.
 * A problem with another service's plugin or settings doesn't stop these from restarting.
 */
export async function loadNeededPlugins(
  names: string[],
  config: WorkspaceConfig,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<{ config: WorkspaceConfig; plugins: Map<string, Plugin> }> {
  const types = new Set(names.map((name) => config.services[name].type));
  const needed = Object.entries(config.plugins ?? {}).filter(([type]) => types.has(type));
  const plugins = await loadPlugins(Object.fromEntries(needed), {
    workspaceDir,
    workspaceName: config.name,
    logger: createLogger(emit),
  });
  return { config: await resolvePluginSettings(config, plugins, workspaceDir, names), plugins };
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

async function requireRunningWorkspace(workspaceDir: string): Promise<WorkspaceState> {
  const state = await readState(workspaceDir);
  if (!state) {
    throw new RestartError("No running workspace found. Start one with lo1 up.", "NoWorkspace");
  }
  return state;
}

/**
 * Checks that a restart can still go ahead once its plugins have loaded, which can take a
 * while. `lo1 up` and `lo1 down` don't wait for a restart, so either can change the run.
 */
export async function assertCanRestart(
  state: WorkspaceState,
  workspaceDir: string,
  signal: AbortSignal,
): Promise<void> {
  const current = await requireRunningWorkspace(workspaceDir);
  if (signal.aborted) throw new RestartError("Restart interrupted. Nothing was restarted.");
  if (!isDeepStrictEqual(current, state)) {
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
    process.on("SIGINT", () => controller.abort());

    // Held from reading the state to writing it, so concurrent restarts
    // can't overwrite each other's process ids.
    await withWorkspaceLock(
      workspaceDir,
      () => restartServices(names, workspaceDir, controller.signal),
      { signal: controller.signal },
    );
  });

async function restartServices(
  names: string[],
  workspaceDir: string,
  signal: AbortSignal,
): Promise<void> {
  const state = await requireRunningWorkspace(workspaceDir);
  const config = applyModeOverride(await loadWorkspaceConfig(), state.modeOverride);
  validateRestartTargets(names, config);

  const emit = createRestartEventHandler(workspaceDir);
  const loaded = await loadNeededPlugins(names, config, workspaceDir, emit);
  await assertCanRestart(state, workspaceDir, signal);
  const ctx = {
    ...loaded,
    workspaceDir,
    registry: buildEndpointRegistry(config),
    pluginEnvVars: state.pluginEnvVars ?? {},
    compose: { projectName: state.projectName, fileArgs: state.fileArgs, cwd: workspaceDir },
    detached: true,
    signal,
    emit,
    deps: { startService, executeHook },
  };

  const current = hydrateHandles(state);
  for (const name of names) {
    const index = current.findIndex((h) => h.serviceName === name);
    const handle = await restartService(name, current[index], ctx);
    handle.releaseLogs?.();
    handle.detach?.();
    // A name given twice restarts the replacement, not the original again.
    if (index === -1) current.push(handle);
    else current[index] = handle;

    const { [name]: _previous, ...others } = state.services;
    state.services = { ...others, ...buildServiceState([handle]) };
    await writeState(state, workspaceDir);
  }
}
