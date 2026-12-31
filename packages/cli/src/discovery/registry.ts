import type { WorkspaceConfig, ServiceConfig, ServicePlan } from "@lo1/sdk";
import { createLog } from "../debug";
import { plannedEnvOf, type ServicePlans } from "../compose/plan";
import { getMessage } from "../plugin/import";
import {
  findPlannedService,
  canProxy,
  HOST_GATEWAY,
  serviceAddress,
  type Consumer,
  type PlannedServices,
} from "./ports";
import { mapValues, without } from "../records";
import { collectDependentEnv } from "./dependent-env";
import {
  fillReferences,
  fillVariables,
  pluginOutputs,
  ServiceReferenceError,
  setsOwnUrl,
  VARIABLE_NAME,
  type ReferenceSource,
  type VariableHandlers,
} from "./references";

const debug = createLog("discovery");

export type ServiceEndpoint = {
  name: string;
  port: number;
  hostPort: number;
  /** What its URLs start with, except the proxy's. */
  scheme: string;
  internalUrl: string;
  externalUrl: string;
  /** Unset for a service that the proxy can't serve. */
  proxyUrl?: string;
  /** `dev` for a host process. */
  mode: "dev" | "container";
};

export type EndpointRegistry = ReferenceSource & {
  endpoints: Map<string, ServiceEndpoint>;
};

export function toEnvKey(name: string): string {
  return name.replaceAll("-", "_").toUpperCase();
}

export function buildEndpointRegistry(
  config: WorkspaceConfig,
  planned: PlannedServices = {},
  plans: ServicePlans = new Map(),
): EndpointRegistry {
  const endpoints = new Map<string, ServiceEndpoint>();
  const tld = config.proxy?.tld ?? "local";
  const tlsEnabled = config.proxy?.tls?.enabled === true;
  const proxyScheme = tlsEnabled ? "https" : "http";

  debug("buildEndpointRegistry: %d services", Object.keys(config.services).length);

  for (const [name, service] of Object.entries(config.services)) {
    const address = serviceAddress(name, service, planned);
    if (!address) continue;

    const { container, port, hostPort, mode, scheme } = address;
    endpoints.set(name, {
      name,
      port,
      hostPort,
      scheme,
      internalUrl: `${scheme}://${container}:${port}`,
      externalUrl: `${scheme}://localhost:${hostPort}`,
      ...(canProxy(address) && { proxyUrl: `${proxyScheme}://${name}.${config.name}.${tld}` }),
      mode,
    });
  }

  debug("buildEndpointRegistry: %d endpoints registered", endpoints.size);
  return { endpoints, config, planned, plans };
}

/** The registry with a new plan for one service, for a restart. */
export function withPlan(
  registry: EndpointRegistry,
  name: string,
  plan: ServicePlan,
): EndpointRegistry {
  return { ...registry, plans: new Map(registry.plans).set(name, plan) };
}

/**
 * How a container reaches an endpoint: by service name on the compose network
 * when the target is itself a container, or through the host gateway when the
 * target is in dev mode, and so a process on the host.
 */
export function containerFacingUrl(endpoint: ServiceEndpoint): string {
  if (endpoint.mode === "dev") return `${endpoint.scheme}://${HOST_GATEWAY}:${endpoint.hostPort}`;
  return endpoint.internalUrl;
}

function containerFacingPort(endpoint: ServiceEndpoint): number {
  return endpoint.mode === "dev" ? endpoint.hostPort : endpoint.port;
}

export function buildDiscoveryEnvVars(
  registry: EndpointRegistry,
  consumerMode: Consumer,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [name, endpoint] of registry.endpoints) {
    const key = toEnvKey(name);
    const isContainer = consumerMode === "container";
    const url = isContainer ? containerFacingUrl(endpoint) : endpoint.externalUrl;
    const port = isContainer ? containerFacingPort(endpoint) : endpoint.hostPort;
    env[`LO1_SERVICE_${key}_URL`] = url;
    env[`LO1_SERVICE_${key}_PORT`] = String(port);
    if (endpoint.proxyUrl) env[`LO1_SERVICE_${key}_PROXY_URL`] = endpoint.proxyUrl;
  }

  return env;
}

/** The variable for a service's output, such as `LO1_SERVICE_DB_ADMIN_URL` for `adminUrl`. */
export function discoveryKey(service: string, output: string): string {
  const name = output.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll(/[.-]/g, "_");
  return `LO1_SERVICE_${toEnvKey(service)}_${name.toUpperCase()}`;
}

type ProblemHandler = NonNullable<VariableHandlers["onProblem"]>;

/** Adds a plugin's outputs for one service, over any that lo1 sets itself. */
function addServiceOutputs(
  env: Record<string, string>,
  name: string,
  registry: EndpointRegistry,
  consumerMode: Consumer,
): void {
  for (const [output, value] of Object.entries(pluginOutputs(registry, name, consumerMode))) {
    // A plugin can say that its `url` or `port` has no value, and then lo1's is wrong too.
    if (value === undefined) delete env[discoveryKey(name, output)];
    else env[discoveryKey(name, output)] = value;
  }
}

/**
 * Adds plugins' outputs for the services in `dependsOn` only, since they can hold passwords.
 * Removes lo1's own URL for any service whose plugin sets one, since lo1's would be wrong.
 */
function addPluginOutputs(
  env: Record<string, string>,
  { dependsOn }: ServiceConfig,
  registry: EndpointRegistry,
  consumerMode: Consumer,
  onProblem: ProblemHandler,
): void {
  for (const [name, { mode }] of Object.entries(registry.config.services)) {
    const isPlanned = registry.plans.has(name) || findPlannedService(registry.planned, name);
    if (mode === "skip" || !isPlanned) continue;
    if (setsOwnUrl(registry, name, consumerMode)) delete env[discoveryKey(name, "url")];
    if (!dependsOn.includes(name)) continue;
    try {
      addServiceOutputs(env, name, registry, consumerMode);
    } catch (err) {
      // Without a plan, what the plugin sets for dependents is missing too.
      const missing = registry.plans.has(name) ? `${discoveryKey(name, "*")} ` : "";
      onProblem(`the ${missing}variables from the plugin of "${name}"`, getMessage(err));
    }
  }
}

/**
 * The variables that what lo1 runs on the host mustn't get from lo1's own environment, given
 * what `buildServiceEnv` returned: those it reported as `missing`, and discovery variables from
 * another lo1 that started this one.
 */
export function findLeftOut(env: Record<string, string>, missing: string[]): string[] {
  const inherited = Object.keys(process.env).filter((key) => key.startsWith("LO1_SERVICE_"));
  // Some problems are reported for several variables at once, and don't name them.
  const names = missing.filter((name) => VARIABLE_NAME.test(name));
  return [...new Set([...names, ...inherited])].filter((name) => !Object.hasOwn(env, name));
}

export type ServiceEnvOptions = VariableHandlers & {
  /** What a plugin's plan sets. The service's own `env` wins. */
  plannedEnv?: Record<string, string>;
  /** Applied to every value, but in the service's own `env` only to what's filled in. */
  escape?: (value: string) => string;
};

/** Empties `env`, and reports each variable so that it isn't taken from the user's shell. */
function leaveOutAll(env: Record<string, string>, onLeftOut: VariableHandlers["onLeftOut"]): void {
  for (const variable of Object.keys(env)) {
    delete env[variable];
    onLeftOut?.(variable, "the service's own plan might set it to something else");
  }
}

/**
 * Everything that lo1 sets for a service. Where several sources set one variable, the order of
 * precedence is the service's own `env`, its plan, its dependencies' plugins, then discovery.
 */
export function buildServiceEnv(
  serviceName: string,
  serviceConfig: ServiceConfig,
  registry: EndpointRegistry,
  consumerMode: Consumer,
  { plannedEnv = {}, escape = (value) => value, onProblem, onLeftOut }: ServiceEnvOptions = {},
): Record<string, string> {
  debug("buildServiceEnv: service=%s consumer=%s", serviceName, consumerMode);
  const reportProblem: ProblemHandler =
    onProblem ??
    ((variable, reason) => {
      throw new ServiceReferenceError(`${variable} of ${serviceName}: ${reason}`);
    });
  const discoveryVars = buildDiscoveryEnvVars(registry, consumerMode);
  addPluginOutputs(discoveryVars, serviceConfig, registry, consumerMode, reportProblem);

  const own = serviceConfig.env ?? {};
  const handlers = { onProblem: reportProblem, onLeftOut };
  const planned = fillVariables(
    without(plannedEnv, own),
    (text, options) => fillReferences(registry, text, consumerMode, options),
    handlers,
  );
  // A variable that can't be filled in is left out, not taken from a source with lower precedence.
  const ownOrPlanned = { ...plannedEnv, ...own };
  const plan = registry.plans.get(serviceName);
  // Hooks don't get what a plan sets in its container, and mustn't get another value instead.
  const overrides = { ...(plan && plannedEnvOf(plan)), ...ownOrPlanned };
  const dependent = collectDependentEnv(serviceConfig, registry, consumerMode, overrides, handlers);
  // If the plugin couldn't be asked for the plan, there's no telling what it would override.
  if (registry.planFailures?.has(serviceName)) leaveOutAll(dependent, onLeftOut);
  return {
    ...mapValues(without(discoveryVars, ownOrPlanned), escape),
    ...mapValues(dependent, escape),
    ...mapValues(planned, escape),
    ...fillVariables(
      own,
      (text, options) => fillReferences(registry, text, consumerMode, { ...options, escape }),
      handlers,
    ),
    LO1_SERVICE_NAME: serviceName,
    LO1_WORKSPACE_NAME: registry.config.name,
  };
}
