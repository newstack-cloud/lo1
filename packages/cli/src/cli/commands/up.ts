import { Command } from "commander";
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
import { appendLog, logDir } from "../../logs/writer";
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
  modeOverride?: "dev" | "container";
} & Pick<WorkspaceLockOptions, "onStopRequest" | "onLost">;

/**
 * Follows plugins' watch() in a foreground `lo1 up`. The workspace is already up
 * when this runs, so if a watcher fails to start, that's reported and the
 * workspace keeps running without any watching.
 */
export function startWatching(
  result: Awaited<ReturnType<typeof startWorkspace>>,
  { workspaceDir, runId, signal, onEvent, modeOverride, onStopRequest, onLost }: WatchingOptions,
): WatchHandle | undefined {
  const records = new Map<string, ServiceRecord>();
  const reload = async (name: string) => {
    // `lo1 down` or `lo1 up` in another terminal may have stopped everything since.
    const state = await requireRunningWorkspace(workspaceDir, runId);
    records.set(name, createServiceRecord(workspaceDir, name, state));
    const latest = await loadRestartConfig([name], workspaceDir, modeOverride);
    const config = await untilInterrupted(
      resolvePluginSettings(latest, result.plugins, workspaceDir, [name]),
      signal,
    );
    return { config, registry: buildEndpointRegistry(config, result.plannedServices) };
  };
  const onReplaced = async (handle: ServiceHandle) => {
    const name = handle.serviceName;
    if (!(await records.get(name)?.save(handle))) throw describeLostRun(name);
  };
  try {
    return watchPluginServices(
      result.handles,
      {
        config: result.config,
        workspaceDir,
        registry: result.registry,
        plugins: result.plugins,
        plannedServices: result.plannedServices,
        pluginEnvVars: result.pluginEnvVars,
        compose: result.compose,
        detached: false,
        signal,
        emit: onEvent,
        deps: defaultRestartDeps,
      },
      {
        reload,
        runExclusive: (fn) =>
          withWorkspaceLock(workspaceDir, fn, {
            purpose: "restart",
            signal,
            onStopRequest,
            onLost,
          }),
        onReplaced,
        onFinished: async (name) => records.get(name)?.forgetEnded(),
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

type RunInForegroundOptions = WatchingOptions & { runId: string; controller: AbortController };

/** Watches a workspace that's ready until Ctrl+C, or until another command stops or replaces it. */
async function runUntilStopped(
  result: StartResult,
  { controller, ...options }: RunInForegroundOptions,
): Promise<void> {
  const watcher = startWatching(result, options);
  const following = followRun(options.workspaceDir, options.runId, () => controller.abort());
  await waitForShutdownSignal(controller);
  following.stop();
  // Let a restart under way finish, so teardown sees its new process.
  await watcher?.stop();
}

export const upCommand = new Command("up")
  .description("Start all services and infrastructure")
  .option("--services <names>", "Comma-separated list of services to start")
  .option("--mode <mode>", "Override service mode (dev|container)")
  .option("-d, --detach", "Start in the background and exit")
  .option("--skip-teardown", "Leave containers running on exit (useful for debugging)")
  .option("--clean", "Remove volumes and orphan containers on teardown")
  .action(async function (this: Command, options) {
    const json = this.optsWithGlobals().json === true;
    const detached = options.detach === true;
    const skipTeardown = options.skipTeardown === true;
    const clean = options.clean === true;
    const controller = new AbortController();

    shutDownOnSignals(controller);

    const serviceFilter = options.services
      ? (options.services as string).split(",").map((s: string) => s.trim())
      : undefined;

    const modeOverride = options.mode as "dev" | "container" | undefined;
    const workspaceDir = process.cwd();

    const formatEvent = createEventFormatter();
    // After startup completes, suppress service output from stdout.
    // Logs still go to .lo1/logs/ — use `lo1 logs` to tail.
    let logOnly = false;
    const onEvent = (event: OrchestratorEvent) => {
      if (event.kind === "output") {
        void appendLog(workspaceDir, event.line.service, event.line.text).catch(() => {});
        if (logOnly || event.line.service.endsWith("-proxy")) return;
      } else if (event.kind === "hook") {
        void appendLog(workspaceDir, "hooks", event.output.text).catch(() => {});
      }

      const msg = formatEvent(event);
      // With --json, stdout carries only the final JSON line; progress goes to stderr.
      if (msg) (json ? process.stderr : process.stdout).write(msg.trimEnd() + "\n");
    };

    reportStrayFailures(onEvent);

    const runId = randomUUID();
    const lost = new AbortController();
    const whenStopped = {
      onStopRequest: () => {
        if (!controller.signal.aborted) {
          onEvent({ kind: "phase", phase: "lo1 down has asked this lo1 up to stop" });
        }
        controller.abort();
      },
      onLost: () => {
        lost.abort();
        controller.abort();
      },
    };

    let result: Awaited<ReturnType<typeof startWorkspace>> | undefined;
    let startupError: unknown;
    let loaded = false;
    let saved: WorkspaceState | undefined;
    let lock: WorkspaceLock | undefined;
    const ready: ServiceHandle[] = [];
    try {
      // Before the lock, so that running this in the wrong folder doesn't create `.lo1` there.
      await loadWorkspaceConfig(join(workspaceDir, "lo1.yaml"));
      lock = await acquireWorkspaceLock(workspaceDir, {
        purpose: "up",
        signal: controller.signal,
        whileHeld: refuseWhileStarting(
          waitForHolder({ onWaiting: (phase) => onEvent({ kind: "phase", phase }) }),
        ),
        ...whenStopped,
      });

      result = await startWorkspace({
        workspaceDir,
        runId,
        serviceFilter,
        modeOverride,
        detached,
        signal: controller.signal,
        onEvent,
        beforeChanges: (services) => acquireSudo(services, controller.signal),
        onLoaded: () => {
          loaded = true;
        },
        onStateSaved: (state) => {
          saved = state;
        },
        onServiceReady: (handle) => ready.push(handle),
      });
      await lock.release();
      lock = undefined;

      logOnly = true;
      if (json) {
        process.stdout.write(JSON.stringify(buildReadyJson(result, workspaceDir, detached)) + "\n");
      } else {
        process.stdout.write(formatReadySummary(result, workspaceDir, detached));
      }

      if (detached) {
        result.logsHandle.kill();
        for (const handle of result.handles) handle.detach?.();
        return;
      }

      await runUntilStopped(result, {
        workspaceDir,
        runId,
        controller,
        signal: controller.signal,
        onEvent,
        modeOverride,
        ...whenStopped,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        startupError = err;
      }
    }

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
      onEvent,
    });
    await lock?.release();

    if (startupError) throw startupError;
    if (!result) process.exitCode = EXIT_INTERRUPTED;
  });
