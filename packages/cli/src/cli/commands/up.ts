import { Command, type OptionValues } from "commander";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";
import { join } from "node:path";
import { loadWorkspaceConfig } from "../../config/loader";
import { startWorkspace } from "../../orchestrator/start";
import { hydrateHandles } from "../../orchestrator/stop";
import { watchPluginServices, type WatchHandle } from "../../orchestrator/watch";
import {
  acquireWorkspaceLock,
  waitForHolder,
  withWorkspaceLock,
  WorkspaceLockError,
  type WhileHeld,
  type WorkspaceLock,
  type WorkspaceLockOptions,
} from "../../orchestrator/lock";
import { readState } from "../../orchestrator/state";
import { defaultRestartDeps, untilInterrupted } from "../../orchestrator/restart";
import type { ServiceHandle } from "../../orchestrator/service";
import { buildEndpointRegistry } from "../../discovery/registry";
import { resolvePluginSettings } from "../../plugin/settings";
import { collectDomains, serviceUrl } from "../../proxy/domains";
import { logDir, logEvent } from "../../logs/writer";
import { createEventFormatter } from "../../output/format";
import type {
  LoadedServices,
  OrchestratorEvent,
  StartResult,
  WorkspaceState,
} from "../../orchestrator/types";
import {
  createServiceRecord,
  describeLostRun,
  loadRestartConfig,
  requireRunningWorkspace,
  type ServiceRecord,
} from "./restart";
import { reportStrayFailures } from "../stray-failures";
import { followRun, teardown } from "../teardown";

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

type ReadyResult = Pick<StartResult, "config" | "plannedServices" | "timings">;

function readyServices({
  config,
  plannedServices,
}: LoadedServices): { name: string; url: string }[] {
  return Object.keys(config.services).flatMap((name) => {
    const url = serviceUrl(config, name, plannedServices);
    return url ? [{ name, url }] : [];
  });
}

export function formatReadySummary(
  result: ReadyResult,
  workspaceDir: string,
  detached: boolean,
): string {
  const { config, timings } = result;
  const breakdown = timings.phases.map((p) => `${p.name} ${formatSeconds(p.ms)}`).join(" · ");
  const lines: string[] = [
    "",
    `  Workspace ${config.name} is ready in ${formatSeconds(timings.totalMs)}`,
    `    ${breakdown}`,
    "",
  ];

  const services = readyServices(result);
  if (services.length > 0) {
    lines.push("  Services:");
    const maxName = Math.max(...services.map((s) => s.name.length));
    for (const { name, url } of services) {
      lines.push(`    ${name.padEnd(maxName + 2)}${url}`);
    }
    lines.push("");
  }

  lines.push(`  Logs:  ${logDir(workspaceDir)}`);
  lines.push("         Run lo1 logs [service] to tail, lo1 logs --list to see available");
  lines.push("");
  lines.push(detached ? "  Run lo1 down to stop" : "  Press Ctrl+C to stop");
  lines.push("");

  return lines.join("\n");
}

/** The one line `lo1 --json up` prints to stdout once the workspace is ready. */
export function buildReadyJson(result: ReadyResult, workspaceDir: string, detached: boolean) {
  return {
    workspace: result.config.name,
    ready: true,
    detached,
    durationMs: result.timings.totalMs,
    phases: result.timings.phases,
    services: readyServices(result),
    logs: logDir(workspaceDir),
  };
}

/** Exit code when Ctrl+C interrupts startup before the workspace is ready. */
export const EXIT_INTERRUPTED = 130;

/** What starting these services needs sudo for. */
export function sudoReasons(
  { config, plannedServices }: LoadedServices,
  os: NodeJS.Platform = platform(),
): string[] {
  if (os === "win32") return [];

  const { proxy } = config;
  const reasons: string[] = [];
  if (collectDomains(config, plannedServices).length > 0) reasons.push("update /etc/hosts");
  if (proxy?.enabled !== false && proxy?.tls?.enabled && os === "linux") {
    reasons.push("trust TLS certificates");
  }
  return reasons;
}

async function acquireSudo(loaded: LoadedServices, signal: AbortSignal): Promise<void> {
  const reasons = sudoReasons(loaded);
  if (reasons.length === 0) return;

  console.error(`lo1 needs sudo to ${reasons.join(" and ")}.\n`);

  await new Promise<void>((resolve, reject) => {
    const proc = spawn("/usr/bin/sudo", ["-v"], { stdio: "inherit", signal });
    proc.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error("sudo authentication failed")),
    );
    proc.on("error", reject);
  });

  console.error();
}

/**
 * Shuts down on Ctrl+C, Ctrl+\, a request to stop, or when the terminal closes. Except on
 * Windows, services are in process groups of their own, so none of these reach them: if lo1
 * just ended, they'd be left running.
 */
export function shutDownOnSignals(
  controller: AbortController,
  signals: Pick<NodeJS.Process, "on"> = process,
  outputs: Pick<NodeJS.WriteStream, "on">[] = [process.stdout, process.stderr],
): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGQUIT", "SIGHUP"] as const) {
    signals.on(signal, () => controller.abort());
  }
  // The terminal, or what the output is piped to, can go first. Writing to it is then an error,
  // which would end lo1 before it has stopped anything if nothing listened for it.
  for (const output of outputs) output.on("error", () => controller.abort());
}

function waitForShutdownSignal(controller: AbortController): Promise<void> {
  if (controller.signal.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    // setInterval keeps Bun's event loop alive so the process doesn't exit
    const keepAlive = setInterval(() => {}, 60_000);
    controller.signal.addEventListener(
      "abort",
      () => {
        clearInterval(keepAlive);
        resolve();
      },
      { once: true },
    );
  });
}

/** A service's handle as the state file records it, if the workspace is still running. */
export async function recordedHandle(
  workspaceDir: string,
  name: string,
): Promise<ServiceHandle | undefined> {
  const state = await readState(workspaceDir);
  if (!state?.services[name]) return undefined;
  return hydrateHandles({ ...state, services: { [name]: state.services[name] } })[0];
}

type WatchingOptions = {
  workspaceDir: string;
  runId?: string;
  signal: AbortSignal;
  onEvent: (event: OrchestratorEvent) => void;
} & Pick<WorkspaceLockOptions, "onStopRequest" | "onLost">;

/**
 * Reads a service's config again before a watcher restarts it, then keeps the state file up to
 * date with its new process, or without one that has ended, so that `lo1 down` stops the right one.
 */
function createRestartCallbacks(
  { plugins, plannedServices, registry }: StartResult,
  { workspaceDir, runId, signal }: WatchingOptions,
) {
  const records = new Map<string, ServiceRecord>();
  return {
    reload: async (name: string) => {
      // `lo1 down` or `lo1 up` in another terminal may have stopped everything since.
      const state = await requireRunningWorkspace(workspaceDir, runId);
      records.set(name, createServiceRecord(workspaceDir, name, state));
      const latest = await loadRestartConfig([name], workspaceDir, state);
      const config = await untilInterrupted(
        resolvePluginSettings(latest, plugins, workspaceDir, [name]),
        signal,
      );
      return { config, registry: buildEndpointRegistry(config, plannedServices, registry.plans) };
    },
    onReplaced: async (handle: ServiceHandle) => {
      const name = handle.serviceName;
      if (!(await records.get(name)?.save(handle))) throw describeLostRun(name);
    },
    onFinished: async (name: string) => records.get(name)?.forgetEnded(),
  };
}

/**
 * Follows plugins' watch() in a foreground `lo1 up`. The workspace is already up
 * when this runs, so if a watcher fails to start, that's reported and the
 * workspace keeps running without any watching.
 */
export function startWatching(
  result: StartResult,
  options: WatchingOptions,
): WatchHandle | undefined {
  const { workspaceDir, signal, onEvent, onStopRequest, onLost } = options;
  try {
    return watchPluginServices(
      result.handles,
      {
        config: result.config,
        workspaceDir,
        registry: result.registry,
        plugins: result.plugins,
        plannedServices: result.plannedServices,
        compose: result.compose,
        detached: false,
        signal,
        emit: onEvent,
        deps: defaultRestartDeps,
      },
      {
        ...createRestartCallbacks(result, options),
        runExclusive: (fn) =>
          withWorkspaceLock(workspaceDir, fn, {
            purpose: "restart",
            signal,
            onStopRequest,
            onLost,
          }),
        recordedHandle: (name) => recordedHandle(workspaceDir, name),
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    onEvent({ kind: "error", message: `Watching for changes failed to start: ${message}` });
    return undefined;
  }
}

/**
 * Refuses to start while another `lo1 up` is starting, as each would stop the other's services.
 * Waits for any other command.
 */
export function refuseWhileStarting(waitForOthers: WhileHeld): WhileHeld {
  return async (holder) => {
    if (holder.purpose !== "up") return waitForOthers(holder);
    throw new WorkspaceLockError(
      `Another lo1 up (pid ${holder.pid}) is still starting this workspace, or clearing up. ` +
        `Wait for it to finish, or stop it with lo1 down.`,
    );
  };
}

/** Watches a workspace that's ready until Ctrl+C, or until another command stops or replaces it. */
async function runUntilStopped(
  result: StartResult,
  { options: { workspaceDir }, runId, controller, output, onStopRequest, onLost }: UpRun,
): Promise<void> {
  const { signal } = controller;
  const { onEvent } = output;
  const watching = { workspaceDir, runId, signal, onEvent, onStopRequest, onLost };
  const watcher = startWatching(result, watching);
  const following = followRun(workspaceDir, runId, () => controller.abort());
  await waitForShutdownSignal(controller);
  following.stop();
  // Let a restart under way finish, so teardown sees its new process.
  await watcher?.stop();
}

type UpOptions = {
  workspaceDir: string;
  json: boolean;
  detached: boolean;
  skipTeardown: boolean;
  clean: boolean;
  serviceFilter?: string[];
  modeOverride?: "dev" | "container";
};

function readUpOptions(options: OptionValues): UpOptions {
  return {
    workspaceDir: process.cwd(),
    json: options.json === true,
    detached: options.detach === true,
    skipTeardown: options.skipTeardown === true,
    clean: options.clean === true,
    serviceFilter: options.services
      ? (options.services as string).split(",").map((name) => name.trim())
      : undefined,
    modeOverride: options.mode as UpOptions["modeOverride"],
  };
}

/** Whether to leave an event off the screen. Lines read back from a log are there to be shown. */
export function isHidden(event: OrchestratorEvent, isServiceOutputHidden: boolean): boolean {
  if (event.kind !== "output" || event.line.isLogged) return false;
  return isServiceOutputHidden || event.line.service.endsWith("-proxy");
}

/** Prints events, and writes the output of services and hooks to their logs. */
function createEventOutput({ workspaceDir, json }: UpOptions) {
  const formatEvent = createEventFormatter();
  let isServiceOutputHidden = false;

  return {
    onEvent: (event: OrchestratorEvent) => {
      logEvent(workspaceDir, event);
      if (isHidden(event, isServiceOutputHidden)) return;

      const msg = formatEvent(event);
      // With --json, stdout carries only the final JSON line; progress goes to stderr.
      if (msg) (json ? process.stderr : process.stdout).write(msg.trimEnd() + "\n");
    },
    /** For once the workspace is ready. It still goes to .lo1/logs/. */
    hideServiceOutput: () => {
      isServiceOutputHidden = true;
    },
  };
}

/** How far a `lo1 up` has got. Each step updates it, since clearing up after a failure needs it. */
type UpProgress = {
  /** Whether the new config was loaded. Until then, any recorded run is the previous one. */
  loaded: boolean;
  saved?: WorkspaceState;
  ready: ServiceHandle[];
  /** Set from taking the lock until releasing it. `lost` says if another command took it. */
  lock?: WorkspaceLock;
  /** Set once the whole workspace is ready. */
  result?: StartResult;
};

type UpRun = {
  options: UpOptions;
  runId: string;
  /** Aborted to shut down, such as on Ctrl+C. */
  controller: AbortController;
  /** Aborted when another command takes the lock because this one didn't react in time. */
  lost: AbortController;
  output: ReturnType<typeof createEventOutput>;
  progress: UpProgress;
} & Required<Pick<WorkspaceLockOptions, "onStopRequest" | "onLost">>;

function createUpRun(options: UpOptions, controller: AbortController): UpRun {
  const output = createEventOutput(options);
  const lost = new AbortController();
  return {
    options,
    runId: randomUUID(),
    controller,
    lost,
    output,
    progress: { loaded: false, ready: [] },
    onStopRequest: () => {
      if (!controller.signal.aborted) {
        output.onEvent({ kind: "phase", phase: "lo1 down has asked this lo1 up to stop" });
      }
      controller.abort();
    },
    onLost: () => {
      lost.abort();
      controller.abort();
    },
  };
}

/** Starts the workspace, holding its lock until it's ready. */
async function startWithLock(run: UpRun): Promise<StartResult> {
  const { options, runId, progress, onStopRequest, onLost } = run;
  const { workspaceDir, serviceFilter, modeOverride, detached } = options;
  const { signal } = run.controller;
  const { onEvent } = run.output;

  // Before the lock, so that running this in the wrong folder doesn't create `.lo1` there.
  await loadWorkspaceConfig(join(workspaceDir, "lo1.yaml"));
  progress.lock = await acquireWorkspaceLock(workspaceDir, {
    purpose: "up",
    signal,
    whileHeld: refuseWhileStarting(
      waitForHolder({ onWaiting: (phase) => onEvent({ kind: "phase", phase }) }),
    ),
    onStopRequest,
    onLost,
  });

  const result = await startWorkspace({
    workspaceDir,
    runId,
    serviceFilter,
    modeOverride,
    detached,
    signal,
    onEvent,
    beforeChanges: (services) => acquireSudo(services, signal),
    onLoaded: () => {
      progress.loaded = true;
    },
    onStateSaved: (state) => {
      progress.saved = state;
    },
    onServiceReady: (handle) => progress.ready.push(handle),
  });
  progress.result = result;
  await progress.lock.release();
  progress.lock = undefined;
  return result;
}

function printReady(result: StartResult, { workspaceDir, json, detached }: UpOptions): void {
  process.stdout.write(
    json
      ? JSON.stringify(buildReadyJson(result, workspaceDir, detached)) + "\n"
      : formatReadySummary(result, workspaceDir, detached),
  );
}

/** Lets go of a workspace that's ready, so that lo1 can exit and leave it running. */
function detach({ logsHandle, handles }: StartResult): void {
  logsHandle.kill();
  for (const handle of handles) handle.detach?.();
}

/** Tears down what the run started, however far it got, and releases the lock. */
async function clearUp({ options, runId, lost, output, progress }: UpRun): Promise<void> {
  const { workspaceDir, skipTeardown, clean } = options;
  const { loaded, saved, ready, lock, result } = progress;
  await teardown({
    workspaceDir,
    runId,
    loaded,
    saved,
    handles: result?.handles ?? ready,
    logsHandle: result?.logsHandle,
    lock: lost.signal.aborted ? undefined : lock,
    lost,
    skipTeardown,
    clean,
    onEvent: output.onEvent,
  });
  await lock?.release();
}

export const upCommand = new Command("up")
  .description("Start all services and infrastructure")
  .option("--services <names>", "Comma-separated list of services to start")
  .option("--mode <mode>", "Override service mode (dev|container)")
  .option("-d, --detach", "Start in the background and exit")
  .option("--skip-teardown", "Leave containers running on exit (useful for debugging)")
  .option("--clean", "Remove volumes and orphan containers on teardown")
  .action(async function (this: Command) {
    const controller = new AbortController();
    shutDownOnSignals(controller);

    const options = readUpOptions(this.optsWithGlobals());
    const run = createUpRun(options, controller);
    reportStrayFailures(run.output.onEvent);

    let startupError: unknown;
    try {
      const result = await startWithLock(run);
      run.output.hideServiceOutput();
      printReady(result, options);
      if (options.detached) return detach(result);

      await runUntilStopped(result, run);
    } catch (err) {
      if (!controller.signal.aborted) startupError = err;
    }

    await clearUp(run);

    if (startupError) throw startupError;
    if (!run.progress.result) process.exitCode = EXIT_INTERRUPTED;
  });
