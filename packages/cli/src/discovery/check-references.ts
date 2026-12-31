import { commandTexts, containerName, extraEnvironments, plannedEnvOf } from "../compose/plan";
import type { ServiceConfig } from "@lo1/sdk";
import { getMessage } from "../plugin/import";
import { without } from "../records";
import { CONSUMERS, effectiveMode, findPlannedService, type Consumer } from "./ports";
import {
  dependentVariables,
  fillReferences,
  fillRequired,
  fillVariables,
  findSettingTexts,
  pluginOutputs,
  referencedServices,
  ServiceReferenceError,
} from "./references";
import { buildServiceEnv, discoveryKey, type EndpointRegistry } from "./registry";

/**
 * Works out the outputs of the named services, then what they refer to, so that mistakes are
 * found before anything starts or stops. Throws one error with every problem in the outputs, or
 * if there are none, every other problem.
 */
export function checkReferences(
  registry: EndpointRegistry,
  names = Object.keys(registry.config.services),
): void {
  // Stops here if outputs are wrong, since references to them would fail for the same reason.
  report(findOutputProblems(registry, names));
  const clashes = findNameClashes(registry, names)
    .filter(({ hasPluginOutput }) => hasPluginOutput)
    .map(
      ({ variable, outputs: [first, second] }) =>
        `${variable} would stand for both ${first} and ${second}. Rename one of them`,
    );
  report([...clashes, ...findReferenceProblems(registry, names)]);
}

function report(problems: string[]): void {
  if (problems.length === 0) return;
  const list = [...new Set(problems)].map((problem) => `  - ${problem}`).join("\n");
  throw new ServiceReferenceError(`Couldn't work out what services refer to:\n${list}`);
}

/** Runs `work`, and gives what it threw as a list of one problem. */
function problemsOf(subject: string, work: () => void): string[] {
  try {
    work();
    return [];
  } catch (err) {
    return [`${subject}: ${getMessage(err)}`];
  }
}

function findOutputProblems(registry: EndpointRegistry, names: string[]): string[] {
  return names
    .filter((name) => registry.plans.has(name))
    .flatMap((name) =>
      CONSUMERS.flatMap((consumer) => [
        ...problemsOf(`the outputs of ${name}`, () => pluginOutputs(registry, name, consumer)),
        ...problemsOf(`the variables that ${name} sets for its dependents`, () =>
          dependentVariables(registry, name, consumer),
        ),
      ]),
    );
}

type NameClash = {
  variable: string;
  /** The two outputs. Without an error, services get the second. */
  outputs: [string, string];
  /** Whether a plugin gives one of them, rather than lo1 giving both. */
  hasPluginOutput: boolean;
};

/**
 * Outputs with the same variable, for either consumer, as a plugin can give each different ones.
 * Only looks among the named services and their dependencies.
 */
function findNameClashes(registry: EndpointRegistry, names: string[]): NameClash[] {
  return CONSUMERS.flatMap((consumer) => findClashesFor(consumer, registry, names));
}

function findClashesFor(
  consumer: Consumer,
  registry: EndpointRegistry,
  names: string[],
): NameClash[] {
  const used = new Set(
    names.flatMap((name) => [name, ...registry.config.services[name].dependsOn]),
  );
  const owners = new Map<string, { service: string; output: string; isPlugins: boolean }>();
  const clashes: NameClash[] = [];
  for (const [service] of findActiveServices(registry)) {
    for (const [output, isPlugins] of findOutputNames(registry, service, consumer)) {
      const variable = discoveryKey(service, output);
      const other = owners.get(variable);
      if (other && (used.has(service) || used.has(other.service))) {
        clashes.push({
          variable,
          outputs: [`"${other.output}" of "${other.service}"`, `"${output}" of "${service}"`],
          hasPluginOutput: isPlugins || other.isPlugins,
        });
      }
      owners.set(variable, { service, output, isPlugins });
    }
  }
  return clashes;
}

/** The outputs of a service that become variables, and whether its plugin gives each. */
function findOutputNames(
  registry: EndpointRegistry,
  name: string,
  consumer: Consumer,
): Map<string, boolean> {
  const endpoint = registry.endpoints.get(name);
  const standard = endpoint ? ["url", "port", ...(endpoint.proxyUrl ? ["proxyUrl"] : [])] : [];
  const outputs = new Map(standard.map((output) => [output, false]));
  // Outputs that fail are reported if a checked service needs them.
  problemsOf(name, () => {
    for (const output of Object.keys(pluginOutputs(registry, name, consumer))) {
      outputs.set(output, true);
    }
  });
  return outputs;
}

/**
 * Warnings about services whose names give one of lo1's own variables two values, such as `api`
 * and `api-proxy`. They aren't refused, since the services may not use the variable.
 */
export function findClashWarnings(registry: EndpointRegistry): string[] {
  const warnings = findNameClashes(registry, Object.keys(registry.config.services))
    .filter(({ hasPluginOutput }) => !hasPluginOutput)
    .map(
      ({ variable, outputs: [first, second] }) =>
        `${variable} stands for both ${first} and ${second}. Services get the second`,
    );
  return [...new Set(warnings)];
}

type OwnedVariableHandler = (owner: string, variable: string, reason: string) => void;

/**
 * Fills in every variable of a service, and of the other containers in its plan. The owner of
 * each is the service, or the Compose name of the container.
 */
function checkVariables(
  registry: EndpointRegistry,
  [name, service, consumer]: ActiveService,
  handlers: { onProblem: OwnedVariableHandler; onLeftOut?: OwnedVariableHandler },
): void {
  const handlersFor = (owner: string) => ({
    onProblem: (variable: string, reason: string) => handlers.onProblem(owner, variable, reason),
    onLeftOut: (variable: string, reason: string) => handlers.onLeftOut?.(owner, variable, reason),
  });
  const plan = registry.plans.get(name);
  buildServiceEnv(name, service, registry, consumer, {
    plannedEnv: plan && plannedEnvOf(plan),
    ...handlersFor(name),
  });
  for (const [key, environment] of Object.entries(plan ? extraEnvironments(plan) : {})) {
    fillVariables(
      environment,
      (text, options) => fillReferences(registry, text, "container", options),
      handlersFor(containerName(name, key)),
    );
  }
}

/** Messages about the variables that the named services go without, and why. */
export function findLeftOutVariables(
  registry: EndpointRegistry,
  names = Object.keys(registry.config.services),
  describe = (owner: string) => `${owner} starts`,
): string[] {
  const messages: string[] = [];
  for (const active of findActiveServices(registry)) {
    if (!names.includes(active[0])) continue;
    checkVariables(registry, active, {
      // `checkReferences` reports these.
      onProblem: () => {},
      onLeftOut: (owner, variable, reason) =>
        messages.push(`${describe(owner)} without ${variable}, since ${reason}`),
    });
  }
  return messages;
}

function findReferenceProblems(registry: EndpointRegistry, names: string[]): string[] {
  const services = findActiveServices(registry).filter(([name]) => names.includes(name));
  return services.flatMap((active) => {
    const [name, service, consumer] = active;
    const problems: string[] = [];
    const plan = registry.plans.get(name);
    checkVariables(registry, active, {
      onProblem: (owner, variable, reason) => problems.push(`${variable} of ${owner}: ${reason}`),
    });

    for (const text of plan ? commandTexts(plan) : []) {
      problems.push(
        ...problemsOf(`the plan of ${name}`, () => fillRequired(registry, text, consumer)),
      );
    }
    // A plugin fills these in itself, once its service is starting.
    for (const text of plan ? findSettingTexts(service.plugin) : []) {
      problems.push(
        ...problemsOf(`the plugin settings of ${name}`, () =>
          fillReferences(registry, text, "host"),
        ),
      );
    }
    return problems;
  });
}

type ActiveService = readonly [name: string, service: ServiceConfig, consumer: Consumer];

function findActiveServices({ config, planned }: EndpointRegistry): ActiveService[] {
  return Object.entries(config.services)
    .filter(([, { mode }]) => mode !== "skip")
    .map(([name, service]) => {
      const consumer: Consumer =
        effectiveMode(name, service, planned) === "dev" ? "host" : "container";
      return [name, service, consumer] as const;
    });
}

/** Every service that has to be ready before this one starts. */
function findAllDependencies({ config }: EndpointRegistry, name: string): Set<string> {
  const found = new Set(config.services[name].dependsOn);
  // Adding to a set while going through it visits what was added too.
  for (const dependency of found) {
    for (const next of config.services[dependency]?.dependsOn ?? []) found.add(next);
  }
  return found;
}

/**
 * Warnings about references to a plugin's service that `dependsOn` leaves out. Without it, the
 * service may not be ready when its address is first used.
 */
export function findMissingDependencies(registry: EndpointRegistry): string[] {
  const warnings: string[] = [];
  for (const [name, service] of findActiveServices(registry)) {
    const plan = registry.plans.get(name);
    const dependencies = findAllDependencies(registry, name);
    const { env = {} } = service;
    const texts = [
      ...Object.values(env),
      ...(plan ? [...findSettingTexts(service.plugin), ...commandTexts(plan)] : []),
      ...Object.values(plan ? extraEnvironments(plan) : {}).flatMap((environment) =>
        Object.values(environment),
      ),
      ...(plan ? Object.values(without(plannedEnvOf(plan), env)) : []),
    ];
    for (const other of referencedServices(registry.config, texts)) {
      if (other === name || dependencies.has(other)) continue;
      if (!findPlannedService(registry.planned, other)) continue;
      warnings.push(
        `${name} refers to "${other}", but doesn't have it in dependsOn, so it may start ` +
          `before "${other}" is ready`,
      );
    }
  }
  return warnings;
}
