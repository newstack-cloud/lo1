import type { ServiceConfig } from "@lo1/sdk";
import { getMessage } from "../plugin/import";
import type { Consumer } from "./ports";
import { dependentVariables, type ReferenceSource, type VariableHandlers } from "./references";

type DependentEnvHandlers = VariableHandlers & Required<Pick<VariableHandlers, "onProblem">>;

/** A variable that the plugin of the service `from` sets for its dependents. */
type Setting = {
  variable: string;
  value: string | undefined;
  from: string;
};

/**
 * The variables that plugins set for a service, from each service in its `dependsOn`. Leaves out
 * those in `overrides`, which the service or its own plan sets, so nobody has to agree on them.
 */
export function collectDependentEnv(
  { dependsOn }: ServiceConfig,
  source: ReferenceSource,
  consumer: Consumer,
  overrides: Record<string, unknown>,
  handlers: DependentEnvHandlers,
): Record<string, string> {
  const settings = dependsOn
    .flatMap((name) => findSettings(source, name, consumer, handlers))
    .filter(({ variable }) => !Object.hasOwn(overrides, variable));

  const env: Record<string, string> = {};
  for (const variable of new Set(settings.map((setting) => setting.variable))) {
    const candidates = settings.filter((setting) => setting.variable === variable);
    const value = chooseValue(variable, candidates, handlers);
    if (value !== undefined) env[variable] = value;
  }
  return env;
}

function findSettings(
  source: ReferenceSource,
  name: string,
  consumer: Consumer,
  { onProblem }: DependentEnvHandlers,
): Setting[] {
  try {
    const variables = Object.entries(dependentVariables(source, name, consumer));
    return variables.map(([variable, value]) => ({ variable, value, from: name }));
  } catch (err) {
    onProblem(`the variables that "${name}" sets for its dependents`, getMessage(err));
    return [];
  }
}

/** The value that every dependency with one agrees on. Reports why if there isn't one. */
function chooseValue(
  variable: string,
  candidates: Setting[],
  { onProblem, onLeftOut }: DependentEnvHandlers,
): string | undefined {
  const chosen = candidates.find(({ value }) => value !== undefined);
  if (!chosen) {
    onLeftOut?.(variable, `"${candidates[0].from}" gives it no value`);
    return undefined;
  }

  const other = candidates.find(({ value }) => value !== undefined && value !== chosen.value);
  if (!other) return chosen.value;
  // Without the values, since they can hold passwords.
  onProblem(
    variable,
    `"${chosen.from}" and "${other.from}" set it to different values. ` +
      "Set it in the service's own env to choose one",
  );
  return undefined;
}
