import { join, resolve } from "node:path";
import type { WorkspaceConfig, ServiceConfig } from "@lo1/sdk";
import { containerName, processEnvOf } from "../compose/plan";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { fillRequired } from "../discovery/references";
import type { EndpointRegistry } from "../discovery/registry";
import type { PluginLifecycle } from "../plugin/lifecycle";
import type { OutputLine } from "../runner/process";
import type { HookOutput } from "../hooks/executor";
import { startProcess as defaultStartProcess } from "../runner/process";
import {
  composeUp as defaultComposeUp,
  composeWait as defaultComposeWait,
  composeLogs as defaultComposeLogs,
  startWithLogs,
  waitWithLogs,
  type ComposeLogsHandle,
  composeStop as defaultComposeStop,
  ComposeExecError,
} from "../runner/compose";
import { executeHook as defaultExecuteHook } from "../hooks/executor";
import { buildServiceEnv as defaultBuildServiceEnv, findLeftOut } from "../discovery/registry";
import { waitForReady as defaultWaitForReady } from "../readiness/probe";
import { readComposeHelpers } from "../compose/generate";
import { getLogSize, readLinesSince } from "../logs/recent";
import { logDir, buildLogsHint } from "../logs/writer";

const debug = createLog("orchestrator");

export class ServiceStartError extends Lo1Error {
  constructor(message: string) {
    super(message, "ServiceStartError");
    this.name = "ServiceStartError";
  }
}

export type ServiceHandle = {
  serviceName: string;
  type: "process" | "container" | "compose";
  pid?: number;
  containerId?: string;
  running: boolean;
  /** The variables the service's hooks got when it started, which its preStop hook gets too. */
  env?: Record<string, string>;
  /** Variables that its hooks didn't get, even if lo1's own environment has them. */
  omit?: string[];
  stop(timeoutMs?: number): Promise<void>;
  /** Stops following the service's output without stopping the service itself. */
  releaseLogs?(): void;
  /** Lets lo1 exit while a host process keeps running (`lo1 up --detach`). */
  detach?(): void;
};

/** The workspace's compose project, used to start compose-run services in their layer. */
export type ComposeContext = {
  projectName: string;
  fileArgs: string[];
  cwd: string;
};

export type StartServiceOptions = {
  serviceName: string;
  serviceConfig: ServiceConfig;
  config: WorkspaceConfig;
  registry: EndpointRegistry;
  workspaceDir: string;
  compose?: ComposeContext;
  /** For a service that a plugin planned. */
  plugin?: PluginLifecycle;
  /** Host processes write straight to their log file so they can outlive lo1. */
  detached?: boolean;
  /**
   * For a restart: replaces the service's existing container rather than reusing it, and once
   * the new instance has started, leaves it running if a later step fails.
   */
  recreate?: boolean;
  /** Called when everything that comes before the service starts has succeeded. */
  beforeStarting?: () => Promise<void>;
  signal?: AbortSignal;
  /** Called as soon as the service is running, before it's ready. */
  onStarted?: (handle: ServiceHandle) => Promise<void>;
  onOutput?: (line: OutputLine) => void;
  onHookOutput?: (output: HookOutput) => void;
};

export type StartServiceDeps = {
  startProcess: typeof defaultStartProcess;
  composeUp: typeof defaultComposeUp;
  composeWait: typeof defaultComposeWait;
  composeLogs: typeof defaultComposeLogs;
  composeStop: typeof defaultComposeStop;
  executeHook: typeof defaultExecuteHook;
  buildServiceEnv: typeof defaultBuildServiceEnv;
  waitForReady: typeof defaultWaitForReady;
  findComposeHelpers: typeof readComposeHelpers;
};

const defaultDeps: StartServiceDeps = {
  startProcess: defaultStartProcess,
  composeUp: defaultComposeUp,
  composeWait: defaultComposeWait,
  composeLogs: defaultComposeLogs,
  composeStop: defaultComposeStop,
  executeHook: defaultExecuteHook,
  buildServiceEnv: defaultBuildServiceEnv,
  waitForReady: defaultWaitForReady,
  findComposeHelpers: readComposeHelpers,
};

export const BUILTIN_TYPES = new Set(["service", "app"]);

type Runner = "process" | "compose";

/** What a service's process and hooks get, and what they mustn't get from lo1's environment. */
type Variables = { env: Record<string, string>; omit: string[] };

/** How many lines of a service's log to show when it fails before it's ready. */
const SHOWN_LOG_LINES = 20;

/** A started service, plus what lo1 needs to wait for it and to explain a failure. */
type StartedRunner = {
  handle: ServiceHandle;
  exited?: Promise<number | null>;
  /** When the command itself ended, whatever it left running. */
  commandExited?: Promise<number | null>;
  /** Shows the end of the service's log, if its output isn't already being shown. */
  showOutput?: () => Promise<void>;
  /** Waits for containers to be running, or for an init task's to finish. */
  waitForContainers?: () => Promise<void>;
  /** Stops the containers, which the handle's `stop` leaves to `composeDown`. */
  stopContainers?: () => Promise<void>;
};

export async function startService(
  options: StartServiceOptions,
  deps: StartServiceDeps = defaultDeps,
): Promise<ServiceHandle> {
  const { serviceName, plugin } = options;
  const serviceConfig = withPlannedCommand(options);
  const runner = plugin ? plannedRunner(plugin) : selectRunner(serviceName, serviceConfig);
  debug("startService: name=%s mode=%s runner=%s", serviceName, serviceConfig.mode, runner);

  const plannedEnv = processEnvOf(plugin);
  const missing: string[] = [];
  const env = deps.buildServiceEnv(
    serviceName,
    serviceConfig,
    options.registry,
    runner === "process" ? "host" : "container",
    { plannedEnv, onLeftOut: (variable) => missing.push(variable) },
  );
  const variables = { env, omit: findLeftOut(env, missing) };

  const userHooks = createUserHooks(serviceConfig, variables, options, deps);

  await userHooks.preStart();
  await plugin?.beforeStart();
  await options.beforeStarting?.();

  const started = await startRunner(runner, { ...options, serviceConfig }, variables, deps);
  Object.assign(started.handle, variables);
  // The rest of the workspace is still up after a failed restart, so the service is left for
  // the user to look into. Until `onStarted` has it, nothing else could stop it.
  let canLeaveRunning = false;
  try {
    await options.onStarted?.(started.handle);
    canLeaveRunning = options.recreate === true && !serviceConfig.initTask;
    await waitUntilReady(started, options, deps);
    await plugin?.prepare();
    await userHooks.postStart();
  } catch (err) {
    if (!canLeaveRunning) {
      // The rest of the workspace stays up after a restart, so no `composeDown` follows.
      if (options.recreate) await started.stopContainers?.().catch(() => {});
      await started.handle.stop().catch(() => {});
    }
    throw err;
  }
  return started.handle;
}

/** The shell commands that `lo1.yaml` sets for a service, each doing nothing if it isn't set. */
function createUserHooks(
  service: ServiceConfig,
  variables: Variables,
  options: StartServiceOptions,
  deps: StartServiceDeps,
) {
  const run = async (hook: "preStart" | "postStart") => {
    const command = service.hooks?.[hook];
    if (!command) return;
    await deps.executeHook(`${options.serviceName}:${hook}`, command, {
      cwd: resolve(options.workspaceDir, service.path),
      ...variables,
      signal: options.signal,
      onOutput: options.onHookOutput,
    });
  };
  return { preStart: () => run("preStart"), postStart: () => run("postStart") };
}

function plannedRunner({ run }: PluginLifecycle): Runner {
  return run.kind === "process" ? "process" : "compose";
}

/** Adds the command that a plugin planned for the service's process, if it did. */
function withPlannedCommand(options: StartServiceOptions): ServiceConfig {
  const { serviceConfig, plugin, registry } = options;
  if (plugin?.run.kind !== "process") return serviceConfig;
  return { ...serviceConfig, command: fillRequired(registry, plugin.run.command, "host") };
}

/** Whether a service runs an image or a Compose file of its own. */
function runsOwnContainer(service: ServiceConfig): boolean {
  return service.mode === "container" && Boolean(service.containerImage || service.compose);
}

/** How lo1 runs a service that no plugin planned. Throws if this version can't run it. */
export function selectRunner(serviceName: string, serviceConfig: ServiceConfig): Runner {
  if (!BUILTIN_TYPES.has(serviceConfig.type)) {
    throw new ServiceStartError(
      `Service "${serviceName}" has type "${serviceConfig.type}", but no plugin planned what to run`,
    );
  }

  if (serviceConfig.mode === "dev") {
    if (serviceConfig.command) return "process";
    throw new ServiceStartError(`Service "${serviceName}" is in dev mode but has no command`);
  }

  if (runsOwnContainer(serviceConfig)) return "compose";

  throw new ServiceStartError(
    `Service "${serviceName}" (type: ${serviceConfig.type}, mode: ${serviceConfig.mode}) ` +
      `has no valid runner: container mode needs a containerImage or a compose file`,
  );
}

async function startRunner(
  runner: Runner,
  options: StartServiceOptions,
  variables: Variables,
  deps: StartServiceDeps,
): Promise<StartedRunner> {
  return runner === "process"
    ? startWithProcess(options, variables, deps)
    : startWithCompose(options, deps);
}

async function waitUntilReady(
  started: StartedRunner,
  options: StartServiceOptions,
  deps: StartServiceDeps,
): Promise<void> {
  await started.waitForContainers?.();
  try {
    if (options.serviceConfig.initTask) {
      await waitForInitTask(started, options);
    } else {
      await waitForReadiness(started, options, deps);
    }
  } catch (err) {
    // Not being able to read the log mustn't hide why the service failed.
    if (!options.signal?.aborted) await started.showOutput?.().catch(() => {});
    throw err;
  }
}

/**
 * An init task (a migration, a seed script) counts as started once it has
 * exited successfully, so services in later layers see its results.
 * Compose-run init tasks are waited on by `waitForContainers` instead.
 */
async function waitForInitTask(started: StartedRunner, options: StartServiceOptions) {
  if (!started.exited) return;

  const code = await raceAbort(started.exited, options.signal);
  if (code === "aborted") throw new ServiceStartError("Startup aborted");
  if (code !== 0) {
    const { serviceName } = options;
    const reason = describeExit(code);
    throw new ServiceStartError(
      `Init task "${serviceName}" ${reason}. ${buildLogsHint(serviceName)}`,
    );
  }
}

/** There's no code when the command couldn't run, or when a signal ended it. */
function describeExit(code: number | null): string {
  return code === null ? "couldn't run or was killed" : `exited with code ${code}`;
}

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | "aborted"> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Nobody else handles its failure, which would crash lo1.
    promise.catch(() => {});
    return Promise.resolve("aborted");
  }

  return new Promise((resolvePromise, reject) => {
    const onAbort = () => resolvePromise("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Waits for the readiness probe to succeed, unless the service's process fails first. */
async function waitForReadiness(
  { commandExited }: StartedRunner,
  { serviceName, serviceConfig, signal }: StartServiceOptions,
  deps: StartServiceDeps,
): Promise<void> {
  const url = serviceConfig.readinessProbe;
  if (!url) return;

  const probe = new AbortController();
  const signals = signal ? [signal, probe.signal] : [probe.signal];
  const ready = deps.waitForReady({ url, serviceName, signal: AbortSignal.any(signals) });
  try {
    await Promise.race(
      commandExited ? [ready, rejectOnFailure(serviceName, commandExited)] : [ready],
    );
  } finally {
    probe.abort();
  }
}

/**
 * Rejects if the process fails, and otherwise never settles. Exiting with code 0 isn't a failure:
 * some commands start a server in the background and then finish.
 */
function rejectOnFailure(serviceName: string, exited: Promise<number | null>): Promise<never> {
  return new Promise((_resolve, reject) => {
    void exited.then((code) => {
      if (code === 0) return;
      const message = `Service "${serviceName}" ${describeExit(code)} before it was ready`;
      reject(new ServiceStartError(`${message}. ${buildLogsHint(serviceName)}`));
    });
  });
}

function startWithProcess(
  options: StartServiceOptions,
  variables: Variables,
  deps: StartServiceDeps,
): StartedRunner {
  const { serviceName, serviceConfig } = options;

  if (!serviceConfig.command) {
    throw new ServiceStartError(`Service "${serviceName}" is in dev mode but has no command`);
  }

  const logFile = options.detached
    ? join(logDir(options.workspaceDir), `${serviceName}.log`)
    : undefined;
  const logStart = logFile ? getLogSize(logFile) : 0;

  const handle = deps.startProcess({
    serviceName,
    command: serviceConfig.command,
    cwd: resolve(options.workspaceDir, serviceConfig.path),
    ...variables,
    onOutput: options.onOutput,
    logFile,
  });

  return {
    handle: {
      serviceName,
      type: "process",
      pid: handle.pid,
      get running() {
        return handle.running;
      },
      stop: async (timeout) => {
        await handle.stop(timeout);
      },
      detach: () => handle.detach(),
    },
    exited: handle.exitPromise,
    commandExited: handle.commandExited,
    showOutput: logFile ? () => showLog(logFile, logStart, options) : undefined,
  };
}

/** Shows the last lines that a service has written to its log since it started. */
async function showLog(
  file: string,
  start: number,
  { serviceName: service, onOutput }: StartServiceOptions,
): Promise<void> {
  for (const text of await readLinesSince(file, start, SHOWN_LOG_LINES)) {
    onOutput?.({ service, stream: "stdout", text, timestamp: new Date(), isLogged: true });
  }
}

/** What a service is called in Compose: one name, or one for each container of a plan. */
function composeServiceNames({ serviceName, plugin }: StartServiceOptions): string[] {
  if (plugin?.run.kind !== "containers") return [serviceName];
  return Object.keys(plugin.run.containers).map((key) => containerName(serviceName, key));
}

/**
 * The containers of a plan that have to stay up: all but an init task's main one, and those
 * that another container waits for to finish.
 */
function longRunningContainers({ serviceName, serviceConfig, plugin }: StartServiceOptions) {
  if (plugin?.run.kind !== "containers") return [];
  const { containers } = plugin.run;
  const finishing = Object.values(containers).flatMap(({ depends_on: dependencies = {} }) =>
    Object.keys(dependencies).filter(
      (key) => dependencies[key].condition === "service_completed_successfully",
    ),
  );
  if (serviceConfig.initTask) finishing.push("main");
  return Object.keys(containers)
    .filter((key) => !finishing.includes(key))
    .map((key) => containerName(serviceName, key));
}

/**
 * Starts a containerImage or compose-file service, or a plan's containers, in
 * the service's dependency layer. `waitForContainers` then waits until each container is
 * running (healthy, if it has a healthcheck) or, for an init task, until the main one has
 * exited with code 0.
 */
async function startWithCompose(
  options: StartServiceOptions,
  deps: StartServiceDeps,
): Promise<StartedRunner> {
  const { serviceName, serviceConfig, compose, signal } = options;
  if (!compose) {
    throw new ServiceStartError(
      `Service "${serviceName}" runs through Docker Compose, but no compose project was given`,
    );
  }

  const services = composeServiceNames(options);
  const stopContainers = () => deps.composeStop({ ...compose, services });
  let logs: ComposeLogsHandle;
  try {
    logs = await startContainers(options, compose, deps);
  } catch (err) {
    // Compose can have started some of them before it failed or was interrupted.
    if (options.recreate && serviceConfig.initTask) await stopContainers().catch(() => {});
    throw describeComposeFailure(serviceName, err);
  }

  return {
    handle: {
      serviceName,
      type: "compose",
      running: true,
      // Compose services are stopped by composeDown along with the infrastructure.
      stop: async () => logs.kill(),
      releaseLogs: () => logs.kill(),
    },
    waitForContainers: () => {
      const waiting = deps.composeWait({
        ...compose,
        services,
        signal,
        waitForExit: serviceConfig.initTask ? [serviceName] : [],
        mustKeepRunning: longRunningContainers(options),
      });
      return waitWithLogs(waiting, logs, signal);
    },
    stopContainers,
  };
}

/** Names the service, and gives Docker's reason, which is the last line that it wrote. */
function describeComposeFailure(serviceName: string, err: unknown): unknown {
  if (!(err instanceof ComposeExecError)) return err;
  const reason = err.stderr?.trim().split("\n").at(-1)?.trim();
  const message = `Service "${serviceName}" couldn't start: ${err.message}`;
  return new ComposeExecError(reason ? `${message}: ${reason}` : message, err.stderr);
}

/** Follows only the service's own logs, unless it can't start: a helper can be the reason. */
async function startContainers(
  options: StartServiceOptions,
  compose: ComposeContext,
  deps: StartServiceDeps,
): Promise<ComposeLogsHandle> {
  const { config, workspaceDir, serviceName, signal } = options;
  const services = composeServiceNames(options);
  const helpers = await deps.findComposeHelpers(config, workspaceDir, serviceName);

  const start = () => composeUpWithHelpers(options, compose, helpers, deps);
  const follow = (failedSince?: Date) =>
    deps.composeLogs(
      {
        ...compose,
        services: failedSince ? [...services, ...helpers] : services,
        since: failedSince,
      },
      (line) => options.onOutput?.({ ...line, timestamp: new Date() }),
    );
  return startWithLogs(start, follow, signal);
}

/**
 * Brings up a compose-run service with --no-deps, which keeps compose from
 * also starting whatever its depends_on names and so re-running lo1 services
 * such as an init task that has already completed. Helpers from the service's
 * own compose file are started alongside it instead.
 */
async function composeUpWithHelpers(
  options: StartServiceOptions,
  compose: ComposeContext,
  helpers: string[],
  deps: StartServiceDeps,
): Promise<void> {
  const { signal } = options;
  const services = composeServiceNames(options);

  if (options.recreate && helpers.length > 0) {
    // A restart replaces the service's container, not its helpers'.
    await deps.composeUp({ ...compose, services: helpers, noDeps: true, signal });
    await deps.composeUp({ ...compose, services, noDeps: true, signal, forceRecreate: true });
    return;
  }

  await deps.composeUp({
    ...compose,
    services: [...services, ...helpers],
    noDeps: true,
    signal,
    forceRecreate: options.recreate,
  });
}
