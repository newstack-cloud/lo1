import type { Plugin, ServiceConfig, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { proxyServiceId } from "../compose/generate";
import { containerName, type ServicePlans } from "../compose/plan";
import { createLog } from "../debug";
import { toPlannedServices } from "../discovery/ports";
import { collectPortClaims, servicePortClaims, type PortClaim } from "../doctor/ports";
import { getMessage } from "./import";
import { PluginError } from "./loader";
import { checkPlan } from "./plan-schema";
import { toPluginService } from "./service";

const debug = createLog("plugin:plan");

/** Names of Compose services that lo1 doesn't plan, each with what it belongs to. */
export type ComposeFileServices = Map<string, string>;

/**
 * Asks plugins what to run for their services, and checks that lo1 can run it.
 * A mistake in one service's plan doesn't hide another's.
 */
export async function planServices(
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  workspaceDir: string,
  fileServices: ComposeFileServices = new Map(),
): Promise<ServicePlans> {
  const plans: ServicePlans = new Map();
  const problems: string[] = [];

  for (const [name, service] of Object.entries(config.services)) {
    if (service.mode === "skip") continue;
    if (Object.values(service.env ?? {}).some(hasReference)) {
      problems.push(`${name}: this version of lo1 can't fill in \${{ }} references in env yet`);
    }

    const plugin = plugins.get(service.type);
    if (!plugin) continue;

    debug("planning %s", name);
    const foundProblems = findRunSettings(service);
    try {
      const checked = checkPlan(await plugin.plan(toPluginService(name, config, workspaceDir)));
      if ("plan" in checked) {
        plans.set(name, checked.plan);
        foundProblems.push(...findUnsupported(checked.plan));
      } else {
        foundProblems.push(...checked.problems);
      }
    } catch (err) {
      foundProblems.push(getMessage(err));
    }
    problems.push(
      ...foundProblems.map((problem) => `${name} (type "${service.type}"): ${problem}`),
    );
  }

  problems.push(
    ...findNameProblems(config, plans, fileServices),
    ...findPortProblems(config, plugins, plans),
  );
  if (problems.length > 0) {
    const list = problems.map((problem) => `  - ${problem}`).join("\n");
    throw new PluginError(`Couldn't work out what to run:\n${list}`);
  }

  return plans;
}

/** Settings that say what to run, which is up to the plugin for a service of its type. */
function findRunSettings(service: ServiceConfig): string[] {
  return (["command", "containerImage", "compose"] as const)
    .filter((setting) => service[setting] !== undefined)
    .map((setting) => `can't set ${setting}, because the plugin decides what to run`);
}

export function hasReference(text: string): boolean {
  return /\$\{\{.*?\}\}/s.test(text);
}

/** Parts of the contract that this version would otherwise ignore without saying so. */
function findUnsupported({ run, dependentEnv }: ServicePlan): string[] {
  const texts =
    run.kind === "process"
      ? [run.command, ...Object.values(run.env ?? {})]
      : Object.values(run.containers).flatMap(({ command, entrypoint, environment }) => [
          ...(command ?? []),
          ...(entrypoint ?? []),
          ...Object.values(environment ?? {}),
        ]);

  return [
    ...(texts.some(hasReference)
      ? ["this version of lo1 can't fill in ${{ }} references in a plan yet"]
      : []),
    ...(dependentEnv ? ["this version of lo1 doesn't support dependentEnv yet"] : []),
  ];
}

/**
 * Host ports that a plugin's service shares with the proxy or another service. Otherwise only
 * the second one to start would fail, after the previous run had stopped.
 */
function findPortProblems(
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  plans: ServicePlans,
): string[] {
  const services = Object.entries(config.services);
  const builtin = services.filter(([, { type }]) => !plugins.has(type));
  const planned = services.filter(([name]) => plans.has(name));
  const builtinClaims = collectPortClaims({ ...config, services: Object.fromEntries(builtin) });
  const plannedServices = toPlannedServices(plans, config.services);
  const plannedClaims = planned.flatMap(([name, service]) =>
    servicePortClaims(name, service, plannedServices),
  );

  const problems: string[] = [];
  const owners = new Map<number, PortClaim>(builtinClaims.map((claim) => [claim.port, claim]));
  for (const claim of plannedClaims) {
    const other = owners.get(claim.port);
    if (other) {
      problems.push(
        `Port ${claim.port} is needed by both ${other.owner} and ${claim.owner}. ` +
          `Change ${other.setting} or ${claim.setting}`,
      );
    }
    owners.set(claim.port, claim);
  }
  return problems;
}

/** Compose would merge two services with one name into one, without saying so. */
function findNameProblems(
  config: WorkspaceConfig,
  plans: ServicePlans,
  fileServices: ComposeFileServices,
): string[] {
  const problems: string[] = [];
  const owners = new Map(fileServices);
  if (config.proxy?.enabled !== false) owners.set(proxyServiceId(config.name), "lo1's proxy");

  const claim = (service: string, key: string) => {
    const name = containerName(service, key);
    const owner = owners.get(name);
    if (owner) {
      problems.push(`${service}: its container "${key}" would be called "${name}", as is ${owner}`);
    }
    owners.set(name, `container "${key}" of service "${service}"`);
  };

  const containers = [...plans].flatMap(([service, { run }]) =>
    run.kind === "containers" ? Object.keys(run.containers).map((key) => ({ service, key })) : [],
  );
  for (const { service } of containers.filter(({ key }) => key === "main")) {
    if (!/^[a-zA-Z0-9._-]+$/.test(service)) {
      problems.push(
        `${service}: a service that runs in containers can only have letters, digits, ".", "-" ` +
          `and "_" in its name`,
      );
    }
    claim(service, "main");
  }

  for (const [name, { mode }] of Object.entries(config.services)) {
    if (mode !== "skip" && plans.get(name)?.run.kind !== "containers")
      owners.set(name, `service "${name}"`);
  }

  for (const { service, key } of containers.filter(({ key }) => key !== "main")) {
    claim(service, key);
  }

  return problems;
}
