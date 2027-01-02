import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { load as parseYaml } from "js-yaml";
import type { Plugin, PluginFactory, ServicePlan } from "@lo1/sdk";
import { buildServiceEnv } from "../../src/discovery/registry";
import { readComposeHelpers, writeComposeFile } from "../../src/compose/generate";
import { restartService, type RestartContext } from "../../src/orchestrator/restart";
import {
  startService,
  type ServiceHandle,
  type StartServiceDeps,
} from "../../src/orchestrator/service";
import { startWorkspace } from "../../src/orchestrator/start";
import type {
  OrchestratorDeps,
  OrchestratorEvent,
  StartOptions,
  StartResult,
} from "../../src/orchestrator/types";
import { watchPluginServices } from "../../src/orchestrator/watch";

export type ComposeService = {
  image?: string;
  command?: string[];
  build?: unknown;
  entrypoint?: string[];
  environment: Record<string, string>;
  ports?: string[];
  volumes?: (string | { source: string; target: string; read_only?: boolean })[];
  networks?: unknown;
  healthcheck?: unknown;
  working_dir?: string;
  depends_on?: unknown;
};

type ComposeFile = {
  services: Record<string, ComposeService>;
  volumes?: Record<string, unknown>;
};

type UpOptions = Pick<StartOptions, "signal" | "serviceFilter"> & {
  /** Check that ports are really free, instead of assuming they are. */
  checkPorts?: boolean;
  /**
   * Record `run <service>` instead of running services, for tests of what lo1
   * works out beforehand.
   */
  withoutRunning?: boolean;
};

export type WorkspaceOptions = {
  services: Record<string, Record<string, unknown>>;
  /** Replaces parts of the fixture plugin, which provides the service type `box`. */
  plugin?: Partial<Plugin>;
  /** Replaces the fixture plugin altogether. */
  factory?: PluginFactory;
  /** More plugins, as `lo1.yaml` declares them. */
  plugins?: Record<string, string>;
  /** Off by default. */
  proxy?: Record<string, unknown>;
  /** Stands in for running a command in a container. By default, that's an error. */
  execInContainer?: OrchestratorDeps["execInContainer"];
  /** Stands in for having Compose check its file. By default, it accepts anything. */
  checkComposeYaml?: OrchestratorDeps["checkComposeYaml"];
  /** Files to write, keyed by a path relative to the workspace. */
  files?: Record<string, string>;
};

/**
 * A workspace in a temporary directory. lo1's own config loading, plugin loading,
 * Compose generation and ordering run for real. Only what reaches outside is
 * faked: Docker, host processes, hooks, readiness checks, the hosts file and the
 * trust store. When lo1 gains another way to reach outside, fake it here too.
 */
export type TestWorkspace = {
  dir: string;
  /**
   * What happened, in order, each as `<what> <service>`: `up` (or `recreate`) and
   * `healthy` (or `finished`, for an init task) for a container, `start` and `stop` for a
   * host process, a hook's name, and what the fixture plugin adds. Stopping a container
   * isn't recorded.
   */
  journal: string[];
  events: OrchestratorEvent[];
  /** What each host process was last started with. */
  processes: Record<string, { command: string; env: Record<string, string> }>;
  /** What each hook was last run with, by `<service>:<hook>`. */
  hookEnv: Record<string, Record<string, string>>;
  /** Set a service's to have its process, or an init task's main container, exit with that code. */
  exitCodes: Record<string, number>;
  /** Add a container's name to have Compose fail to start it. */
  failingContainers: Set<string>;
  /** Host processes that nothing has stopped, by service name. */
  runningProcesses: string[];
  up(options?: UpOptions): Promise<StartResult>;
  /**
   * Restarts as `lo1 up` does while it's running. `lo1 restart` in another terminal
   * has only `lo1.yaml` and the state file to go by: `tests/cli/restart.test.ts` covers it.
   */
  restart(name: string, started: StartResult): Promise<ServiceHandle>;
  watch(started: StartResult): { stop: () => Promise<void> };
  composeFile(): Promise<ComposeFile>;
  read(path: string): Promise<string>;
  remove(): Promise<void>;
};

export async function createWorkspace(options: WorkspaceOptions): Promise<TestWorkspace> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-plugin-system-")));
  const journal: string[] = [];
  const events: OrchestratorEvent[] = [];
  const processes: TestWorkspace["processes"] = {};
  const hookEnv: TestWorkspace["hookEnv"] = {};
  const exitCodes: TestWorkspace["exitCodes"] = {};
  const runningProcesses: string[] = [];
  const failingContainers = new Set<string>();

  const remove = async () => {
    factories.delete(dir);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    factories.set(dir, options.factory ?? (() => fixturePlugin(journal, options.plugin)));
    await writeWorkspace(dir, options);
  } catch (err) {
    await remove();
    throw err;
  }

  const fakes = fakeServiceDeps(journal, processes, hookEnv, runningProcesses, exitCodes);
  const serviceDeps: StartServiceDeps = {
    ...fakes,
    composeUp: async (composeOptions) => {
      const failing = composeOptions.services?.find((name) => failingContainers.has(name));
      if (failing) throw new Error(`Compose couldn't start ${failing}`);
      await fakes.composeUp(composeOptions);
    },
  };
  const emit = (event: OrchestratorEvent) => void events.push(event);
  const restartContext = (started: StartResult): RestartContext => ({
    ...started,
    workspaceDir: dir,
    detached: false,
    emit,
    deps: {
      startService: (serviceOptions) => startService(serviceOptions, serviceDeps),
      executeHook: serviceDeps.executeHook,
      checkComposeYaml: options.checkComposeYaml ?? (async () => {}),
      writeComposeFile,
      execInContainer: options.execInContainer ?? refuseExec,
    },
  });

  return {
    dir,
    journal,
    events,
    processes,
    hookEnv,
    exitCodes,
    failingContainers,
    runningProcesses,
    up: (upOptions = {}) =>
      startWorkspace(
        {
          configPath: join(dir, "lo1.yaml"),
          workspaceDir: dir,
          signal: upOptions.signal,
          serviceFilter: upOptions.serviceFilter,
          onEvent: emit,
        },
        {
          ...fakeOrchestratorDeps(journal, serviceDeps, upOptions),
          ...(options.checkComposeYaml && { checkComposeYaml: options.checkComposeYaml }),
          ...(options.execInContainer && { execInContainer: options.execInContainer }),
        },
      ),
    restart: (name, started) =>
      restartService(
        name,
        started.handles.find((handle) => handle.serviceName === name),
        restartContext(started),
      ),
    watch: (started) => watchPluginServices(started.handles, restartContext(started)),
    composeFile: async () =>
      parseYaml(
        await readFile(join(dir, ".lo1", "compose.generated.yaml"), "utf-8"),
      ) as ComposeFile,
    read: (path) => readFile(join(dir, path), "utf-8"),
    remove,
  };
}

/** Each workspace's plugin, for the module that lo1 loads it from. */
const factories = new Map<string, PluginFactory>();
Object.assign(globalThis, { lo1TestPlugins: factories });

async function writeWorkspace(dir: string, options: WorkspaceOptions): Promise<void> {
  const config = {
    version: "1",
    name: "shop",
    proxy: options.proxy ?? { enabled: false },
    plugins: { box: "./plugins/box.mjs", ...options.plugins },
    services: options.services,
  };
  const files = {
    // JSON is valid YAML.
    "lo1.yaml": JSON.stringify(config),
    "plugins/box.mjs": `export default globalThis.lo1TestPlugins.get(${JSON.stringify(dir)});`,
    ...options.files,
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

/** What runs for real. Anything else in `OrchestratorDeps` must be faked, or it's a type error. */
type RealDeps =
  | "loadConfig"
  | "loadPlugins"
  | "buildDag"
  | "buildEndpointRegistry"
  | "generateCompose"
  | "writeComposeFile"
  | "generateCaddyfile"
  | "writeCaddyfile"
  | "writeProxyDockerfile"
  | "generateHostsBlock"
  | "readState"
  | "writeState"
  | "removeState"
  | "withStateLock"
  | "findPortConflicts"
  | "initLogDir";

const refuseExec: OrchestratorDeps["execInContainer"] = async () => {
  throw new Error("The test workspace has no execInContainer. Give createWorkspace one");
};

function fakeOrchestratorDeps(
  journal: string[],
  serviceDeps: StartServiceDeps,
  { checkPorts, withoutRunning }: UpOptions,
): Omit<OrchestratorDeps, RealDeps> & Partial<OrchestratorDeps> {
  return {
    ...(!checkPorts && { findPortConflicts: async () => [] }),
    checkComposeYaml: async () => {},
    composeUp: serviceDeps.composeUp,
    composeWait: serviceDeps.composeWait,
    composeLogs: serviceDeps.composeLogs,
    composeDown: async () => {},
    composePs: async () => [],
    discoverExtraComposeServices: async () => [],
    executeHook: serviceDeps.executeHook,
    applyHosts: async () => {},
    removeHosts: async () => {},
    trustCaddyCa: async () => {},
    execInContainer: refuseExec,
    startService: withoutRunning
      ? async ({ serviceName }) => {
          journal.push(`run ${serviceName}`);
          return { serviceName, type: "compose", running: true, stop: async () => {} };
        }
      : (serviceOptions) => startService(serviceOptions, serviceDeps),
  };
}

function fakeServiceDeps(
  journal: string[],
  processes: TestWorkspace["processes"],
  hookEnv: TestWorkspace["hookEnv"],
  runningProcesses: string[],
  exitCodes: TestWorkspace["exitCodes"],
): StartServiceDeps {
  const record = (what: string, services: string[] = []) =>
    services.forEach((service) => journal.push(`${what} ${service}`));

  const fakes: StartServiceDeps = {
    composeUp: async ({ services, forceRecreate }) =>
      record(forceRecreate ? "recreate" : "up", services),
    composeWait: async ({ services, waitForExit = [] }) =>
      services.forEach((service) => {
        if (waitForExit.includes(service) && exitCodes[service]) {
          throw new Error(`Service "${service}" exited with code ${exitCodes[service]}`);
        }
        record(waitForExit.includes(service) ? "finished" : "healthy", [service]);
      }),
    composeLogs: () => ({ kill: () => {}, catchUp: async () => {}, ended: Promise.resolve() }),
    composeStop: async ({ services }) => record("compose-stop", services),
    startProcess: ({ serviceName, command, env }) => {
      record("start", [serviceName]);
      processes[serviceName] = { command, env };
      runningProcesses.push(serviceName);
      let isRunning = true;
      const exited =
        serviceName in exitCodes
          ? Promise.resolve(exitCodes[serviceName])
          : new Promise<number | null>(() => {});
      return {
        serviceName,
        // lo1 signals the pid it saved in state.json, so a made-up one could hit a real process.
        pid: undefined,
        get running() {
          return isRunning;
        },
        exitPromise: exited,
        commandExited: exited,
        stop: async () => {
          if (!isRunning) return 0;
          isRunning = false;
          runningProcesses.splice(runningProcesses.indexOf(serviceName), 1);
          record("stop", [serviceName]);
          return 0;
        },
        detach: () => {},
      };
    },
    executeHook: async (hookName, _command, { env }) => {
      hookEnv[hookName] = env;
      // Named "<service>:<hook>", or "workspace:<hook>" for the workspace's own.
      const [service, hook] = hookName.split(":");
      journal.push(`${hook} ${service}`);
      return { exitCode: 0, hookName };
    },
    waitForReady: async () => {},
    buildServiceEnv,
    findComposeHelpers: readComposeHelpers,
  };
  return new Proxy(fakes, {
    get(target, name) {
      if (name in target) return Reflect.get(target, name);
      throw new Error(`The test workspace has no fake for ${String(name)}. Add one to it`);
    },
  });
}

/**
 * Runs one container on port 5432, and records `plan`, `beforeStart` and `prepare`
 * in the journal. An override replaces the recording too.
 */
function fixturePlugin(journal: string[], overrides: Partial<Plugin> = {}): Plugin {
  return {
    api: 1,
    plan: (service) => {
      journal.push(`plan ${service.name}`);
      return fixturePlan(service);
    },
    beforeStart: async ({ name }) => void journal.push(`beforeStart ${name}`),
    prepare: async ({ name }) => void journal.push(`prepare ${name}`),
    ...overrides,
  };
}

export function fixturePlan({ hostPort }: { hostPort?: number } = {}): ServicePlan {
  return {
    run: {
      kind: "containers",
      containers: { main: { image: "fixture:1" } },
      ports: { main: { port: 5432, hostPort } },
    },
    outputs: (from) => {
      const { host, port } = from.address();
      return { url: `fixture://${host}:${port}` };
    },
  };
}

/** Matches text with all of `parts` in it, in any order, so specs don't fix a message's wording. */
export function mentions(...parts: string[]): RegExp {
  const escaped = parts.map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  return new RegExp(`^${escaped.map((part) => String.raw`(?=[\s\S]*${part})`).join("")}`);
}

/** Whether one event has all of `parts` in it. */
export function hasEvent(events: OrchestratorEvent[], ...parts: string[]): boolean {
  return events.some((event) => mentions(...parts).test(JSON.stringify(event)));
}
