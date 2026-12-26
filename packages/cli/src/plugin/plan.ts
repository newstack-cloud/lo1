import type { Plugin, ServiceConfig, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { proxyServiceId } from "../compose/generate";
import { containerName, withHostPort, type ServicePlans } from "../compose/plan";
import { createLog } from "../debug";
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

  problems.push(...findNameProblems(config, plans, fileServices), ...findPortProblems(plans));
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

/** Docker would fail to start the second service, after the previous run had stopped. */
function findPortProblems(plans: ServicePlans): string[] {
  const problems: string[] = [];
  const owners = new Map<number, string>();
  for (const [service, { run }] of plans) {
    if (run.kind !== "containers") continue;
    for (const [key, planned] of Object.entries(run.ports ?? {})) {
      const { hostPort } = withHostPort(planned);
      const owner = owners.get(hostPort);
      if (owner) {
        problems.push(
          `${service}: its port "${key}" would be published on ${hostPort} on this machine, ` +
            `as is ${owner}. Give one of them another hostPort`,
        );
      }
      owners.set(hostPort, `port "${key}" of service "${service}"`);
    }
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
