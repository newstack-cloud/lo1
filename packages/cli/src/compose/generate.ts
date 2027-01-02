import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, win32 } from "node:path";
import { platform } from "node:os";
import { dump as toYaml, load as parseYaml } from "js-yaml";
import type { WorkspaceConfig, ServiceConfig, ServicePlan } from "@lo1/sdk";
import { serviceAddress, toPlannedServices } from "../discovery/ports";
import { fillReferences, fillRequired, fillVariables } from "../discovery/references";
import {
  buildEndpointRegistry,
  buildServiceEnv,
  type EndpointRegistry,
} from "../discovery/registry";
import { ACME_DOCKERFILE, acmeEnvironment, getAcmeConfig, proxyImageTag } from "../tls/acme";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { replaceFile } from "../files";
import {
  escapeDollars,
  mapContainerTexts,
  plannedEnvOf,
  toComposeServices,
  type PlannedComposeService,
  type ServicePlans,
} from "./plan";
import { publishPorts } from "./publish";

const debug = createLog("compose");

/** The Compose file that lo1 writes, in `.lo1/`. */
export const COMPOSE_FILE = "compose.generated.yaml";

export function projectId(workspaceName: string): string {
  return `lo1-${workspaceName}`;
}

export function networkId(workspaceName: string): string {
  return `lo1-${workspaceName}-network`;
}

export function proxyServiceId(workspaceName: string): string {
  return `lo1-${workspaceName}-proxy`;
}

export class ComposeError extends Lo1Error {
  constructor(message: string) {
    super(message, "ComposeError");
    this.name = "ComposeError";
  }
}

export type ComposeResult = {
  yaml: string;
  fileArgs: string[];
  projectName: string;
  infraServices: string[];
  appServices: string[];
};

type ComposeDocService = {
  image: string;
  ports?: string[];
  environment?: Record<string, string>;
  volumes?: string[];
  container_name?: string;
  networks?: string[];
  restart?: string;
  extra_hosts?: string[];
  build?: { context: string; dockerfile: string };
};

type ComposeDocument = {
  name: string;
  services: Record<string, ComposeDocService | (PlannedComposeService & { networks: string[] })>;
  networks: Record<string, { driver: string }>;
  volumes: Record<string, Record<string, never>>;
};

export function generateCompose(
  config: WorkspaceConfig,
  plans: ServicePlans = new Map(),
): ComposeResult {
  const projectName = projectId(config.name);
  debug("generateCompose: project=%s", projectName);

  const doc: ComposeDocument = {
    name: projectName,
    services: {},
    networks: { [networkId(config.name)]: { driver: "bridge" } },
    volumes: {},
  };

  const infraServices: string[] = [];

  const registry = buildEndpointRegistry(config, toPlannedServices(plans, config.services), plans);
  const envFor = containerEnvBuilder(registry);
  const appServices = [
    ...addContainerServices(doc, config, plans, envFor),
    ...addPlannedServices(doc, registry, plans, envFor),
  ];

  if (config.proxy?.enabled !== false) {
    addProxyService(doc, config);
    infraServices.push(proxyServiceId(config.name));
  }

  for (const [name, service] of Object.entries(config.services)) {
    if (usesComposeFile(service)) appServices.push(name);
  }

  const fileArgs = buildFileArgs(config);
  const yaml = serializeCompose(doc);

  debug("generateCompose: infra=%d app=%d services", infraServices.length, appServices.length);
  return { yaml, fileArgs, projectName, infraServices, appServices };
}

function serializeCompose(doc: ComposeDocument): string {
  // Unquoted, Compose reads some strings as numbers, such as 1_000.
  return toYaml(doc, { noRefs: true, lineWidth: -1, forceQuotes: true });
}

type ReplaceContainersOptions = {
  workspaceDir: string;
  /** Every service in the workspace, for the containers' environment. */
  registry: EndpointRegistry;
};

/**
 * The running workspace's Compose file with one planned service's containers replaced, for a
 * restart. Other services stay as they are, so that nothing else picks up a change.
 */
export async function replacePlannedContainers(
  name: string,
  plan: ServicePlan,
  { workspaceDir, registry }: ReplaceContainersOptions,
): Promise<string> {
  const yaml = await readFile(join(workspaceDir, ".lo1", COMPOSE_FILE), "utf-8");
  const doc = parseYaml(yaml) as ComposeDocument;
  const envFor = containerEnvBuilder(registry);
  addPlannedServices(doc, registry, new Map([[name, plan]]), envFor);
  return serializeCompose(doc);
}

/** A per-service compose file only applies when the service runs in container mode. */
export function usesComposeFile(service: ServiceConfig): boolean {
  return Boolean(service.compose) && service.mode === "container";
}

type ContainerEnvBuilder = (
  name: string,
  service: ServiceConfig,
  plannedEnv?: Record<string, string>,
) => Record<string, string>;

/**
 * Builds the environment lo1 gives a service it runs in a container: discovery
 * variables for every other service, what a plan sets, then the service's own env.
 * Compose expands `$` in these values. Only the text of the service's own env may use
 * that, so `$` is escaped in the rest.
 */
export function containerEnvBuilder(registry: EndpointRegistry): ContainerEnvBuilder {
  return (name, service, plannedEnv) =>
    buildServiceEnv(name, service, registry, "container", {
      plannedEnv,
      escape: escapeDollars,
    });
}

const GATEWAY_HOST = "host.docker.internal";

/** Docker Engine on Linux has no host.docker.internal unless it is mapped. */
function hostGatewayEntries(): string[] | undefined {
  return platform() === "linux" ? [`${GATEWAY_HOST}:host-gateway`] : undefined;
}

type ExtraHosts = string[] | Record<string, string | string[]>;

function mapsGatewayHost(extraHosts: ExtraHosts): boolean {
  if (!Array.isArray(extraHosts)) return GATEWAY_HOST in extraHosts;
  // List entries are "host:ip" or "host=ip".
  return extraHosts.some((entry) => entry.split(/[:=]/)[0].trim() === GATEWAY_HOST);
}

/**
 * Adds lo1's host-gateway mapping to a compose service's extra_hosts on Linux,
 * keeping the entries already there. A mapping of host.docker.internal the
 * compose file declares itself is left alone.
 */
export function withHostGateway(
  extraHosts: ExtraHosts | undefined,
  os: NodeJS.Platform = platform(),
): ExtraHosts | undefined {
  if (os !== "linux") return extraHosts;
  if (extraHosts === undefined) return [`${GATEWAY_HOST}:host-gateway`];
  if (mapsGatewayHost(extraHosts)) return extraHosts;
  if (Array.isArray(extraHosts)) return [...extraHosts, `${GATEWAY_HOST}:host-gateway`];
  return { ...extraHosts, [GATEWAY_HOST]: "host-gateway" };
}

function addContainerServices(
  doc: ComposeDocument,
  config: WorkspaceConfig,
  plans: ServicePlans,
  envFor: ContainerEnvBuilder,
): string[] {
  const netId = networkId(config.name);
  const names: string[] = [];

  for (const [name, service] of Object.entries(config.services)) {
    if (service.mode !== "container") continue;
    if (service.compose || plans.has(name)) continue;

    if (!service.containerImage) {
      throw new ComposeError(
        `Service "${name}" is in container mode but has no containerImage or compose file`,
      );
    }

    const svc: ComposeDocService = {
      image: service.containerImage,
      networks: [netId],
      environment: envFor(name, service),
    };

    const address = serviceAddress(name, service, {});
    if (address) svc.ports = publishPorts([address], service);

    const extraHosts = hostGatewayEntries();
    if (extraHosts) svc.extra_hosts = extraHosts;

    doc.services[name] = svc;
    names.push(name);
  }

  return names;
}

/**
 * Adds the containers that plugins planned. The main one gets the environment lo1
 * gives any container, in which the service's own `env` replaces what the plan sets.
 */
function addPlannedServices(
  doc: ComposeDocument,
  registry: EndpointRegistry,
  plans: ServicePlans,
  envFor: ContainerEnvBuilder,
): string[] {
  const { config } = registry;
  const names: string[] = [];
  const extraHosts = hostGatewayEntries();

  for (const [name, plan] of plans) {
    if (plan.run.kind !== "containers") continue;

    const run = mapContainerTexts(plan.run, {
      text: (text) => fillRequired(registry, text, "container"),
      environment: (environment) =>
        fillVariables(environment, (text, options) =>
          fillReferences(registry, text, "container", options),
        ),
    });
    const { services, volumes } = toComposeServices(name, run, config.services[name]);
    services[name].environment = envFor(name, config.services[name], plannedEnvOf(plan));

    for (const [containerName, container] of Object.entries(services)) {
      doc.services[containerName] = {
        ...container,
        networks: [networkId(config.name)],
        ...(extraHosts && { extra_hosts: extraHosts }),
      };
      names.push(containerName);
    }

    for (const volume of volumes) doc.volumes[volume] = {};
  }

  return names;
}

function addProxyService(doc: ComposeDocument, config: WorkspaceConfig): void {
  const { port: proxyPort = 80, tls, exposeToNetwork } = config.proxy ?? {};
  const ports = [{ port: 80, hostPort: proxyPort }];
  if (tls?.enabled) ports.push({ port: 443, hostPort: tls.port ?? 443 });

  const proxyContainerName = `${projectId(config.name)}-proxy`;
  const proxySvc: ComposeDocService = {
    container_name: proxyContainerName,
    image: "caddy:2-alpine",
    ports: publishPorts(ports, { exposeToNetwork }),
    volumes: [".lo1/Caddyfile:/etc/caddy/Caddyfile:ro", "caddy_data:/data"],
    restart: "unless-stopped",
    networks: [networkId(config.name)],
  };

  applyAcmeImage(proxySvc, config);

  const extraHosts = hostGatewayEntries();
  if (extraHosts) proxySvc.extra_hosts = extraHosts;

  doc.services[proxyServiceId(config.name)] = proxySvc;
  doc.volumes["caddy_data"] = {};
}

/**
 * Under `mode: acme` the proxy runs a Caddy build that includes the DNS
 * provider module, and receives the provider credentials by env passthrough.
 */
function applyAcmeImage(proxySvc: ComposeDocService, config: WorkspaceConfig): void {
  const acme = getAcmeConfig(config);
  if (!acme) return;

  proxySvc.image = proxyImageTag(acme);
  if (!acme.image) {
    proxySvc.build = { context: ".lo1", dockerfile: ACME_DOCKERFILE };
  }

  const environment = acmeEnvironment(acme);
  if (Object.keys(environment).length > 0) {
    proxySvc.environment = { ...proxySvc.environment, ...environment };
  }
}

/** Returns the extraCompose file path from either the string or object form. */
export function extraComposeFile(config: WorkspaceConfig): string | undefined {
  if (!config.extraCompose) return undefined;
  return typeof config.extraCompose === "string" ? config.extraCompose : config.extraCompose.file;
}

/** Returns the initTaskServices declared in the extraCompose object form, or []. */
export function extraComposeInitTasks(config: WorkspaceConfig): string[] {
  if (!config.extraCompose || typeof config.extraCompose === "string") return [];
  return config.extraCompose.initTaskServices ?? [];
}

function buildFileArgs(config: WorkspaceConfig): string[] {
  const fileArgs: string[] = [join(".lo1", COMPOSE_FILE)];

  // Per-service compose files are preprocessed into .lo1/ with resolved paths
  for (const [name, service] of Object.entries(config.services)) {
    if (usesComposeFile(service)) {
      fileArgs.push(join(".lo1", `${name}.compose.yaml`));
    }
  }

  const ecFile = extraComposeFile(config);
  if (ecFile) {
    fileArgs.push(ecFile);
  }

  return fileArgs;
}

/**
 * Determines if the first part of a volume mount is a path (not a named volume).
 * Named volumes are bare names like "data_volume".
 */
function isHostPath(host: string): boolean {
  return host.startsWith(".") || host.includes("/");
}

// Matches `$NAME`, and the start of `${NAME}` and `${NAME:-default}`.
const LEADING_VARIABLE = /^\$(?:(\w+)|\{(\w+)(:?)([-?+]?))/;

/** Finds the `}` that closes a variable, skipping the variables inside its default. */
function findClosingBrace(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") depth--;
    if (depth === 0) return i;
  }
  return -1;
}

/** Fills in the variables or defaults that a path starts with, such as `${SRC_DIR:-./src}`. */
function expandLeadingVariables(path: string): string {
  const match = LEADING_VARIABLE.exec(path);
  if (!match) return path;

  const [opening, plainName, bracedName, colon, operator] = match;
  const end = plainName ? opening.length : findClosingBrace(path, opening.length);
  if (end === -1) return path;

  const alternative = path.slice(opening.length, end);
  const rest = path.slice(plainName ? end : end + 1);
  const value = process.env[plainName ?? bracedName];
  // With the colon, an empty value counts as missing too.
  const isMissing = value === undefined || (colon === ":" && value === "");
  // `+` is the reverse of `-`: its text is used when the variable has a value.
  const usesAlternative = operator === "+" ? !isMissing : isMissing;
  if (usesAlternative) return expandLeadingVariables(alternative + rest);
  // Compose doesn't expand variables inside a value.
  return value ? value + rest : expandLeadingVariables(rest);
}

/**
 * Resolves a path in a service's Compose file against the service's directory. Variables are
 * only looked up to tell whether the path is absolute: they stay in it for Compose to expand.
 */
function resolveHostPath(path: string, serviceDir: string): string {
  const expanded = expandLeadingVariables(path);
  // Compose expands `~`.
  if (expanded === "" || expanded.startsWith("~")) return path;
  // The Windows rules also cover `/src`, and lo1 can be given `C:\src` when it runs in WSL.
  if (win32.isAbsolute(expanded)) return path;
  // `resolve` would take the `..` in `${DIR:-../src}` for a folder of its own.
  return path.includes("$") ? `${serviceDir}/${path}` : resolve(serviceDir, path);
}

type LongFormMount = { type?: string; source?: string; [option: string]: unknown };

function resolveLongFormMount(mount: LongFormMount, serviceDir: string): LongFormMount {
  if (mount.type !== "bind" || !mount.source) return mount;
  return { ...mount, source: resolveHostPath(mount.source, serviceDir) };
}

function resolveShortFormMount(mount: string, serviceDir: string): string {
  const [host, target] = expandLeadingVariables(mount).split(":");
  const isAnonymousVolume = target === undefined;
  if (isAnonymousVolume || !isHostPath(host)) return mount;

  // A variable's default can have a colon in it, so these are resolved without splitting them.
  if (mount.includes("$")) return resolveHostPath(mount, serviceDir);
  return resolveHostPath(host, serviceDir) + mount.slice(host.length);
}

const REMOTE_BUILD_CONTEXT = /^([a-z][a-z\d+.-]*:\/\/|git@|github\.com\/)/i;

function resolveBuildContext(context: string, serviceDir: string): string {
  if (REMOTE_BUILD_CONTEXT.test(expandLeadingVariables(context))) return context;
  return resolveHostPath(context, serviceDir);
}

type EnvFile = string | { path: string; [option: string]: unknown };

function resolveEnvFile(file: EnvFile, serviceDir: string): EnvFile {
  if (typeof file === "string") return resolveHostPath(file, serviceDir);
  return { ...file, path: resolveHostPath(file.path, serviceDir) };
}

type ParsedComposeService = {
  build?: string | { context?: string };
  extends?: unknown;
  volumes?: (string | LongFormMount)[];
  env_file?: string | EnvFile[];
  environment?: string[] | Record<string, string | number | boolean | null>;
  extra_hosts?: ExtraHosts;
  network_mode?: string;
  depends_on?: string[] | Record<string, unknown>;
  networks?: string[] | Record<string, unknown>;
};

type ParsedComposeDoc = {
  services?: Record<string, ParsedComposeService>;
};

/**
 * Resolves the build context, volumes and env files of a compose service against
 * the service's source directory. This allows per-service compose files
 * to use natural relative paths (e.g., `.:/app`, `env_file: .env`) while being
 * merged with compose files from other directories.
 */
function resolveComposePaths(svc: ParsedComposeService, serviceDir: string): void {
  if (typeof svc.build === "string") {
    svc.build = resolveBuildContext(svc.build, serviceDir);
  } else if (svc.build?.context) {
    svc.build.context = resolveBuildContext(svc.build.context, serviceDir);
  } else if (svc.build && svc.build.context === undefined && !svc.extends) {
    // Compose would use the project directory. With `extends`, the context may be inherited.
    svc.build.context = serviceDir;
  }

  if (Array.isArray(svc.volumes)) {
    svc.volumes = svc.volumes.map((mount) =>
      typeof mount === "string"
        ? resolveShortFormMount(mount, serviceDir)
        : resolveLongFormMount(mount, serviceDir),
    );
  }

  if (Array.isArray(svc.env_file)) {
    svc.env_file = svc.env_file.map((file) => resolveEnvFile(file, serviceDir));
  } else if (svc.env_file) {
    svc.env_file = resolveHostPath(svc.env_file, serviceDir);
  }
}

/**
 * Adds lo1's environment to the compose service that shares the lo1 service's
 * name. Values the compose file sets itself take precedence.
 */
function injectLo1Environment(svc: ParsedComposeService, lo1Env: Record<string, string>): void {
  const own = svc.environment ?? {};
  if (Array.isArray(own)) {
    const ownKeys = new Set(own.map((entry) => entry.split("=")[0]));
    const added = Object.entries(lo1Env)
      .filter(([key]) => !ownKeys.has(key))
      .map(([key, value]) => `${key}=${value}`);
    svc.environment = [...added, ...own];
  } else {
    svc.environment = { ...lo1Env, ...own };
  }

  const extraHosts = withHostGateway(svc.extra_hosts);
  if (extraHosts) svc.extra_hosts = extraHosts;
}

/**
 * Puts a compose-file service on the workspace network, where the names in
 * lo1's discovery variables resolve and the proxy can reach it. Networks the
 * file lists are kept; with none listed the service also stays on `default`,
 * so siblings in its own file still reach it. `network_mode` is left alone,
 * since Compose doesn't allow it alongside `networks`.
 */
export function joinWorkspaceNetwork(svc: ParsedComposeService, netId: string): void {
  if (svc.network_mode !== undefined) return;
  const networks = svc.networks;
  if (networks === undefined) {
    svc.networks = ["default", netId];
  } else if (Array.isArray(networks)) {
    if (!networks.includes(netId)) svc.networks = [...networks, netId];
  } else if (!(netId in networks)) {
    svc.networks = { ...networks, [netId]: null };
  }
}

/**
 * Reads per-service compose files, resolves their build contexts, volumes and
 * env files against each service's directory, and writes the copies to .lo1/,
 * since Docker Compose would resolve them against the project directory.
 */
export async function preprocessServiceComposeFiles(
  config: WorkspaceConfig,
  workspaceDir = ".",
  registry = buildEndpointRegistry(config),
): Promise<void> {
  const lo1Dir = join(workspaceDir, ".lo1");
  await mkdir(lo1Dir, { recursive: true });
  const envFor = containerEnvBuilder(registry);

  for (const [name, service] of Object.entries(config.services)) {
    if (!service.compose || !usesComposeFile(service)) continue;

    const composeFilePath = resolve(workspaceDir, service.path, service.compose);
    const raw = await readFile(composeFilePath, "utf-8");
    const doc = parseYaml(raw) as ParsedComposeDoc;
    const serviceDir = resolve(workspaceDir, service.path);

    for (const svc of Object.values(doc.services ?? {})) {
      resolveComposePaths(svc, serviceDir);
    }

    const lo1Service = doc.services?.[name];
    if (lo1Service) {
      injectLo1Environment(lo1Service, envFor(name, service));
      joinWorkspaceNetwork(lo1Service, networkId(config.name));
    }

    const resolvedYaml = toYaml(doc, { noRefs: true, lineWidth: -1 });
    await writeFile(join(lo1Dir, `${name}.compose.yaml`), resolvedYaml, "utf-8");
  }
}

function dependencyNames(svc: ParsedComposeService | undefined): string[] {
  if (!svc?.depends_on) return [];
  return Array.isArray(svc.depends_on) ? svc.depends_on : Object.keys(svc.depends_on);
}

/**
 * The services in a lo1 service's compose file that it depends on, directly
 * or through each other, and that lo1 doesn't run itself. lo1 starts these
 * alongside the service; `managed` services are left to lo1.
 */
export function composeHelperServices(
  doc: ParsedComposeDoc,
  serviceName: string,
  managed: Set<string>,
): string[] {
  const services = doc.services ?? {};
  const helpers: string[] = [];
  const pending = dependencyNames(services[serviceName]);
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (name === serviceName || managed.has(name) || helpers.includes(name)) continue;
    if (!(name in services)) continue;
    helpers.push(name);
    pending.push(...dependencyNames(services[name]));
  }
  return helpers;
}

/** Reads the helper services of a lo1 service from its preprocessed compose file. */
export async function readComposeHelpers(
  config: WorkspaceConfig,
  workspaceDir: string,
  serviceName: string,
): Promise<string[]> {
  const service = config.services[serviceName];
  if (!service?.compose) return [];

  const raw = await readFile(join(workspaceDir, ".lo1", `${serviceName}.compose.yaml`), "utf-8");
  const doc = parseYaml(raw) as ParsedComposeDoc;
  return composeHelperServices(doc, serviceName, new Set(Object.keys(config.services)));
}

/**
 * Reads an extraCompose YAML file and returns the service names defined in it.
 * These are infrastructure-level services (databases, caches, init containers)
 * that need to be started before any lo1 service.
 */
export async function discoverExtraComposeServices(
  extraComposePath: string,
  workspaceDir = ".",
): Promise<string[]> {
  const filePath = resolve(workspaceDir, extraComposePath);
  const raw = await readFile(filePath, "utf-8");
  const doc = parseYaml(raw) as ParsedComposeDoc;
  return Object.keys(doc.services ?? {});
}

/** The project that lo1 last ran here. Undefined if its Compose file is missing or can't be read. */
export async function readLastProject(workspaceDir: string): Promise<string | undefined> {
  try {
    const yaml = await readFile(join(workspaceDir, ".lo1", COMPOSE_FILE), "utf-8");
    return (parseYaml(yaml) as ComposeDocument).name;
  } catch {
    return undefined;
  }
}

export async function writeComposeFile(yaml: string, workspaceDir = "."): Promise<string> {
  const filePath = join(workspaceDir, ".lo1", COMPOSE_FILE);
  await replaceFile(filePath, yaml);
  debug("writeComposeFile: %s", filePath);
  return filePath;
}
