import type { ServiceConfig, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { containerName, withHostPort, type ServicePlans } from "../compose/plan";

/** A port that a container publishes. `container` is its name in Compose. */
export type PublishedPort = {
  container: string;
  port: number;
  hostPort: number;
};

/**
 * What later commands need to know about a plugin's plan without calling the plugin. It's
 * saved in the state file, so it can't hold outputs, which may have passwords in them.
 */
export type PlannedService = PlannedRun & {
  /** What the plugin says the service's URL starts with. */
  scheme?: string;
  /** Whether the plugin sets its own `url`, so that lo1's isn't used even without a plan. */
  setsUrl?: boolean;
};

type PlannedRun =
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
 * Where a port of a service listens. `mode` is `dev` for a host process, whatever `lo1.yaml` says.
 * `container` is the one to reach when the service runs in containers.
 */
export type PortAddress = PublishedPort & { mode: "dev" | "container" };

/** Where a service's main port is, and what its URL starts with. */
export type ServiceAddress = PortAddress & { scheme: string };

/** Those that Caddy can pass on. A WebSocket starts as an HTTP request. */
const PROXIED_SCHEMES = new Set(["http", "https", "ws", "wss"]);

/** Whether the proxy could serve a service, if it's on. It can't serve a database or a cache. */
export function canProxy({ scheme }: ServiceAddress): boolean {
  return PROXIED_SCHEMES.has(scheme.toLowerCase());
}

/**
 * Where whatever connects to a service runs. A plugin's own code is on the host. A service's
 * hooks get the same addresses as the service itself.
 */
export type Consumer = "host" | "container";

export const CONSUMERS: Consumer[] = ["host", "container"];

/** Hostname a container uses to reach a process running on the host. */
export const HOST_GATEWAY = "host.docker.internal";

/** How something on the host, or in another container, connects to a service. */
export function reachAddress(
  { container, port, hostPort, mode }: PortAddress,
  consumer: Consumer,
): { host: string; port: number } {
  if (consumer === "host") return { host: "localhost", port: hostPort };
  return mode === "dev" ? { host: HOST_GATEWAY, port: hostPort } : { host: container, port };
}

export function toPlannedServices(
  plans: ServicePlans,
  services: WorkspaceConfig["services"],
): PlannedServices {
  return Object.fromEntries(
    [...plans].map(([name, { run, scheme }]) => [
      name,
      { ...toPlannedRun(name, run, services[name]), ...(scheme && { scheme }) },
    ]),
  );
}

function toPlannedRun(name: string, run: ServicePlan["run"], { port }: ServiceConfig): PlannedRun {
  if (run.kind === "process") return { kind: "process", ...(port !== undefined && { port }) };

  const ports = Object.entries(run.ports ?? {}).map(([key, planned]) => {
    const container = containerName(name, planned.container ?? "main");
    return [key, { container, ...withHostPort(planned) }];
  });
  const containers = Object.keys(run.containers)
    .map((key) => containerName(name, key))
    .sort();
  return { kind: "containers", containers, ports: Object.fromEntries(ports) };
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
  const scheme = service.scheme ?? plan?.scheme ?? "http";
  if (plan?.kind === "containers") {
    return Object.hasOwn(plan.ports, "main") ? { ...plan.ports.main, mode, scheme } : undefined;
  }

  // A running process keeps the port it was planned with, whatever `lo1.yaml` has since.
  const port = plan ? plan.port : service.port;
  if (!port) return undefined;
  // A process listens on `port` directly; only a container's port is remapped.
  const hostPort = mode === "container" ? (service.hostPort ?? port) : port;
  return { container: name, port, hostPort, mode, scheme };
}
