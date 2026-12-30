import type { Viewpoint, WorkspaceConfig } from "@lo1/sdk";
import type { ServicePlans } from "../compose/plan";
import { Lo1Error } from "../errors";
import { getMessage } from "../plugin/import";
import { serviceUrl } from "../proxy/domains";
import {
  findPlannedService,
  reachAddress,
  serviceAddress,
  type Consumer,
  type PlannedServices,
  type ServiceAddress,
} from "./ports";

/** What working out references needs to know about the workspace. */
export type ReferenceSource = {
  config: WorkspaceConfig;
  planned: PlannedServices;
  /** Plugins' plans. A planned service without one has outputs that lo1 can't work out. */
  plans: ServicePlans;
  /** Why a plugin couldn't be asked for a service's plan again, by service name. */
  planFailures?: Map<string, string>;
};

export class ServiceReferenceError extends Lo1Error {
  constructor(message: string) {
    super(message, "ServiceReferenceError");
    this.name = "ServiceReferenceError";
  }
}

const OUTPUT_NAME = /^[a-zA-Z0-9._-]+$/;
export const VARIABLE_NAME = /^[^=\s]+$/;

/** Matches `${{ service.output }}`, and `$${{ }}` for one to keep as text. */
const REFERENCE = /(\$?)\$\{\{(.*?)\}\}/gs;

type FillOptions = {
  /** Applied to what replaces each reference, or `$${{ }}`, but not to the text around it. */
  escape?: (value: string) => string;
  /** The services whose outputs are being worked out, to find ones that need each other. */
  path?: string[];
  /** Called with each reference that has no value, and why. */
  onUnavailable?: (reason: string, reference: string) => void;
};

/**
 * Fills in the references in `text`, with addresses that work for `consumer`. Gives nothing if
 * one of them has no value, such as when its service is skipped. Throws for a mistake.
 */
export function fillReferences(
  source: ReferenceSource,
  text: string,
  consumer: Consumer,
  { escape = (value) => value, path = [], onUnavailable }: FillOptions = {},
): string | undefined {
  let hasEveryValue = true;
  // Goes through all of them even once one has no value, to find mistakes in the others.
  const filled = text.replaceAll(REFERENCE, (match: string, literal: string, inner: string) => {
    if (literal) return escape(match.slice(1));
    try {
      const found = findValue(source, inner.trim(), consumer, path);
      if ("value" in found) return escape(found.value);
      onUnavailable?.(found.unavailable, match);
      hasEveryValue = false;
      return "";
    } catch (err) {
      throw new ServiceReferenceError(`${match}: ${getMessage(err)}`);
    }
  });
  return hasEveryValue ? filled : undefined;
}

/** Fills in the references in a text that can't be left out, such as a command. */
export function fillRequired(source: ReferenceSource, text: string, consumer: Consumer): string {
  const missing: string[] = [];
  const filled = fillReferences(source, text, consumer, {
    onUnavailable: (reason, reference) => missing.push(`${reference}: ${reason}`),
  });
  if (filled === undefined) {
    throw new ServiceReferenceError(`${missing.join(", ")}, and this can't start without it`);
  }
  return filled;
}

type VariableHandler = (variable: string, reason: string) => void;

export type VariableHandlers = {
  /** Called for a variable with a mistake in it, which is left out. Throws without it. */
  onProblem?: VariableHandler;
  /** Called for a variable that's left out because what it refers to has no value. */
  onLeftOut?: VariableHandler;
};

/** Fills in the variables that it can. `fill` gives nothing for one to leave out. */
export function fillVariables(
  texts: Record<string, string>,
  fill: (text: string, options: Pick<FillOptions, "onUnavailable">) => string | undefined,
  { onProblem, onLeftOut }: VariableHandlers = {},
): Record<string, string> {
  const filled: Record<string, string> = {};
  for (const [variable, text] of Object.entries(texts)) {
    const reasons = new Set<string>();
    try {
      const value = fill(text, { onUnavailable: (reason) => reasons.add(reason) });
      if (value === undefined) onLeftOut?.(variable, [...reasons].join(" and "));
      else filled[variable] = value;
    } catch (err) {
      if (!onProblem) throw err;
      onProblem(variable, getMessage(err));
    }
  }
  return filled;
}

/** What a reference stands for, or why it has no value. */
type Found = { value: string } | { unavailable: string };

function findValue(
  source: ReferenceSource,
  reference: string,
  consumer: Consumer,
  path: string[],
): Found {
  const service = findReferencedService(source.config, reference);
  if (!service) {
    const [name, output] = reference.split(".");
    throw new ServiceReferenceError(
      name && output
        ? `there's no service called "${name}"`
        : "a reference has to name a service and one of its outputs",
    );
  }
  if (source.config.services[service].mode === "skip") {
    return { unavailable: `"${service}" is skipped` };
  }

  const outputs = {
    ...standardOutputs(source, service, consumer),
    ...pluginOutputs(source, service, consumer, path),
  };
  const output = reference.slice(service.length + 1);
  if (!Object.hasOwn(outputs, output)) {
    const known = Object.keys(outputs).join(", ") || "none, since it has no port";
    throw new ServiceReferenceError(
      `"${service}" has no output called "${output}", only: ${known}`,
    );
  }
  const value = outputs[output];
  return value === undefined
    ? { unavailable: `"${output}" of "${service}" has no value` }
    : { value };
}

/** The longest match, since names can have dots in them: `db` and `db.replica`, for example. */
function findReferencedService(config: WorkspaceConfig, reference: string): string | undefined {
  return Object.keys(config.services)
    .filter((name) => reference.startsWith(`${name}.`))
    .sort((a, b) => b.length - a.length)
    .at(0);
}

/** The services that some texts refer to. References to unknown ones are left out. */
export function referencedServices(config: WorkspaceConfig, texts: string[]): string[] {
  const names = texts
    .flatMap((text) => [...text.matchAll(REFERENCE)])
    .filter(([, literal]) => !literal)
    .map(([, , inner]) => findReferencedService(config, inner.trim()));
  return [...new Set(names)].filter((name) => name !== undefined);
}

/** Every text in a service's `plugin` settings, at any depth. */
export function findSettingTexts(settings: unknown, seen = new Set<unknown>()): string[] {
  if (typeof settings === "string") return [settings];
  // A schema can return anything, even an object that contains itself.
  if (typeof settings !== "object" || settings === null || seen.has(settings)) return [];
  seen.add(settings);
  return Object.values(settings).flatMap((value) => findSettingTexts(value, seen));
}

/** What every service with a port offers, whatever its type. */
function standardOutputs(
  { config, planned }: ReferenceSource,
  name: string,
  consumer: Consumer,
): Record<string, string> {
  const service = config.services[name];
  const address = serviceAddress(name, service, planned);
  if (!address) return {};

  const { host, port } = reachAddress(address, consumer);
  const proxyUrl = findProxyUrl({ config, planned }, name);
  return {
    url: `${service.scheme ?? "http"}://${host}:${port}`,
    host,
    port: String(port),
    ...(proxyUrl && { proxyUrl }),
  };
}

function findProxyUrl(
  { config, planned }: Pick<ReferenceSource, "config" | "planned">,
  name: string,
): string | undefined {
  return config.proxy?.enabled === false ? undefined : serviceUrl(config, name, planned);
}

/**
 * The outputs that a service's own plugin gives it, with `undefined` for any that has no value.
 * Throws if they can't be worked out.
 */
export function pluginOutputs(
  source: ReferenceSource,
  name: string,
  consumer: Consumer,
  path: string[] = [],
): Record<string, string | undefined> {
  const plan = source.plans.get(name);
  if (!plan) {
    if (!findPlannedService(source.planned, name)) {
      const { plugins = {}, services } = source.config;
      if (!Object.hasOwn(plugins, services[name].type)) return {};
      throw new ServiceReferenceError(`\`lo1 up\` hasn't started "${name}" yet`);
    }
    const reason = source.planFailures?.get(name) ?? "it isn't loaded";
    throw new ServiceReferenceError(
      `couldn't ask the plugin of "${name}" for its outputs: ${reason}`,
    );
  }
  if (!plan.outputs) return {};
  if (path.includes(name)) {
    const cycle = [...path.slice(path.indexOf(name)), name].join(" → ");
    throw new ServiceReferenceError(`these services need each other's outputs: ${cycle}`);
  }

  const outputs = plan.outputs(createViewpoint(source, name, consumer, [...path, name]));
  checkOutputs(outputs);
  return outputs;
}

function checkOutputs(outputs: unknown): asserts outputs is Record<string, string | undefined> {
  checkTexts("outputs", outputs);
  for (const name of Object.keys(outputs)) {
    if (!OUTPUT_NAME.test(name)) {
      throw new ServiceReferenceError(
        `an output's name can only have letters, digits, ".", "-" and "_", not "${name}"`,
      );
    }
  }
}

/** Plugins can be JavaScript, where nothing else checks what they return. */
function checkTexts(
  method: "outputs" | "dependentEnv",
  returned: unknown,
): asserts returned is Record<string, string | undefined> {
  if (typeof returned !== "object" || returned === null || returned instanceof Promise) {
    throw new ServiceReferenceError(`${method} has to return an object, and can't be async`);
  }

  for (const [name, value] of Object.entries(returned)) {
    if (value !== undefined && typeof value !== "string") {
      throw new ServiceReferenceError(`"${name}" in ${method} has to be a string`);
    }
  }
}

/**
 * The variables that a service's plugin sets for the services that depend on it, with
 * `undefined` for any that has no value. Throws if they can't be worked out.
 */
export function dependentVariables(
  source: ReferenceSource,
  name: string,
  consumer: Consumer,
): Record<string, string | undefined> {
  const plan = source.plans.get(name);
  if (!plan?.dependentEnv) return {};
  const variables: unknown = plan.dependentEnv(createViewpoint(source, name, consumer, []));
  checkTexts("dependentEnv", variables);

  for (const variable of Object.keys(variables)) {
    if (!VARIABLE_NAME.test(variable)) {
      throw new ServiceReferenceError(`"${variable}" in dependentEnv can't be a variable's name`);
    }

    // One could replace another service's address. Plugins use `outputs` for these.
    if (variable.toUpperCase().startsWith("LO1_")) {
      throw new ServiceReferenceError(
        `dependentEnv can't set ${variable}, since names that start with LO1_ are lo1's own`,
      );
    }
  }
  return variables;
}

/** A service as `consumer` reaches it, for a plugin to work out its outputs from. */
function createViewpoint(
  source: ReferenceSource,
  name: string,
  consumer: Consumer,
  path: string[],
): Viewpoint {
  const { config, planned } = source;
  const proxyUrl = findProxyUrl(source, name);
  return {
    address: (key = "main") => {
      const address =
        key === "main"
          ? serviceAddress(name, config.services[name], planned)
          : findContainerPort(planned, name, key);
      if (!address) throw new ServiceReferenceError(`"${name}" has no port called "${key}"`);
      return reachAddress(address, consumer);
    },
    resolve: (text) => fillReferences(source, text, consumer, { path }),
    ...(proxyUrl && { proxyUrl }),
  };
}

function findContainerPort(
  planned: PlannedServices,
  name: string,
  key: string,
): ServiceAddress | undefined {
  const plan = findPlannedService(planned, name);
  if (plan?.kind !== "containers" || !Object.hasOwn(plan.ports, key)) return undefined;
  return { ...plan.ports[key], mode: "container" };
}

/** Whether a service's plugin gives it a `url` for `consumer`, which replaces lo1's. */
export function setsOwnUrl(source: ReferenceSource, name: string, consumer: Consumer): boolean {
  try {
    if (source.plans.has(name)) return Object.hasOwn(pluginOutputs(source, name, consumer), "url");
  } catch {
    // Whoever uses the outputs reports this. The state file still has whether there was one.
  }
  return findPlannedService(source.planned, name)?.setsUrl === true;
}
