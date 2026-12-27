import { resolve } from "node:path";
import { format } from "node:util";
import type { Plugin, PluginContext, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { extraComposeFile, usesComposeFile } from "../compose/generate";
import type { ServicePlans } from "../compose/plan";
import { toPlannedServices, type PlannedServices } from "../discovery/ports";
import type { EndpointRegistry } from "../discovery/registry";
import { Lo1Error } from "../errors";
import { getMessage } from "../plugin/import";
import { loadPlugins } from "../plugin/loader";
import { planServices, type ComposeFileServices } from "../plugin/plan";
import { resolvePluginSettings } from "../plugin/settings";
import { getAcmeConfig, verifyAcmeEnv } from "../tls/acme";
import { resolveServiceFilter } from "./filter";
import { BUILTIN_TYPES, selectRunner } from "./service";
import type { OrchestratorDeps, OrchestratorEvent, StartOptions } from "./types";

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
  config = applyFilter(config, options.serviceFilter);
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
  const registry = deps.buildEndpointRegistry(config, plannedServices);
  const composeResult = deps.generateCompose(config, plans);
  await checkPlannedContainers(deps, composeResult, plans, workspaceDir);
  return { config, dag, registry, plugins, extraServices, plans, plannedServices, composeResult };
}

/**
 * Loads the plugins the named services need, and checks those services' settings.
 * A problem with another service's plugin or settings doesn't matter here.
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

/** The variables that a service's plugin sets for its process, from asking it to plan again. */
export async function loadPlannedEnv(
  name: string,
  config: WorkspaceConfig,
  workspaceDir: string,
  emit: (event: OrchestratorEvent) => void,
): Promise<Record<string, string> | undefined> {
  const loaded = await loadNeededPlugins([name], config, workspaceDir, emit);
  const plan = await planService(name, loaded.config, loaded.plugins, workspaceDir);
  return plan?.run.kind === "process" ? plan.run.env : undefined;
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

function applyFilter(config: WorkspaceConfig, filter?: string[]): WorkspaceConfig {
  if (!filter || filter.length === 0) return config;

  const included = resolveServiceFilter(filter, config);
  const services: Record<string, (typeof config.services)[string]> = {};
  for (const [name, svc] of Object.entries(config.services)) {
    if (included.has(name)) services[name] = svc;
  }
  return { ...config, services };
}

function validatePluginTypes(
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  names = Object.keys(config.services),
): void {
  for (const name of names) {
    const { type } = config.services[name];
    if (!BUILTIN_TYPES.has(type) && !plugins.has(type)) {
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
