import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Plugin, WorkspaceConfig } from "@lo1/sdk";
import { createLog } from "../debug";

const debug = createLog("orchestrator");
import { createLineBuffer } from "../output/line-buffer";
import type { EndpointRegistry } from "../discovery/registry";
import { loadWorkspaceConfig } from "../config/loader";
import { buildDag } from "../dag/index";
import { buildEndpointRegistry } from "../discovery/registry";
import {
  generateCompose,
  writeComposeFile,
  preprocessServiceComposeFiles,
  discoverExtraComposeServices,
  extraComposeInitTasks,
} from "../compose/generate";
import type { ServicePlans } from "../compose/plan";
import { generateCaddyfile, writeCaddyfile, type CaddyfileResult } from "../proxy/caddyfile";
import { generateHostsBlock, applyHosts } from "../hosts/index";
import {
  checkComposeYaml,
  composeUp,
  composeWait,
  composeLogs,
  startWithLogs,
  waitWithLogs,
} from "../runner/compose";
import { loadPlugins } from "../plugin/loader";
import { executeHook } from "../hooks/executor";
import { initLogDir } from "../logs/writer";
import { trustCaddyCa as defaultTrustCaddyCa } from "../tls/setup";
import { getAcmeConfig, writeProxyDockerfile } from "../tls/acme";
import { createPluginLifecycle, type PluginLifecycle } from "../plugin/lifecycle";
import { execInContainer } from "../runner/exec";
import { raceAbort, startService as defaultStartService } from "./service";
import { withStateLock } from "./lock";
import { writeState as defaultWriteState } from "./state";
import { loadWorkspace, OrchestratorError, type LoadedWorkspace } from "./load";
import { hydrateHandles, isReplaced } from "./stop";
import { findPortConflicts, PortConflictError } from "../doctor/ports";
import type {
  OrchestratorDeps,
  StartOptions,
  StartResult,
  StartTimings,
  PhaseTiming,
  OrchestratorEvent,
  ServiceState,
  WorkspaceState,
} from "./types";
import type { ComposeContext, ServiceHandle } from "./service";

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new OrchestratorError("Startup aborted");
  }
}

type WorkspaceHookContext = {
  hookName: "postInfrastructure" | "postSetup" | "preStop";
  config: WorkspaceConfig;
  workspaceDir: string;
  signal?: AbortSignal;
  deps: OrchestratorDeps;
  emit: (event: OrchestratorEvent) => void;
};

type LayerStartContext = {
  layers: string[][];
  config: WorkspaceConfig;
  plugins: Map<string, Plugin>;
  plans: ServicePlans;
  registry: EndpointRegistry;
  workspaceDir: string;
  compose: ComposeContext;
  processes: ProcessRecord;
  onServiceReady?: (handle: ServiceHandle) => void;
  detached: boolean;
  signal?: AbortSignal;
  deps: OrchestratorDeps;
  emit: (event: OrchestratorEvent) => void;
};

function createDefaultDeps(): OrchestratorDeps {
  return {
    loadConfig: loadWorkspaceConfig,
    loadPlugins,
    buildDag,
    buildEndpointRegistry,
    generateCompose,
    writeComposeFile,
    generateCaddyfile,
    writeCaddyfile,
    writeProxyDockerfile: (config, workspaceDir) =>
      writeProxyDockerfile(getAcmeConfig(config), workspaceDir),
    generateHostsBlock,
    applyHosts,
    checkComposeYaml,
    removeHosts: () => import("../hosts/index").then((m) => m.removeHosts()),
    composeUp,
    composeWait,
    composeLogs,
    discoverExtraComposeServices,
    composeDown: (opts) => import("../runner/compose").then((m) => m.composeDown(opts)),
    composePs: (opts) => import("../runner/compose").then((m) => m.composePs(opts)),
    startService: defaultStartService,
    executeHook,
    trustCaddyCa: defaultTrustCaddyCa,
    readState: (dir) => import("./state").then((m) => m.readState(dir)),
    writeState: defaultWriteState,
    withStateLock,
    removeState: (dir) => import("./state").then((m) => m.removeState(dir)),
    findPortConflicts: (config, planned) => findPortConflicts(config, planned),
    initLogDir,
    execInContainer: (options) => execInContainer(options),
  };
}

type GeneratedFiles = {
  composeResult: ReturnType<OrchestratorDeps["generateCompose"]>;
  infraInitTasks: string[];
  caddyResult: CaddyfileResult;
};

/** What the steps of a start share. */
type StartContext = {
  options: StartOptions;
  workspaceDir: string;
  deps: OrchestratorDeps;
  emit: (event: OrchestratorEvent) => void;
};

export async function startWorkspace(
  options: StartOptions,
  overrides: Partial<OrchestratorDeps> = {},
): Promise<StartResult> {
  const { signal, workspaceDir = "." } = options;
  debug("startWorkspace: dir=%s", workspaceDir);
  const deps = { ...createDefaultDeps(), ...overrides };
  const emit = options.onEvent ?? (() => {});
  const ctx: StartContext = { options, workspaceDir, deps, emit };
  const timer = createPhaseTimer();

  const loaded = await loadBeforeChanges(ctx, timer);
  const { config, plugins, registry, plannedServices } = loaded;
  const runId = options.runId ?? randomUUID();
  await prepareForRun(ctx, loaded, runId);
  const generated = await generateFiles(ctx, loaded);
  checkAborted(signal);

  // `lo1 down --clean` removes the volumes of the project that this file names. If anything above
  // fails, it has to keep naming the last one that ran.
  await deps.writeComposeFile(generated.composeResult.yaml, workspaceDir);

  // Write state early so teardown can find the compose project on failure.
  const baseState = createBaseState(ctx, loaded, generated, runId);
  await deps.writeState({ ...baseState, ready: false }, workspaceDir);
  const saveServices = createStateSaver(deps, baseState);
  options.onStateSaved?.(baseState);

  const { projectName, fileArgs } = generated.composeResult;
  const compose: ComposeContext = { projectName, fileArgs, cwd: workspaceDir };
  const infraLogs = await startInfrastructure(ctx, compose, generated);
  await trustProxyCertificates(ctx, config, generated);
  timer.mark("infrastructure", infraLogs !== undefined);
  checkAborted(signal);

  const hookCtx = { config, workspaceDir, signal, deps, emit };
  await runWorkspaceHook({ hookName: "postInfrastructure", ...hookCtx });
  timer.mark("setup", Boolean(config.hooks?.postInfrastructure));

  emit({ kind: "phase", phase: "Starting services" });
  const handles = await startServicesInLayers(
    createLayerContext(ctx, loaded, compose, saveServices),
  );
  await saveServices(buildServiceState(handles), { ready: true });
  await runWorkspaceHook({ hookName: "postSetup", ...hookCtx });
  timer.mark("services", true);

  emit({ kind: "phase", phase: "Ready" });
  return {
    handles,
    composeOptions: { ...compose },
    config,
    logsHandle: createLogsHandle(infraLogs, handles),
    plugins,
    registry,
    plannedServices,
    compose,
    timings: timer.result(),
  };
}

/**
 * Loads and checks the workspace, and lets the caller stop here. This comes before the previous
 * run is stopped, so that a mistake found here leaves it running.
 */
async function loadBeforeChanges(
  { options, workspaceDir, deps, emit }: StartContext,
  timer: PhaseTimer,
): Promise<LoadedWorkspace> {
  const { signal } = options;
  // Nothing has changed yet, so on Ctrl+C there's no need to wait for a plugin that's planning.
  const loaded = await raceAbort(loadWorkspace(deps, options, workspaceDir, emit), signal);
  if (loaded === "aborted") throw new OrchestratorError("Startup aborted");
  checkAborted(signal);
  const { config, plannedServices } = loaded;
  await timer.exclude(async () => options.beforeChanges?.({ config, plannedServices }));
  checkAborted(signal);
  options.onLoaded?.();
  return loaded;
}

/** Stops any previous run, clears its logs, and checks that the ports are free. */
async function prepareForRun(
  ctx: StartContext,
  { config, plannedServices }: LoadedWorkspace,
  runId: string,
): Promise<void> {
  const { workspaceDir, deps } = ctx;
  await cleanupStaleWorkspace(ctx, runId);
  await deps.initLogDir(workspaceDir);

  // Checked once the previous run has stopped, since it may hold the same ports.
  const conflicts = await deps.findPortConflicts(config, plannedServices);
  if (conflicts.length > 0) throw new PortConflictError(conflicts);
}

/** What the state file has from the start. Only `services` changes during the run. */
function createBaseState(
  { options: { modeOverride }, workspaceDir }: StartContext,
  { config, leftOut, plannedServices }: LoadedWorkspace,
  { composeResult, infraInitTasks }: GeneratedFiles,
  runId: string,
): WorkspaceState {
  return {
    runId,
    workspaceName: config.name,
    projectName: composeResult.projectName,
    fileArgs: composeResult.fileArgs,
    workspaceDir,
    services: {},
    ...(modeOverride && { modeOverride }),
    ...(leftOut.length > 0 && { leftOut }),
    infraServices: composeResult.infraServices,
    infraInitTasks,
    ...(Object.keys(plannedServices).length > 0 && { plannedServices }),
  };
}

/** Has the user's machine trust the certificates that the proxy issues for local domains. */
async function trustProxyCertificates(
  { workspaceDir, deps, emit }: StartContext,
  config: WorkspaceConfig,
  { composeResult, caddyResult: { internalDomains } }: GeneratedFiles,
): Promise<void> {
  if (!config.proxy?.tls?.enabled || internalDomains.length === 0) return;

  debug("trustProxyCertificates: trusting Caddy CA for %d domain(s)", internalDomains.length);
  emit({ kind: "phase", phase: "Trusting Caddy CA" });
  const trust = await deps.trustCaddyCa(`${composeResult.projectName}-proxy`, workspaceDir);
  if (trust?.warning) emit({ kind: "error", message: trust.warning });
}

/** Its `kill` stops following the logs of the infrastructure and of every service. */
function createLogsHandle(infraLogs: { kill: () => void } | undefined, handles: ServiceHandle[]) {
  return {
    kill: () => {
      infraLogs?.kill();
      for (const handle of handles) handle.releaseLogs?.();
    },
  };
}

type PhaseTimer = ReturnType<typeof createPhaseTimer>;

/** Measures consecutive startup phases; `mark` closes the phase that just ran. */
function createPhaseTimer() {
  let startedAt = Date.now();
  let phaseStart = startedAt;
  const phases: PhaseTiming[] = [];
  return {
    /** Leaves out time spent waiting for the user, such as for a password. */
    async exclude(wait: () => Promise<void>) {
      const waitStart = Date.now();
      await wait();
      const waited = Date.now() - waitStart;
      startedAt += waited;
      phaseStart += waited;
    },
    mark(name: string, include: boolean) {
      const now = Date.now();
      if (include) phases.push({ name, ms: now - phaseStart });
      phaseStart = now;
    },
    result: (): StartTimings => ({ totalMs: Date.now() - startedAt, phases }),
  };
}

async function cleanupStaleWorkspace(
  { workspaceDir, deps, emit }: StartContext,
  runId: string,
): Promise<void> {
  const existingState = await deps.readState(workspaceDir);
  if (!existingState) return;

  emit({ kind: "phase", phase: "Cleaning up previous workspace run" });
  // From here on it's this run's to stop, so the `lo1 up` that started it leaves it alone.
  await deps.writeState({ ...existingState, runId }, workspaceDir);
  const staleHandles = hydrateHandles(existingState);
  for (const handle of staleHandles) {
    await handle.stop();
  }

  // Another run can only have taken over if `lo1 down` went ahead without this one.
  if (await isReplaced(deps.readState, workspaceDir, runId)) {
    throw new OrchestratorError("Another lo1 up has started this workspace");
  }

  // If the rest fails, nothing should stop them again: something else could have their pids.
  await deps.writeState({ ...existingState, runId, services: {} }, workspaceDir);
  await deps.composeDown({
    projectName: existingState.projectName,
    fileArgs: existingState.fileArgs,
    cwd: existingState.workspaceDir,
  });
  await deps.removeState(workspaceDir);
}

/** Writes the files that the new run needs, apart from lo1's own Compose file. */
async function generateFiles(
  { workspaceDir, deps, emit }: StartContext,
  { config, extraServices, registry, plannedServices, composeResult }: LoadedWorkspace,
): Promise<GeneratedFiles> {
  emit({ kind: "phase", phase: "Generating compose and proxy config" });
  if (getAcmeConfig(config)) await deps.writeProxyDockerfile(config, workspaceDir);
  await preprocessServiceComposeFiles(config, workspaceDir, registry);

  const infraInitTasks = extraComposeInitTasks(config);
  composeResult.infraServices.push(...extraServices);

  const caddyResult = deps.generateCaddyfile(config, plannedServices);
  await deps.writeCaddyfile(caddyResult.content, workspaceDir);

  const hostsBlock = deps.generateHostsBlock(caddyResult.domains);
  if (hostsBlock) await deps.applyHosts(hostsBlock);

  return { composeResult, infraInitTasks, caddyResult };
}

/** Handles what Compose prints while it starts the infrastructure, showing whole lines. */
function createInfraOutput(emit: StartContext["emit"]) {
  const emitLine = (stream: "stdout" | "stderr") => (text: string) =>
    emit({
      kind: "output",
      line: { service: "infrastructure", stream, text, timestamp: new Date() },
    });
  const buffers = {
    stdout: createLineBuffer(emitLine("stdout")),
    stderr: createLineBuffer(emitLine("stderr")),
  };
  return ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => buffers[stream](text);
}

/**
 * Starts the infrastructure layer: the proxy and the extraCompose services. lo1
 * services that run through compose are started later, in their dependency layer.
 */
async function startInfrastructure(
  { options: { signal }, deps, emit }: StartContext,
  compose: ComposeContext,
  { composeResult: { infraServices: services }, infraInitTasks }: GeneratedFiles,
): Promise<{ kill: () => void } | undefined> {
  debug("startInfrastructure: %d services", services.length);
  if (services.length === 0) return undefined;

  emit({ kind: "phase", phase: "Starting infrastructure" });
  const composeOptions = { ...compose, services, signal, onOutput: createInfraOutput(emit) };
  const followLogs = (since?: Date) =>
    deps.composeLogs({ ...composeOptions, since }, ({ service, stream, text }) =>
      emit({ kind: "output", line: { service, stream, text, timestamp: new Date() } }),
    );
  const start = () => deps.composeUp(composeOptions);
  const logsHandle = await startWithLogs(start, followLogs, signal);

  try {
    const waiting = deps.composeWait({ ...compose, services, signal, waitForExit: infraInitTasks });
    await waitWithLogs(waiting, logsHandle, signal);
  } catch (err) {
    logsHandle.kill();
    throw err;
  }

  return logsHandle;
}

export function buildServiceState(handles: ServiceHandle[]): Record<string, ServiceState> {
  const services: Record<string, ServiceState> = {};
  for (const h of handles) {
    // A finished init task has nothing left to stop, and its pid may be reused.
    if (h.type === "process" && !h.running) continue;
    services[h.serviceName] = {
      runner: h.type,
      ...(h.pid !== undefined && { pid: h.pid }),
      ...(h.containerId !== undefined && { containerId: h.containerId }),
    };
  }
  return services;
}

/** Saves a starting run's services over what it has already saved. */
function createStateSaver(
  deps: Pick<OrchestratorDeps, "readState" | "writeState" | "withStateLock">,
  baseState: WorkspaceState,
) {
  const { runId, workspaceDir } = baseState;
  let lastSaved = baseState.services;

  const save = async (services: Record<string, ServiceState>, ready: boolean) => {
    const current = await deps.readState(workspaceDir);
    // `lo1 down` has gone ahead without this run, and another `lo1 up` may have started since.
    if (!current || current.runId !== runId) return;

    // A hook can run `lo1 restart`, which records a process that this run doesn't know about.
    const restarted = Object.entries(current.services).filter(
      ([name, service]) => !isDeepStrictEqual(service, lastSaved[name]),
    );
    await deps.writeState(
      { ...baseState, services: { ...services, ...Object.fromEntries(restarted) }, ready },
      workspaceDir,
    );
    lastSaved = services;
  };
  return (services: Record<string, ServiceState>, { ready }: { ready: boolean }) =>
    deps.withStateLock(workspaceDir, () => save(services, ready));
}

type ProcessRecord = ReturnType<typeof createProcessRecord>;

/**
 * Saves the host processes started so far. Compose keeps track of containers, but if lo1 is
 * killed while it's starting, only this lets the next `lo1 up` or `lo1 down` find a process.
 */
function createProcessRecord(write: (services: Record<string, ServiceState>) => Promise<void>) {
  const handles: ServiceHandle[] = [];
  let writing = Promise.resolve();

  /** One at a time, since a layer's services start together. Leaves out what has stopped. */
  const save = () => {
    // A write that failed has been reported, and mustn't stop later ones.
    writing = writing.catch(() => {}).then(() => write(buildServiceState(handles)));
    return writing;
  };

  return {
    save,
    add: async (handle: ServiceHandle) => {
      if (handle.type !== "process") return;
      handles.push(handle);
      await save();
    },
  };
}

async function runWorkspaceHook(ctx: WorkspaceHookContext): Promise<void> {
  const command = ctx.config.hooks?.[ctx.hookName];
  if (!command) return;

  ctx.emit({ kind: "phase", phase: `Running ${ctx.hookName} hook` });
  await ctx.deps.executeHook(`workspace:${ctx.hookName}`, command, {
    cwd: ctx.workspaceDir,
    env: {},
    signal: ctx.signal,
    onOutput: (output) => ctx.emit({ kind: "hook", hook: ctx.hookName, output }),
  });
}

function findPluginLifecycle(name: string, ctx: LayerStartContext): PluginLifecycle | undefined {
  const plan = ctx.plans.get(name);
  const plugin = ctx.plugins.get(ctx.config.services[name].type);
  if (!plan || !plugin) return undefined;
  return createPluginLifecycle({
    ...ctx,
    name,
    plugin,
    plan,
    execInContainer: ctx.deps.execInContainer,
  });
}

async function startLayerService(name: string, ctx: LayerStartContext): Promise<ServiceHandle> {
  const serviceConfig = ctx.config.services[name];
  ctx.emit({ kind: "service", service: name, status: "starting" });
  const handle = await ctx.deps.startService({
    serviceName: name,
    serviceConfig,
    config: ctx.config,
    registry: ctx.registry,
    workspaceDir: ctx.workspaceDir,
    compose: ctx.compose,
    plugin: findPluginLifecycle(name, ctx),
    detached: ctx.detached,
    signal: ctx.signal,
    onStarted: ctx.processes.add,
    onOutput: (line) => ctx.emit({ kind: "output", line }),
    onHookOutput: (output) => ctx.emit({ kind: "hook", hook: name, output }),
  });
  // An init task has finished by now, and something else could be given its pid.
  if (serviceConfig.initTask) await ctx.processes.save();
  const status = serviceConfig.initTask ? "completed" : "started";
  ctx.emit({ kind: "service", service: name, status });
  return handle;
}

/**
 * Shows a failure while the rest of its layer is still starting. lo1 only stops once they
 * have finished, which can take long enough for the user to press Ctrl+C.
 */
function reportEarlyFailure(
  name: string,
  err: unknown,
  starting: Set<string>,
  { signal, emit }: LayerStartContext,
): void {
  if (signal?.aborted || starting.size === 0) return;
  const reason = err instanceof Error ? err.message : String(err);
  const others = [...starting].join(", ");
  emit({
    kind: "error",
    message: `${name} couldn't start: ${reason}. Waiting for ${others} before stopping`,
  });
}

function createLayerContext(
  { options, workspaceDir, deps, emit }: StartContext,
  { config, dag, plugins, plans, registry }: LoadedWorkspace,
  compose: ComposeContext,
  saveServices: ReturnType<typeof createStateSaver>,
): LayerStartContext {
  return {
    layers: dag.layers,
    config,
    plugins,
    plans,
    registry,
    workspaceDir,
    compose,
    processes: createProcessRecord((services) => saveServices(services, { ready: false })),
    onServiceReady: options.onServiceReady,
    detached: options.detached === true,
    signal: options.signal,
    deps,
    emit,
  };
}

/**
 * Starts a layer's services together, and waits for all of them even if one fails. Returns those
 * that started, for the caller to clean up, and the failures in the order they happened.
 */
async function startLayer(
  layer: string[],
  ctx: LayerStartContext,
): Promise<{ started: ServiceHandle[]; failures: unknown[] }> {
  const names = layer.filter((name) => ctx.config.services[name].mode !== "skip");
  const starting = new Set(names);
  const failures: unknown[] = [];
  const results = await Promise.allSettled(
    names.map(async (name) => {
      try {
        const handle = await startLayerService(name, ctx);
        starting.delete(name);
        return handle;
      } catch (err) {
        starting.delete(name);
        failures.push(err);
        reportEarlyFailure(name, err, starting, ctx);
        throw err;
      }
    }),
  );
  const started = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  return { started, failures };
}

async function startServicesInLayers(ctx: LayerStartContext): Promise<ServiceHandle[]> {
  const allHandles: ServiceHandle[] = [];

  try {
    for (const [i, layer] of ctx.layers.entries()) {
      debug(
        "startServicesInLayers: layer %d/%d, %d services",
        i + 1,
        ctx.layers.length,
        layer.length,
      );
      checkAborted(ctx.signal);

      const { started, failures } = await startLayer(layer, ctx);
      for (const handle of started) {
        allHandles.push(handle);
        ctx.onServiceReady?.(handle);
      }

      // `startLayer` has already reported the others.
      if (failures.length > 0) throw failures.at(-1);
    }
  } catch (err) {
    for (const handle of allHandles) handle.releaseLogs?.();
    // Teardown then stops only what's still running, and runs no hooks for the rest.
    await ctx.processes.save().catch(() => {});
    throw err;
  }

  return allHandles;
}
