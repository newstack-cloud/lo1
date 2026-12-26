import { resolve } from "node:path";
import { format } from "node:util";
import type { Plugin, PluginContext, WorkspaceConfig } from "@lo1/sdk";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";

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
  extraComposeFile,
  extraComposeInitTasks,
  usesComposeFile,
} from "../compose/generate";
import { generateCaddyfile, writeCaddyfile, type CaddyfileResult } from "../proxy/caddyfile";
import { generateHostsBlock, applyHosts } from "../hosts/index";
import {
  checkComposeYaml,
  composeUp,
  composeWait,
  composeLogs,
  type ComposeLogLine,
} from "../runner/compose";
import { loadPlugins } from "../plugin/loader";
import { getMessage } from "../plugin/import";
import { planServices, type ComposeFileServices } from "../plugin/plan";
import type { ServicePlans } from "../compose/plan";
import { resolvePluginSettings } from "../plugin/settings";
import { executeHook } from "../hooks/executor";
import { initLogDir } from "../logs/writer";
import { trustCaddyCa as defaultTrustCaddyCa } from "../tls/setup";
import { getAcmeConfig, verifyAcmeEnv, writeProxyDockerfile } from "../tls/acme";
import { startService as defaultStartService, selectRunner, BUILTIN_TYPES } from "./service";
import { writeState as defaultWriteState } from "./state";
import { resolveServiceFilter } from "./filter";
import { hydrateHandles } from "./stop";
import { findPortConflicts, PortConflictError } from "../doctor/ports";
import type {
  OrchestratorDeps,
  StartOptions,
  StartResult,
  StartTimings,
  PhaseTiming,
  OrchestratorEvent,
  ServiceState,
} from "./types";
import type { ComposeContext, ServiceHandle } from "./service";

export class OrchestratorError extends Lo1Error {
  constructor(message: string) {
    super(message, "OrchestratorError");
    this.name = "OrchestratorError";
  }
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new OrchestratorError("Startup aborted");
  }
}

type WorkspaceHookContext = {
  hookName: "postInfrastructure" | "postSetup" | "preStop";
  config: WorkspaceConfig;
  workspaceDir: string;
  pluginEnvVars: Record<string, string>;
  signal?: AbortSignal;
  deps: OrchestratorDeps;
  emit: (event: OrchestratorEvent) => void;
};

type LayerStartContext = {
  layers: string[][];
  config: WorkspaceConfig;
  plugins: Map<string, Plugin>;
  registry: EndpointRegistry;
  pluginEnvVars: Record<string, string>;
  workspaceDir: string;
  compose: ComposeContext;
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
    removeState: (dir) => import("./state").then((m) => m.removeState(dir)),
    findPortConflicts: (config) => findPortConflicts(config),
    initLogDir,
  };
}

type LoadedWorkspace = {
  config: WorkspaceConfig;
  dag: { layers: string[][] };
  registry: EndpointRegistry;
  plugins: Map<string, Plugin>;
  /** The services in the `extraCompose` file. */
  extraServices: string[];
  composeResult: ReturnType<OrchestratorDeps["generateCompose"]>;
};

type GeneratedFiles = {
  composeResult: ReturnType<OrchestratorDeps["generateCompose"]>;
  infraInitTasks: string[];
  caddyResult: CaddyfileResult;
};

export async function startWorkspace(
  options: StartOptions,
  overrides: Partial<OrchestratorDeps> = {},
): Promise<StartResult> {
  debug("startWorkspace: dir=%s", options.workspaceDir ?? ".");
  const deps = { ...createDefaultDeps(), ...overrides };
  const emit = options.onEvent ?? (() => {});
  const workspaceDir = options.workspaceDir ?? ".";
  const timer = createPhaseTimer();

  // Before the previous run is stopped, so that a mistake found here leaves it running.
  const loaded = await loadWorkspace(deps, options, workspaceDir, emit);
  const { config, dag, registry, plugins } = loaded;
  checkAborted(options.signal);
  options.onLoaded?.();

  await cleanupStaleWorkspace(deps, workspaceDir, emit);
  await deps.initLogDir(workspaceDir);

  // Checked once the previous run has stopped, since it may hold the same ports.
  const conflicts = await deps.findPortConflicts(config);
  if (conflicts.length > 0) throw new PortConflictError(conflicts);

  const generated = await generateFiles(deps, loaded, workspaceDir, emit);
  const { composeResult, infraInitTasks, caddyResult } = generated;

  checkAborted(options.signal);

  // Write state early so teardown can find the compose project on failure.
  const baseState = {
    workspaceName: config.name,
    projectName: composeResult.projectName,
    fileArgs: composeResult.fileArgs,
    workspaceDir,
    services: {} as Record<string, ServiceState>,
    pluginEnvVars: composeResult.pluginEnvVars,
    ...(options.modeOverride && { modeOverride: options.modeOverride }),
    infraServices: composeResult.infraServices,
    infraInitTasks,
  };
  await deps.writeState({ ...baseState, ready: false }, workspaceDir);

  debug("startWorkspace: starting compose phases");
  const infraLogs = await startInfrastructure(
    deps,
    composeResult,
    infraInitTasks,
    workspaceDir,
    options,
    emit,
  );

  if (config.proxy?.tls?.enabled && caddyResult.internalDomains.length > 0) {
    debug("startWorkspace: trusting Caddy CA for %d domain(s)", caddyResult.internalDomains.length);
    emit({ kind: "phase", phase: "Trusting Caddy CA" });
    const trust = await deps.trustCaddyCa(`${composeResult.projectName}-proxy`, workspaceDir);
    if (trust?.warning) emit({ kind: "error", message: trust.warning });
  }
  timer.mark("infrastructure", infraLogs !== undefined);

  checkAborted(options.signal);

  const hookCtx = {
    config,
    workspaceDir,
    pluginEnvVars: composeResult.pluginEnvVars,
    signal: options.signal,
    deps,
    emit,
  };

  await runWorkspaceHook({ hookName: "postInfrastructure", ...hookCtx });

  timer.mark("setup", Boolean(config.hooks?.postInfrastructure));

  debug("startWorkspace: starting services");
  emit({ kind: "phase", phase: "Starting services" });
  const composeContext: ComposeContext = {
    projectName: composeResult.projectName,
    fileArgs: composeResult.fileArgs,
    cwd: workspaceDir,
  };
  const handles = await startServicesInLayers({
    layers: dag.layers,
    config,
    plugins,
    registry,
    pluginEnvVars: composeResult.pluginEnvVars,
    workspaceDir,
    compose: composeContext,
    detached: options.detached === true,
    signal: options.signal,
    deps,
    emit,
  });

  await deps.writeState(
    { ...baseState, services: buildServiceState(handles), ready: true },
    workspaceDir,
  );
  await runWorkspaceHook({ hookName: "postSetup", ...hookCtx });
  timer.mark("services", true);

  emit({ kind: "phase", phase: "Ready" });
  const composeOptions = {
    projectName: composeResult.projectName,
    fileArgs: composeResult.fileArgs,
    cwd: workspaceDir,
  };
  const logsHandle = {
    kill: () => {
      infraLogs?.kill();
      for (const handle of handles) handle.releaseLogs?.();
    },
  };
  return {
    handles,
    composeOptions,
    config,
    logsHandle,
    plugins,
    registry,
    pluginEnvVars: composeResult.pluginEnvVars,
    compose: composeContext,
    timings: timer.result(),
  };
}

/** Measures consecutive startup phases; `mark` closes the phase that just ran. */
function createPhaseTimer() {
  const startedAt = Date.now();
  let phaseStart = startedAt;
  const phases: PhaseTiming[] = [];
  return {
    mark(name: string, include: boolean) {
      const now = Date.now();
      if (include) phases.push({ name, ms: now - phaseStart });
      phaseStart = now;
    },
    result: (): StartTimings => ({ totalMs: Date.now() - startedAt, phases }),
  };
}

async function cleanupStaleWorkspace(
  deps: OrchestratorDeps,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<void> {
  const existingState = await deps.readState(workspaceDir);
  if (!existingState) return;

  emit({ kind: "phase", phase: "Cleaning up previous workspace run" });
  const staleHandles = hydrateHandles(existingState);
  for (const handle of staleHandles) {
    await handle.stop();
  }
  await deps.composeDown({
    projectName: existingState.projectName,
    fileArgs: existingState.fileArgs,
    cwd: existingState.workspaceDir,
  });
  await deps.removeState(workspaceDir);
}

/** Loads the config and its plugins, and checks them, without changing anything that's running. */
async function loadWorkspace(
  deps: OrchestratorDeps,
  options: StartOptions,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<LoadedWorkspace> {
  emit({ kind: "phase", phase: "Loading config" });
  let config = await deps.loadConfig(options.configPath);
  config = applyModeOverride(config, options.modeOverride);
  config = applyFilter(config, options.serviceFilter);
  const acme = getAcmeConfig(config);
  if (acme) verifyAcmeEnv(acme);

  emit({ kind: "phase", phase: "Building dependency graph" });
  const dag = deps.buildDag(config);
  const registry = deps.buildEndpointRegistry(config);

  emit({ kind: "phase", phase: "Loading plugins" });
  const context: PluginContext = {
    workspaceDir,
    workspaceName: config.name,
    logger: createLogger(emit),
  };
  const plugins = await deps.loadPlugins(config.plugins ?? {}, context);
  validatePluginTypes(config, plugins);
  config = await resolvePluginSettings(config, plugins, workspaceDir);
  assertCanRun(config);

  const ecFile = extraComposeFile(config);
  const extraServices = ecFile ? await deps.discoverExtraComposeServices(ecFile, workspaceDir) : [];
  const fileServices = await readComposeFileServices(deps, config, workspaceDir);
  for (const name of extraServices) fileServices.set(name, "one in the extraCompose file");
  const plans = await planServices(config, plugins, workspaceDir, fileServices);
  const composeResult = deps.generateCompose(config, plans);
  await checkPlannedContainers(deps, composeResult, plans, workspaceDir);
  return { config, dag, registry, plugins, extraServices, composeResult };
}

/**
 * Checks that Compose accepts the containers plugins planned. With a file that it can't
 * read, neither `lo1 up` nor `lo1 down` could stop the workspace again.
 */
async function checkPlannedContainers(
  deps: OrchestratorDeps,
  { yaml, projectName }: LoadedWorkspace["composeResult"],
  plans: ServicePlans,
  workspaceDir: string,
): Promise<void> {
  const planned = [...plans].filter(([, { run }]) => run.kind === "containers");
  if (planned.length === 0) return;

  try {
    await deps.checkComposeYaml(yaml, { projectName, workspaceDir });
  } catch (err) {
    const names = planned.map(([name]) => `"${name}"`).join(", ");
    throw new OrchestratorError(
      `Couldn't check the generated Compose file, which has the containers that plugins ` +
        `planned for ${names}: ${getMessage(err)}`,
    );
  }
}

/** The Compose services in services' own Compose files, with the file each is from. */
async function readComposeFileServices(
  deps: OrchestratorDeps,
  config: WorkspaceConfig,
  workspaceDir: string,
): Promise<ComposeFileServices> {
  const found: ComposeFileServices = new Map();
  for (const [name, service] of Object.entries(config.services)) {
    if (!service.compose || !usesComposeFile(service)) continue;
    const file = resolve(workspaceDir, service.path, service.compose);
    for (const composeService of await deps.discoverExtraComposeServices(file, workspaceDir)) {
      found.set(composeService, `one in the Compose file of service "${name}"`);
    }
  }
  return found;
}

/** Checks that each built-in service says what to run. */
function assertCanRun(config: WorkspaceConfig): void {
  for (const [name, service] of Object.entries(config.services)) {
    if (service.mode !== "skip" && BUILTIN_TYPES.has(service.type)) selectRunner(name, service);
  }
}

/** Writes the proxy, compose and hosts files for the new run. */
async function generateFiles(
  deps: OrchestratorDeps,
  { config, extraServices, composeResult }: LoadedWorkspace,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<GeneratedFiles> {
  emit({ kind: "phase", phase: "Generating compose and proxy config" });
  if (getAcmeConfig(config)) await deps.writeProxyDockerfile(config, workspaceDir);
  await deps.writeComposeFile(composeResult.yaml, workspaceDir);
  await preprocessServiceComposeFiles(config, workspaceDir, composeResult.pluginEnvVars);

  const infraInitTasks = extraComposeInitTasks(config);
  composeResult.infraServices.push(...extraServices);

  const caddyResult = deps.generateCaddyfile(config);
  await deps.writeCaddyfile(caddyResult.content, workspaceDir);

  const hostsBlock = deps.generateHostsBlock(caddyResult.domains);
  if (hostsBlock) await deps.applyHosts(hostsBlock);

  return { composeResult, infraInitTasks, caddyResult };
}

/**
 * Starts the infrastructure layer: the proxy and the extraCompose services. lo1
 * services that run through compose are started later, in their dependency layer.
 */
async function startInfrastructure(
  deps: OrchestratorDeps,
  composeResult: GeneratedFiles["composeResult"],
  infraInitTasks: string[],
  workspaceDir: string,
  options: StartOptions,
  emit: (event: OrchestratorEvent) => void,
): Promise<{ kill: () => void } | undefined> {
  const emitInfraLine = (stream: "stdout" | "stderr") => (text: string) =>
    emit({
      kind: "output",
      line: { service: "infrastructure", stream, text, timestamp: new Date() },
    });

  const stdoutBuffer = createLineBuffer(emitInfraLine("stdout"));
  const stderrBuffer = createLineBuffer(emitInfraLine("stderr"));

  const composeOptions = {
    projectName: composeResult.projectName,
    fileArgs: composeResult.fileArgs,
    cwd: workspaceDir,
    signal: options.signal,
    onOutput: (chunk: { stream: "stdout" | "stderr"; text: string }) => {
      (chunk.stream === "stdout" ? stdoutBuffer : stderrBuffer)(chunk.text);
    },
  };

  const emitLogLine = (line: ComposeLogLine) =>
    emit({
      kind: "output",
      line: { service: line.service, stream: line.stream, text: line.text, timestamp: new Date() },
    });

  const infraServices = composeResult.infraServices;
  if (infraServices.length === 0) return undefined;

  emit({ kind: "phase", phase: "Starting infrastructure" });
  await deps.composeUp({ ...composeOptions, services: infraServices });
  const logsHandle = deps.composeLogs({ ...composeOptions, services: infraServices }, emitLogLine);

  try {
    await deps.composeWait({
      projectName: composeResult.projectName,
      fileArgs: composeResult.fileArgs,
      services: infraServices,
      cwd: workspaceDir,
      signal: options.signal,
      waitForExit: infraInitTasks,
    });
  } catch (err) {
    logsHandle.kill();
    throw err;
  }

  return logsHandle;
}

export function applyModeOverride(
  config: WorkspaceConfig,
  mode?: "dev" | "container",
): WorkspaceConfig {
  if (!mode) return config;

  const services: Record<string, (typeof config.services)[string]> = {};
  for (const [name, service] of Object.entries(config.services)) {
    services[name] = service.mode === "skip" ? service : { ...service, mode };
  }
  return { ...config, services };
}

function applyFilter(config: WorkspaceConfig, filter?: string[]): WorkspaceConfig {
  if (!filter || filter.length === 0) return config;

  const included = resolveServiceFilter(filter, config);
  const services: Record<string, (typeof config.services)[string]> = {};
  for (const [name, svc] of Object.entries(config.services)) {
    if (included.has(name)) services[name] = svc;
  }
  return { ...config, services };
}

function validatePluginTypes(config: WorkspaceConfig, plugins: Map<string, Plugin>): void {
  for (const [name, service] of Object.entries(config.services)) {
    if (!BUILTIN_TYPES.has(service.type) && !plugins.has(service.type)) {
      throw new OrchestratorError(
        `Service "${name}" has type "${service.type}" but no matching plugin is declared`,
      );
    }
  }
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

async function runWorkspaceHook(ctx: WorkspaceHookContext): Promise<void> {
  const command = ctx.config.hooks?.[ctx.hookName];
  if (!command) return;

  ctx.emit({ kind: "phase", phase: `Running ${ctx.hookName} hook` });
  await ctx.deps.executeHook(`workspace:${ctx.hookName}`, command, {
    cwd: ctx.workspaceDir,
    env: ctx.pluginEnvVars,
    signal: ctx.signal,
    onOutput: (output) => ctx.emit({ kind: "hook", hook: ctx.hookName, output }),
  });
}

async function startServicesInLayers(ctx: LayerStartContext): Promise<ServiceHandle[]> {
  const allHandles: ServiceHandle[] = [];

  try {
    for (let i = 0; i < ctx.layers.length; i++) {
      const layer = ctx.layers[i];
      debug(
        "startServicesInLayers: layer %d/%d, %d services",
        i + 1,
        ctx.layers.length,
        layer.length,
      );
      checkAborted(ctx.signal);

      const layerPromises = layer
        .filter((name) => ctx.config.services[name].mode !== "skip")
        .map(async (name) => {
          const serviceConfig = ctx.config.services[name];
          ctx.emit({ kind: "service", service: name, status: "starting" });
          const handle = await ctx.deps.startService({
            serviceName: name,
            serviceConfig,
            config: ctx.config,
            registry: ctx.registry,
            pluginEnvVars: ctx.pluginEnvVars,
            workspaceDir: ctx.workspaceDir,
            compose: ctx.compose,
            detached: ctx.detached,
            signal: ctx.signal,
            onOutput: (line) => ctx.emit({ kind: "output", line }),
            onHookOutput: (output) => ctx.emit({ kind: "hook", hook: name, output }),
          });
          const status = serviceConfig.initTask ? "completed" : "started";
          ctx.emit({ kind: "service", service: name, status });
          return handle;
        });

      const results = await Promise.allSettled(layerPromises);
      for (const result of results) {
        if (result.status === "fulfilled") allHandles.push(result.value);
      }

      const firstFailure = results.find((r) => r.status === "rejected");
      if (firstFailure) {
        throw (firstFailure as PromiseRejectedResult).reason;
      }
    }
  } catch (err) {
    for (const handle of allHandles) {
      try {
        await handle.stop();
      } catch {
        // Best-effort cleanup
      }
    }
    throw err;
  }

  return allHandles;
}

export function createLogger(emit: (event: OrchestratorEvent) => void) {
  return {
    info: (msg: string, ...args: unknown[]) => emit({ kind: "phase", phase: format(msg, ...args) }),
    warn: (msg: string, ...args: unknown[]) =>
      emit({ kind: "error", message: format(msg, ...args) }),
    error: (msg: string, ...args: unknown[]) =>
      emit({ kind: "error", message: format(msg, ...args) }),
    debug: () => {},
  };
}
