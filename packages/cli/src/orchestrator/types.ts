import type { ExecResult, Plugin, PluginContext, StepResult, WorkspaceConfig } from "@lo1/sdk";
import type { PlannedServices } from "../discovery/ports";
import type { EndpointRegistry } from "../discovery/registry";
import type { DagResult } from "../dag/index";
import type { ComposeResult } from "../compose/generate";
import type { ServicePlans } from "../compose/plan";
import type { CaddyfileResult } from "../proxy/caddyfile";
import type { OutputLine } from "../runner/process";
import type { HookOutput, HookResult } from "../hooks/executor";
import type {
  ComposeExecOptions,
  ComposeWaitOptions,
  ComposeServiceStatus,
  ComposeLogLine,
  ComposeLogsHandle,
} from "../runner/compose";
import type { ContainerExecOptions } from "../runner/exec";
import type { ComposeContext, ServiceHandle, StartServiceOptions } from "./service";
import type { PortClaim } from "../doctor/ports";
import type { TrustResult } from "../tls/setup";

export type ServiceStatus = "starting" | "started" | "completed" | "stopping" | "stopped";

export type OrchestratorEvent =
  | { kind: "phase"; phase: string }
  | { kind: "service"; service: string; status: ServiceStatus }
  | { kind: "hook"; hook: string; output: HookOutput }
  | { kind: "output"; line: OutputLine }
  | { kind: "probe"; service: string; status: "polling" | "ready" | "failed"; attempt?: number }
  | StepEvent
  | { kind: "error"; message: string };

/** What came of a named piece of work that a plugin did for a service. */
export type StepEvent = {
  kind: "step";
  service: string;
  title: string;
  durationMs: number;
} & ({ result: StepResult } | { result: "failed"; error: string });

export type OrchestratorDeps = {
  loadConfig: (configPath?: string) => Promise<WorkspaceConfig>;
  loadPlugins: (
    declarations: Record<string, string>,
    context: PluginContext,
  ) => Promise<Map<string, Plugin>>;
  buildDag: (config: WorkspaceConfig) => DagResult;
  buildEndpointRegistry: (
    config: WorkspaceConfig,
    planned: PlannedServices,
    plans: ServicePlans,
  ) => EndpointRegistry;
  generateCompose: (config: WorkspaceConfig, plans: ServicePlans) => ComposeResult;
  writeComposeFile: (yaml: string, workspaceDir?: string) => Promise<string>;
  generateCaddyfile: (config: WorkspaceConfig, planned: PlannedServices) => CaddyfileResult;
  writeProxyDockerfile: (config: WorkspaceConfig, workspaceDir?: string) => Promise<string | null>;
  writeCaddyfile: (content: string, workspaceDir?: string) => Promise<string>;
  generateHostsBlock: (domains: string[]) => string;
  applyHosts: (block: string) => Promise<void>;
  removeHosts: () => Promise<void>;
  /** Throws if Compose can't read the file. Starts nothing. */
  checkComposeYaml: (
    yaml: string,
    options: { projectName: string; workspaceDir: string },
  ) => Promise<void>;
  composeUp: (options: ComposeExecOptions) => Promise<void>;
  composeWait: (options: ComposeWaitOptions) => Promise<void>;
  composeLogs: (
    options: ComposeExecOptions,
    onLog: (line: ComposeLogLine) => void,
  ) => ComposeLogsHandle;
  discoverExtraComposeServices: (path: string, workspaceDir?: string) => Promise<string[]>;
  composeDown: (options: ComposeExecOptions & { clean?: boolean }) => Promise<void>;
  composePs: (options: ComposeExecOptions) => Promise<ComposeServiceStatus[]>;
  startService: (options: StartServiceOptions) => Promise<ServiceHandle>;
  /** Runs a command in one of a plugin's containers. */
  execInContainer: (options: ContainerExecOptions) => Promise<ExecResult>;
  executeHook: (
    hookName: string,
    command: string,
    options: {
      cwd: string;
      env: Record<string, string>;
      omit?: string[];
      signal?: AbortSignal;
      onOutput?: (output: HookOutput) => void;
    },
  ) => Promise<HookResult>;
  trustCaddyCa: (containerName: string, workspaceDir: string) => Promise<TrustResult | void>;
  readState: (workspaceDir?: string) => Promise<WorkspaceState | null>;
  writeState: (state: WorkspaceState, workspaceDir?: string) => Promise<void>;
  removeState: (workspaceDir?: string) => Promise<void>;
  /** Runs a change to the state file on its own, from reading it to writing it. */
  withStateLock: <T>(workspaceDir: string, change: () => Promise<T>) => Promise<T>;
  /** Returns the ports the workspace needs that something else is already using. */
  findPortConflicts: (config: WorkspaceConfig, planned: PlannedServices) => Promise<PortClaim[]>;
  /** Clears the logs of the previous run. */
  initLogDir: (workspaceDir: string) => Promise<void>;
};

/** The services that `lo1 up` is about to start, and where plugins planned theirs. */
export type LoadedServices = { config: WorkspaceConfig; plannedServices: PlannedServices };

export type StartOptions = {
  configPath?: string;
  workspaceDir?: string;
  serviceFilter?: string[];
  modeOverride?: "dev" | "container";
  /** Start host processes so they keep running after lo1 exits. */
  detached?: boolean;
  /** Says which `lo1 up` the workspace's state belongs to. */
  runId?: string;
  signal?: AbortSignal;
  onEvent?: (event: OrchestratorEvent) => void;
  /**
   * Called once the new config is loaded and checked, to get what starting it needs, such
   * as sudo. If it throws, any previous run is left as it was.
   */
  beforeChanges?: (loaded: LoadedServices) => Promise<void>;
  /**
   * Called once the new config is loaded, just before any previous run is stopped. A start
   * that fails before this leaves that run as it was.
   */
  onLoaded?: () => void;
  /** Called once the state is first saved, with what clearing up needs if the run then fails. */
  onStateSaved?: (state: WorkspaceState) => void;
  /**
   * Called with each service that has become ready. If the start then fails, these are left
   * running for the caller to stop, so that their preStop hooks run.
   */
  onServiceReady?: (handle: ServiceHandle) => void;
};

export type PhaseTiming = { name: string; ms: number };

/**
 * How long `lo1 up` took. Phases are "infrastructure" (when there is any),
 * "setup" (the postInfrastructure hook, when there is one) and "services" (every
 * layer, init tasks included).
 */
export type StartTimings = { totalMs: number; phases: PhaseTiming[] };

export type StartResult = {
  handles: ServiceHandle[];
  composeOptions: ComposeExecOptions;
  config: WorkspaceConfig;
  /** Handle for the long-running `docker compose logs -f` process.
   *  Caller should kill it during shutdown. */
  logsHandle: { kill: () => void };
  /** What a later restart of a service needs to start it the same way. */
  plugins: Map<string, Plugin>;
  registry: EndpointRegistry;
  plannedServices: PlannedServices;
  pluginEnvVars: Record<string, string>;
  compose: ComposeContext;
  timings: StartTimings;
};

export type StopOptions = {
  workspaceDir?: string;
  /** In-memory handles from a running workspace. When provided, stop uses these
   *  directly instead of hydrating from the on-disk state file. */
  handles?: ServiceHandle[];
  /** Remove volumes and orphan containers (docker compose down -v --remove-orphans). */
  clean?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: OrchestratorEvent) => void;
};

export type ServiceState = {
  /** `container` is only found in state written by lo1 0.5 and earlier. */
  runner: "process" | "container" | "compose";
  pid?: number;
  containerId?: string;
};

export type WorkspaceState = {
  /** The `lo1 up` that this belongs to. Missing when lo1 0.5 or earlier started it. */
  runId?: string;
  workspaceName: string;
  projectName: string;
  fileArgs: string[];
  workspaceDir: string;
  services: Record<string, ServiceState>;
  /** Plugin env vars the services were started with, so a restart can reuse them. */
  pluginEnvVars?: Record<string, string>;
  /** The `lo1 up --mode` override, so a restart runs the service the same way. */
  modeOverride?: "dev" | "container";
  /** The services that `lo1 up --services` left out, so that a restart does too. */
  leftOut?: string[];
  /** False while `lo1 up` is still starting; true once every service is ready. */
  ready?: boolean;
  /** The infrastructure services lo1 started (the proxy and extraCompose). */
  infraServices?: string[];
  /** Infrastructure init tasks, which are done once they exit 0. */
  infraInitTasks?: string[];
  /** Where the services that plugins planned run and listen. */
  plannedServices?: PlannedServices;
};
