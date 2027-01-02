import { mapValues } from "../records";
import type {
  ContainerDef,
  ContainerPort,
  ContainerRun,
  Mount,
  ServiceConfig,
  ServicePlan,
} from "@lo1/sdk";
import { publishPorts } from "./publish";

/** Each planned service's plan, by service name. */
export type ServicePlans = Map<string, ServicePlan>;

type ComposeMount =
  | {
      type: "bind" | "volume";
      source: string;
      target: string;
      read_only?: boolean;
      bind?: { create_host_path: boolean };
    }
  | { type: "tmpfs"; target: string };

export type PlannedComposeService = Omit<ContainerDef, "mounts"> & {
  ports?: string[];
  volumes?: ComposeMount[];
};

/** The Compose name of a planned container: the service's own name for `main`. */
export function containerName(service: string, key: string): string {
  return key === "main" ? service : `${service}-${key}`;
}

/** The Compose name of a planned volume. The dot keeps it apart from other services' volumes. */
function volumeName(service: string, volume: string): string {
  return `${service}.${volume}`;
}

/** What a plan sets for the process or the main container, which the service's `env` beats. */
export function plannedEnvOf({ run }: ServicePlan): Record<string, string> {
  return (run.kind === "process" ? run.env : run.containers.main.environment) ?? {};
}

type TextChanges = {
  /** For each part of a command or an entrypoint. */
  text: (text: string) => string;
  environment: (environment: Record<string, string>) => Record<string, string>;
};

/**
 * Changes the texts in planned containers that can have references in them, except the main
 * container's environment. `buildServiceEnv` fills that in, as the service's `env` can beat it.
 */
export function mapContainerTexts(run: ContainerRun, change: TextChanges): ContainerRun {
  const containers = Object.entries(run.containers).map(([key, container]) => {
    const { command, entrypoint, environment, ...others } = container;
    const changed = {
      ...others,
      ...(command && { command: command.map((text) => change.text(text)) }),
      ...(entrypoint && { entrypoint: entrypoint.map((text) => change.text(text)) }),
      ...(environment && {
        environment: key === "main" ? environment : change.environment(environment),
      }),
    };
    return [key, changed];
  });
  return { ...run, containers: Object.fromEntries(containers) } as ContainerRun;
}

/** The texts in a plan's commands and entrypoints, which can have references in them. */
export function commandTexts({ run }: ServicePlan): string[] {
  if (run.kind === "process") return [run.command];
  return Object.values(run.containers).flatMap(({ command = [], entrypoint = [] }) => [
    ...command,
    ...entrypoint,
  ]);
}

/** The environment of each planned container besides the main one, by its key in the plan. */
export function extraEnvironments({ run }: ServicePlan): Record<string, Record<string, string>> {
  if (run.kind === "process") return {};
  const { main: _main, ...others } = run.containers;
  return mapValues(others, ({ environment = {} }) => environment);
}

/** What a plan sets for the service's process, if it is one. */
export function processEnvOf(plan?: Pick<ServicePlan, "run">): Record<string, string> | undefined {
  return plan?.run.kind === "process" ? plan.run.env : undefined;
}

/** Turns the containers a plugin planned for a service into Compose services and volumes. */
export function toComposeServices(
  service: string,
  { containers, ports = {} }: ContainerRun,
  { exposeToNetwork }: Pick<ServiceConfig, "exposeToNetwork"> = {},
): { services: Record<string, PlannedComposeService>; volumes: string[] } {
  const services: Record<string, PlannedComposeService> = {};
  const volumes = new Set<string>();

  for (const [key, def] of Object.entries(containers)) {
    const { mounts = [], depends_on: dependencies, ...fields } = escapeDollars(def);
    for (const mount of mounts) {
      if (isVolumeMount(mount)) volumes.add(volumeName(service, mount.volume));
    }
    const published = Object.values(ports)
      .filter(({ container = "main" }) => container === key)
      .map(withHostPort);

    services[containerName(service, key)] = {
      ...fields,
      ...(dependencies && { depends_on: renameKeys(dependencies, service) }),
      ...(published.length > 0 && { ports: publishPorts(published, { exposeToNetwork }) }),
      ...(mounts.length > 0 && { volumes: mounts.map((mount) => toComposeMount(service, mount)) }),
    };
  }

  return { services, volumes: [...volumes] };
}

/** A planned port, with the host port it's published on when the plan doesn't say. */
export function withHostPort({ port, hostPort = port }: ContainerPort) {
  return { port, hostPort };
}

// A plugin can also set the fields that its kind of mount doesn't use to `undefined`.
function isVolumeMount(mount: Mount): mount is Extract<Mount, { volume: string }> {
  return "volume" in mount && mount.volume !== undefined;
}

function isInMemoryMount(mount: Mount): mount is Extract<Mount, { inMemory: true }> {
  return "inMemory" in mount && mount.inMemory !== undefined;
}

function toComposeMount(service: string, mount: Mount): ComposeMount {
  if (isInMemoryMount(mount)) return { type: "tmpfs", target: mount.target };

  if (isVolumeMount(mount)) {
    return { type: "volume", source: volumeName(service, mount.volume), target: mount.target };
  }

  return {
    type: "bind",
    source: mount.path,
    target: mount.target,
    ...(mount.readOnly && { read_only: true }),
    // Docker would otherwise create a directory in place of a missing file.
    bind: { create_host_path: false },
  };
}

function renameKeys<T>(dependencies: Record<string, T>, service: string): Record<string, T> {
  return Object.fromEntries(
    Object.entries(dependencies).map(([key, value]) => [containerName(service, key), value]),
  );
}

/** Compose expands `$` in the values of its files, and a plan's are literal. */
export function escapeDollars<T>(value: T): T {
  // As a string, the replacement "$$" would mean a single "$".
  if (typeof value === "string") return value.replaceAll("$", () => "$$") as T;

  if (Array.isArray(value)) return value.map(escapeDollars) as T;

  if (typeof value !== "object" || value === null) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, escapeDollars(item)]),
  ) as T;
}
