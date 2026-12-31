import { resolve } from "node:path";
import { format } from "node:util";
import type { Plugin, PluginContext, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { extraComposeFile, usesComposeFile } from "../compose/generate";
import type { ServicePlans } from "../compose/plan";
import {
  CONSUMERS,
  findPlannedService,
  toPlannedServices,
  type PlannedServices,
} from "../discovery/ports";
import {
  checkReferences,
  findClashWarnings,
  findLeftOutVariables,
  findMissingDependencies,
} from "../discovery/check-references";
import { setsOwnUrl } from "../discovery/references";
import type { EndpointRegistry } from "../discovery/registry";
import { Lo1Error } from "../errors";
import { getMessage } from "../plugin/import";
import { loadPlugins } from "../plugin/loader";
import { planServices, type ComposeFileServices } from "../plugin/plan";
import { resolvePluginSettings } from "../plugin/settings";
import { getAcmeConfig, verifyAcmeEnv } from "../tls/acme";
import { resolveServiceFilter } from "./filter";
import { BUILTIN_TYPES, selectRunner } from "./service";
import type { OrchestratorDeps, OrchestratorEvent, StartOptions, WorkspaceState } from "./types";

export class OrchestratorError extends Lo1Error {
  constructor(message: string) {
    super(message, "OrchestratorError");
    this.name = "OrchestratorError";
  }
}

export type LoadedWorkspace = {
  config: WorkspaceConfig;
  dag: { layers: string[][] };
  registry: EndpointRegistry;
  plugins: Map<string, Plugin>;
  /** The services in the `extraCompose` file. */
  extraServices: string[];
  plans: ServicePlans;
  plannedServices: PlannedServices;
  composeResult: ReturnType<OrchestratorDeps["generateCompose"]>;
  /** The services that `--services` leaves out. */
  leftOut: string[];
};

/** Loads the config and its plugins, and checks them, without changing anything that's running. */
export async function loadWorkspace(
  deps: OrchestratorDeps,
  options: StartOptions,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<LoadedWorkspace> {
  emit({ kind: "phase", phase: "Loading config" });
  let config = await deps.loadConfig(options.configPath);
  config = applyModeOverride(config, options.modeOverride);
  const leftOut = findUnrequested(config, options.serviceFilter);
  config = skipServices(config, leftOut);
  const acme = getAcmeConfig(config);
  if (acme) verifyAcmeEnv(acme);

  emit({ kind: "phase", phase: "Building dependency graph" });
  const dag = deps.buildDag(config);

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
  const plannedServices = toPlannedServices(plans, config.services);
  const registry = deps.buildEndpointRegistry(config, plannedServices, plans);
  checkReferences(registry);
  for (const message of findWarnings(registry)) emit({ kind: "error", message });
  recordOwnUrls(registry);
  const composeResult = deps.generateCompose(config, plans);
  await checkPlannedContainers(deps, composeResult, plans, workspaceDir);
  return {
    config,
    dag,
    registry,
    plugins,
    extraServices,
    plans,
    plannedServices,
    composeResult,
    leftOut,
  };
}

function findWarnings(registry: EndpointRegistry): string[] {
  return [
    ...findClashWarnings(registry),
    ...findMissingDependencies(registry),
    ...findLeftOutVariables(registry),
  ];
}

/** Marks the planned services whose plugin gives them a URL, for the state file. */
function recordOwnUrls(registry: EndpointRegistry): void {
  for (const name of registry.plans.keys()) {
    if (CONSUMERS.some((consumer) => setsOwnUrl(registry, name, consumer))) {
      registry.planned[name].setsUrl = true;
    }
  }
}

export type LoadedPlugins = { config: WorkspaceConfig; plugins: Map<string, Plugin> };

/**
 * Loads the plugins the named services need, and checks those services' settings.
 * A problem with another service's plugin or settings doesn't matter here.
 */
export async function loadNeededPlugins(
  names: string[],
  config: WorkspaceConfig,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<LoadedPlugins> {
  const types = new Set(names.map((name) => config.services[name].type));
  const plugins = await loadPluginTypes(types, config, workspaceDir, emit);
  return { config: await resolvePluginSettings(config, plugins, workspaceDir, names), plugins };
}

function loadPluginTypes(
  types: Set<string>,
  config: WorkspaceConfig,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<Map<string, Plugin>> {
  const needed = Object.entries(config.plugins ?? {}).filter(([type]) => types.has(type));
  return loadPlugins(Object.fromEntries(needed), {
    workspaceDir,
    workspaceName: config.name,
    logger: createLogger(emit),
  });
}

/**
 * Asks plugins where their services will listen, for commands that need to know before
 * `lo1 up` has run. Loads nothing when no plugin provides a service.
 */
export async function loadPlannedServices(
  config: WorkspaceConfig,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<PlannedServices> {
  const names = Object.entries(config.services)
    .filter(([, { type, mode }]) => mode !== "skip" && !BUILTIN_TYPES.has(type))
    .map(([name]) => name);
  if (names.length === 0) return {};

  const loaded = await loadNeededPlugins(names, config, workspaceDir, emit);
  validatePluginTypes(config, loaded.plugins, names);
  const plans = await planServices(loaded.config, loaded.plugins, workspaceDir);
  return toPlannedServices(plans, config.services);
}

type LoadPlansOptions = {
  plannedServices: PlannedServices;
  workspaceDir: string;
  emit: (event: OrchestratorEvent) => void;
  /** Services that are planned separately, and so left out. */
  except?: string[];
  timeoutMs?: number;
};

export type LoadedPlans = LoadedPlugins & {
  plans: ServicePlans;
  /** Why a plugin couldn't plan a service, by service name. */
  planFailures: Map<string, string>;
};

/** The names of the services that plugins are running, by type. */
function groupByType(
  config: WorkspaceConfig,
  plannedServices: PlannedServices,
  except: string[],
): Map<string, string[]> {
  const byType = new Map<string, string[]>();
  for (const [name, { type, mode }] of Object.entries(config.services)) {
    if (mode === "skip" || BUILTIN_TYPES.has(type) || except.includes(name)) continue;
    if (!findPlannedService(plannedServices, name)) continue;
    byType.set(type, [...(byType.get(type) ?? []), name]);
  }
  return byType;
}

/**
 * Asks plugins again for the plans of the services they're running, for a command that has only
 * `lo1.yaml` and the state file. Any of them can turn out to be needed, since plugins can refer
 * to services in ways that `lo1.yaml` doesn't show. A failure only matters if one is.
 */
export async function loadPlans(
  loaded: LoadedPlugins,
  { plannedServices, workspaceDir, emit, except = [], timeoutMs = 10_000 }: LoadPlansOptions,
): Promise<LoadedPlans> {
  const { config } = loaded;
  const byType = groupByType(config, plannedServices, except);
  const services = { ...config.services };
  const plugins = new Map(loaded.plugins);
  const plans: ServicePlans = new Map();
  const planFailures = new Map<string, string>();
  const planOne = async (name: string, own: Map<string, Plugin>) => {
    const resolved = await resolvePluginSettings(config, own, workspaceDir, [name]);
    const plan = await planService(name, resolved, own, workspaceDir);
    return { service: resolved.services[name], plan };
  };
  /** Keeps a service's plan and the settings it was planned with, or why there isn't one. */
  const recordPlan = async (name: string, planning: ReturnType<typeof planOne>) => {
    try {
      const { service, plan } = await planning;
      services[name] = service;
      if (plan) plans.set(name, plan);
    } catch (err) {
      planFailures.set(name, getMessage(err));
    }
  };
  // Each plugin has one time limit for all its services, so that several can't add up.
  const planType = async ([type, names]: [string, string[]]) => {
    const deadline = Date.now() + timeoutMs;
    const beforeDeadline = <T>(work: Promise<T>) =>
      withTimeout(work, Math.max(0, deadline - Date.now()), timeoutMs);
    try {
      const own = plugins.has(type)
        ? plugins
        : await beforeDeadline(loadPluginTypes(new Set([type]), config, workspaceDir, emit));
      for (const [loadedType, plugin] of own) plugins.set(loadedType, plugin);
      for (const name of names) await recordPlan(name, beforeDeadline(planOne(name, own)));
    } catch (err) {
      for (const name of names) planFailures.set(name, getMessage(err));
    }
  };
  await Promise.all([...byType].map(planType));
  return { config: { ...config, services }, plugins, plans, planFailures };
}

/**
 * A plugin's own code may never finish, which mustn't hold up the command. `limitMs` is the
 * whole time it had, for the message, when some of that has already gone.
 */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number, limitMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    const message = `the plugin took longer than ${limitMs / 1000}s`;
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Asks one service's plugin what to run. Gives nothing for a built-in service. */
export async function planService(
  name: string,
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  workspaceDir: string,
): Promise<ServicePlan | undefined> {
  validatePluginTypes(config, plugins, [name]);
  const only = { ...config, services: { [name]: config.services[name] } };
  return (await planServices(only, plugins, workspaceDir)).get(name);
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

/** The services that aren't in `--services`, nor needed by one that is. */
function findUnrequested(config: WorkspaceConfig, filter?: string[]): string[] {
  if (!filter || filter.length === 0) return [];
  const included = resolveServiceFilter(filter, config);
  return Object.keys(config.services).filter((name) => !included.has(name));
}

/**
 * Treats services as if they had `mode: skip`. They keep their place in the config, so that a
 * reference to one isn't taken for a mistake. Their dependencies no longer matter.
 */
function skipServices(config: WorkspaceConfig, names: string[]): WorkspaceConfig {
  const skipped = names
    .filter((name) => Object.hasOwn(config.services, name))
    .map((name) => [name, { ...config.services[name], mode: "skip" as const, dependsOn: [] }]);
  return { ...config, services: { ...config.services, ...Object.fromEntries(skipped) } };
}

/**
 * `lo1.yaml` with the options that the running workspace was started with. `wanted` has
 * services to run now, even if `--services` left them out.
 */
export function applyStartOptions(
  config: WorkspaceConfig,
  { modeOverride, leftOut = [], services }: StartedWith,
  wanted: string[] = [],
): WorkspaceConfig {
  // One that was left out can have been started since, with `lo1 restart`.
  const skipped = leftOut.filter(
    (name) => !Object.hasOwn(services, name) && !wanted.includes(name),
  );
  return skipServices(applyModeOverride(config, modeOverride), skipped);
}

export type StartedWith = Pick<WorkspaceState, "modeOverride" | "leftOut" | "services">;

function validatePluginTypes(
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  names = Object.keys(config.services),
): void {
  for (const name of names) {
    const { type, mode } = config.services[name];
    if (mode !== "skip" && !BUILTIN_TYPES.has(type) && !plugins.has(type)) {
      throw new OrchestratorError(
        `Service "${name}" has type "${type}" but no matching plugin is declared`,
      );
    }
  }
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
