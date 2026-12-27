import type { ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { containerName, withHostPort, type ServicePlans } from "../compose/plan";

/** A port that a container publishes. `container` is its name in Compose. */
export type PublishedPort = {
  container: string;
  port: number;
  hostPort: number;
};

/**
 * What a plugin's plan says about where its service runs and listens. It's saved in the
 * state file, so that later commands don't have to call the plugin again.
 */
export type PlannedService =
  | {
      kind: "process";
      /** The `port` in `lo1.yaml`, which the process listens on. */
      port?: number;
    }
  | {
      kind: "containers";
      /** Every container's name in Compose, in order, whether or not it publishes a port. */
      containers: string[];
      ports: Record<string, PublishedPort>;
    };

/** The services that plugins planned, by name. */
export type PlannedServices = Record<string, PlannedService>;

/**
 * Where a service listens. `mode` is `dev` for a host process, whatever `lo1.yaml` says.
 * `container` is the one to reach when the service runs in containers.
 */
export type ServiceAddress = PublishedPort & { mode: "dev" | "container" };

export function toPlannedServices(
  plans: ServicePlans,
  services: WorkspaceConfig["services"],
): PlannedServices {
  return Object.fromEntries(
    [...plans].map(([name, { run }]) => {
      if (run.kind === "process") {
        const { port } = services[name];
        return [name, { kind: "process", ...(port !== undefined && { port }) }];
      }

      const ports = Object.entries(run.ports ?? {}).map(([key, planned]) => {
        const container = containerName(name, planned.container ?? "main");
        return [key, { container, ...withHostPort(planned) }];
      });
      const containers = Object.keys(run.containers)
        .map((key) => containerName(name, key))
        .sort();
      return [name, { kind: "containers", containers, ports: Object.fromEntries(ports) }];
    }),
  );
}

/** What a plugin planned for a service, if one did. */
export function findPlannedService(
  planned: PlannedServices,
  name: string,
): PlannedService | undefined {
  return Object.hasOwn(planned, name) ? planned[name] : undefined;
}

/** How a service runs: as its plan says, or for a service without one, as `lo1.yaml` does. */
export function effectiveMode(
  name: string,
  service: ServiceConfig,
  planned: PlannedServices,
): ServiceConfig["mode"] {
  const plan = findPlannedService(planned, name);
  if (!plan || service.mode === "skip") return service.mode;
  return plan.kind === "process" ? "dev" : "container";
}

/**
 * Where other services, the proxy and the user reach a service. Containers that a plugin
 * planned are reached on the plan's `main` port, not on the `port` in `lo1.yaml`. Undefined
 * for a skipped service, and for one with no such port.
 */
export function serviceAddress(
  name: string,
  service: ServiceConfig,
  planned: PlannedServices,
): ServiceAddress | undefined {
  const mode = effectiveMode(name, service, planned);
  if (mode === "skip") return undefined;

  const plan = findPlannedService(planned, name);
  if (plan?.kind === "containers") {
    return Object.hasOwn(plan.ports, "main") ? { ...plan.ports.main, mode } : undefined;
  }

  // A running process keeps the port it was planned with, whatever `lo1.yaml` has since.
  const port = plan ? plan.port : service.port;
  if (!port) return undefined;
  // A process listens on `port` directly; only a container's port is remapped.
  const hostPort = mode === "container" ? (service.hostPort ?? port) : port;
  return { container: name, port, hostPort, mode };
}
