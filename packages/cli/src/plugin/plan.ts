import type { Plugin, WorkspaceConfig } from "@lo1/sdk";
import { proxyServiceId } from "../compose/generate";
import { containerName, type ServicePlans } from "../compose/plan";
import { createLog } from "../debug";
import { runsOwnContainer } from "../orchestrator/service";
import { getMessage } from "./import";
import { PluginError } from "./loader";
import { checkPlan } from "./plan-schema";
import { toPluginService } from "./service";

const debug = createLog("plugin:plan");

/** Names of Compose services that lo1 doesn't plan, each with what it belongs to. */
export type ComposeFileServices = Map<string, string>;

/**
 * Asks plugins what to run for their services, and checks that lo1 can run it.
 * A mistake in one service's plan doesn't hide another's. A service that runs its own
 * image or Compose file in container mode isn't planned.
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
    const plugin = plugins.get(service.type);
    if (!plugin || service.mode === "skip" || runsOwnContainer(service)) continue;

    debug("planning %s", name);
    let foundProblems: string[] = [];
    try {
      const checked = checkPlan(await plugin.plan(toPluginService(name, config, workspaceDir)));
      if ("plan" in checked) plans.set(name, checked.plan);
      else foundProblems = checked.problems;
    } catch (err) {
      foundProblems = [getMessage(err)];
    }
    problems.push(
      ...foundProblems.map((problem) => `${name} (type "${service.type}"): ${problem}`),
    );
  }

  problems.push(...findNameProblems(config, plans, fileServices));
  if (problems.length > 0) {
    const list = problems.map((problem) => `  - ${problem}`).join("\n");
    throw new PluginError(`Couldn't plan the services that plugins provide:\n${list}`);
  }

  return plans;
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
