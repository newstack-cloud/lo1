import type { StandardSchemaV1 } from "./standard-schema";

export interface Logger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

export type PluginContext = {
  workspaceDir: string;
  workspaceName: string;
  logger: Logger;
};

/**
 * The default export of a plugin module. The plugin it returns serves every
 * service of its type.
 */
export type PluginFactory<Config = unknown> = (
  context: PluginContext,
) => Plugin<Config> | Promise<Plugin<Config>>;

/**
 * Provides a service type. The key a plugin is declared under in `lo1.yaml` is
 * the `type` its services use.
 *
 * lo1 first calls `plan` for every service that isn't skipped. Then, in dependency
 * order, it calls each one's `beforeStart`, starts it, waits for it to be healthy
 * and calls `prepare`. Services that depend on it start after that.
 *
 * Its services can't set `command`, `containerImage` or `compose` in `lo1.yaml`, since `plan`
 * decides what to run.
 *
 * lo1 refuses a plugin that has any other member, so that an older lo1 never
 * silently ignores one added later. Keep a plugin's own state in its factory.
 */
export interface Plugin<Config = unknown> {
  /** The plugin API version. lo1 refuses to load a plugin without one it supports. */
  api: 1;

  /**
   * Validates a service's `plugin` settings, and can fill in defaults. Without
   * it, a service's `config` is what the user gave, or `{}`.
   */
  config?: StandardSchemaV1<unknown, Config>;

  /**
   * Describes what to run and what other services can refer to. Must have no
   * side effects: nothing has started yet, and nothing may.
   */
  plan(service: PluginService<Config>): ServicePlan | Promise<ServicePlan>;

  /**
   * Does work on the host that the service needs before it starts, such as writing
   * a file that the plan mounts or builds from. It runs on every `lo1 up` and every
   * restart, after the user's `preStart` hook and before the service's images are
   * built. On `lo1 up`, the services it depends on are ready; a restart doesn't
   * check them.
   *
   * On a restart, the old instance is still running, and lo1 leaves it running if
   * this throws. Don't change a file in a way that would break it.
   *
   * `plan` runs first, so it can name a file that doesn't exist yet. Work out the
   * path the same way in both, such as from `service.path`.
   */
  beforeStart?(context: BeforeStartContext<Config>): Promise<void>;

  /**
   * Makes a healthy service usable: creates databases or buckets, runs
   * migrations, loads seed data. It runs on every `lo1 up` and `lo1 restart`,
   * often against data from last time, so running it again must be safe. On
   * `lo1 up`, the services it depends on are ready, including their own `prepare`;
   * a restart doesn't check them.
   *
   * For a service with `initTask: true` in `lo1.yaml`, it runs once the main container or the
   * process has exited with code 0, and any other containers are healthy. `exec` can't run a
   * command in the main container then.
   */
  prepare?(context: PrepareContext<Config>): Promise<void>;

  /** Commands a user can run with `lo1 run <service> <action>`, keyed by name. */
  actions?: Record<string, PluginAction<Config>>;

  /**
   * Yields a signal when the service should restart or be prepared again. Called
   * once for each service while `lo1 up` runs in the foreground. Release watchers
   * when `signal` aborts: a generator's `finally` doesn't run while it's waiting.
   * Don't watch files that `beforeStart` writes, or each restart causes another.
   */
  watch?(context: WatchContext<Config>): AsyncIterable<WatchSignal>;
}

/** A service of the plugin's type, as declared in `lo1.yaml`. */
export type PluginService<Config = unknown> = {
  name: string;
  /** The service's directory, absolute. */
  path: string;
  /** As set in `lo1.yaml`. */
  port?: number;
  /** As set in `lo1.yaml`. Pass it to the plan's `ports` so users can choose the host port. */
  hostPort?: number;
  /**
   * The service's `plugin` settings, as `Plugin.config` returned them. A `${{ <service>.<output> }}` reference is
   * still text here, because the address it stands for depends on where it's used.
   * lo1 fills in references in a container's `command`, `entrypoint` and
   * `environment`, a process's `command` and `env`, a `TaskSpec`'s `command` and
   * `env`, and the `env` given to `exec`. Elsewhere, use `resolve` in `Viewpoint`,
   * `BeforeStartContext` or `PrepareContext`. `plan` and `watch` can't read a reference's value.
   * A variable that refers to a skipped service is left out. In a command or an entrypoint,
   * that's an error.
   * `$${{ }}` stands for a literal `${{ }}` wherever references are filled in.
   */
  config: Config;
  /** `seed/<service name>` in the workspace, absolute. Unset when it doesn't exist. */
  seedDir?: string;
  workspace: { name: string; dir: string };
};

export type ServicePlan = {
  run: ContainerRun | ProcessRun;
  /**
   * What the service's URL starts with, such as `postgres`. `http` by default, and replaced by
   * the service's `scheme` in `lo1.yaml`. The proxy leaves out a service whose scheme isn't
   * `http`, `https`, `ws` or `wss`.
   */
  scheme?: string | undefined;
  /**
   * Values that `${{ <service>.<output> }}` in `lo1.yaml` can refer to. A name can have
   * letters, digits, `.`, `-` and `_`. Services that list this one in `dependsOn` also get
   * each as a variable, such as `LO1_SERVICE_DB_ADMIN_URL` for `adminUrl` of `db`.
   *
   * Every service with a port already has `url`, `host` and `port`, and `proxyUrl` if the
   * proxy serves it. A value here replaces lo1's. lo1 calls this several times, including
   * before anything has started, and doesn't look for references in what it returns; use
   * `from.resolve`. Services whose outputs depend on each other are an error.
   *
   * Give `undefined` for an output that has no value, such as one that needs a skipped
   * service. A variable that refers to it is left out.
   */
  outputs?(from: Viewpoint): Record<string, string | undefined>;
  /**
   * Variables for the services that list this one in `dependsOn`. A value that a service's
   * own `env` or plan sets wins. Otherwise, two dependencies that set one variable to
   * different values are an error. As for `outputs`, use `from.resolve` for references. One
   * that is `undefined` is left out. Names can't start with `LO1_`; use `outputs` for those.
   */
  dependentEnv?(from: Viewpoint): Record<string, string | undefined>;
};

/**
 * The service as seen by whatever is connecting to it. A process on the host and
 * a container reach the same service at different addresses, so lo1 asks for
 * outputs separately for each.
 */
export type Viewpoint = {
  /**
   * Where to reach the service. `port` is a key of the plan's `ports`, `main` by
   * default. A process has only `main`, the service's own port.
   */
  address(port?: string): { host: string; port: number };
  /**
   * Fills in the `${{ <service>.<output> }}` references in a setting, with
   * addresses that work from here. Other text is unchanged.
   *
   * Gives `undefined` if a service it refers to is skipped, or has no value for that output.
   * Check for that before putting the result in a longer text. Throws for a mistake, such as
   * a service that isn't in `lo1.yaml`.
   */
  resolve(text: string): string | undefined;
  /** The service's URL through the proxy, when it has one. */
  proxyUrl?: string;
};

/** Containers that lo1 runs in the workspace's Compose project. */
export type ContainerRun = {
  kind: "containers";
  /**
   * Keyed by a name you choose. In Compose, `main` gets the service's name and any
   * other is `<service>-<key>`. A key can have letters, digits, `-` and `_`. The
   * service's own `env` goes to `main`, and replaces what its `environment` sets.
   *
   * It's an error if one exits, except `main` for an init task, and any that another waits
   * for with `service_completed_successfully`.
   */
  containers: { main: ContainerDef } & Record<string, ContainerDef>;
  /**
   * Ports to publish, keyed by a name you choose. Service discovery and the proxy
   * use the one keyed `main`.
   */
  ports?: Record<string, ContainerPort>;
};

export type ContainerPort = {
  /** The key of the container that listens on the port. Defaults to `main`. */
  container?: string;
  /** The port inside the container. */
  port: number;
  /** The port on the host. Defaults to `port`. */
  hostPort?: number | undefined;
};

/** A command that lo1 runs on the host, in the service's directory. */
export type ProcessRun = {
  kind: "process";
  /**
   * Run through a shell. A reference is filled in as it is, unquoted, so one whose
   * value may hold `&` or a password belongs in `env`.
   */
  command: string;
  env?: Record<string, string>;
};

/**
 * Fields other than `mounts` have the names and formats of a Compose service's.
 * Set `image`, `build` or both; with both, the built image is tagged `image`.
 * Unlike in a Compose file, `$` is never expanded, so don't escape it. lo1 fills in
 * `${{ <service>.<output> }}` references in `command`, `entrypoint` and
 * `environment` only.
 */
export type ContainerDef = ContainerSource & {
  command?: string[];
  entrypoint?: string[];
  environment?: Record<string, string>;
  working_dir?: string;
  user?: string;
  /**
   * Without one, the container counts as healthy once it's running, so set one if
   * `prepare` connects to it.
   */
  healthcheck?: {
    test: string[];
    interval?: string;
    timeout?: string;
    retries?: number;
    start_period?: string;
  };
  /** Keys of other containers in this plan. */
  depends_on?: Record<
    string,
    {
      condition: "service_started" | "service_healthy" | "service_completed_successfully";
    }
  >;
  mounts?: Mount[];
};

type ContainerSource =
  { image: string; build?: ContainerBuild } | { image?: string; build: ContainerBuild };

export type ContainerBuild = {
  /** Absolute. */
  context: string;
  dockerfile?: string;
  args?: Record<string, string>;
  target?: string;
};

export type Mount =
  | {
      /**
       * The name of a volume of this service's own, with letters, digits, `-` and `_`.
       * It lasts until `lo1 down --clean`.
       */
      volume: string;
      target: string;
    }
  | {
      /** An absolute path on the host, which has to exist by the time the container starts. */
      path: string;
      target: string;
      readOnly?: boolean;
    }
  | {
      /**
       * Keeps what's written to `target` in memory, with no volume. It's lost when the container
       * stops, and counts towards the memory that Docker can use.
       */
      inMemory: true;
      target: string;
    };

/**
 * What `beforeStart` receives. On `lo1 up` the service isn't running yet; on a
 * restart the old instance still is.
 */
export type BeforeStartContext<Config = unknown> = PluginService<Config> & {
  /**
   * Fills in the `${{ <service>.<output> }}` references in a setting, with
   * addresses that work from the plugin's own code. Other text is unchanged.
   *
   * Give a container's key in the plan, such as `main`, for addresses that work
   * from inside it, such as a callback URL that an emulator will call.
   *
   * Gives `undefined` if a service it refers to is skipped, or has no value for that output.
   * Carry on without what needs it if you can, such as a subscription to that service, or
   * throw an error that names the setting. Throws for a mistake, such as a service that
   * isn't in `lo1.yaml`.
   */
  resolve(text: string, container?: string): string | undefined;
  /**
   * Runs one named piece of work, and reports its result and how long it took.
   * If `run` throws, the error is reported against `title` and thrown again, so
   * the caller stops there unless it catches it.
   */
  step(title: string, run: () => Promise<StepResult | void>): Promise<void>;
  /**
   * Runs a command the user configured, such as a migration. `env` returns extra
   * variables for it, given the addresses that work where the command runs. lo1
   * doesn't look for references in what it returns; use `from.resolve`. The task's
   * own `env` wins, and a variable that is `undefined` is left out. Throws if the command
   * exits non-zero.
   */
  task(
    spec: TaskSpec,
    env?: (from: Viewpoint) => Record<string, string | undefined>,
  ): Promise<void>;
  logger: Logger;
  /** Aborted when the user interrupts lo1. */
  signal: AbortSignal;
};

/** What `prepare` and actions receive: a healthy service, and the means to work on it. */
export type PrepareContext<Config = unknown> = BeforeStartContext<Config> & {
  /** The plan's outputs, with addresses that work from the plugin's own code. */
  outputs: Record<string, string | undefined>;
  /**
   * Runs a command, without a shell, in one of the service's containers.
   * `container` is its key in the plan, such as `main`. References are filled in
   * only in `env`, so data in `argv` and `input` is passed on as it is. Throws if it
   * exits non-zero.
   */
  exec(container: string, argv: string[], options?: ExecOptions): Promise<ExecResult>;
};

/** `unchanged` when there was nothing to do. A step that returns nothing is `done`. */
export type StepResult = "done" | "unchanged";

export type ExecOptions = {
  /** Written to the command's standard input. */
  input?: string;
  env?: Record<string, string>;
};

export type ExecResult = { stdout: string; stderr: string };

/**
 * A command in a plugin's settings. Plugins that run users' commands should all
 * accept this shape. It runs on the host unless `service` or `image` is set, and
 * setting both is an error.
 */
export type TaskSpec = {
  /**
   * Run through a shell. A reference is filled in as it is, unquoted, so one whose
   * value may hold `&` or a password belongs in `env`.
   */
  command: string;
  /**
   * The working directory, relative to the workspace. Defaults to its root. Can't
   * be set with `service`.
   */
  path?: string | undefined;
  /**
   * The name of a service in `lo1.yaml`. The command runs in a new container with
   * that service's image, mounts and working directory; the service itself isn't
   * started. It's an error if the service has no image, or if its plugin has a
   * `beforeStart` that hasn't run yet, since that may write files the image or
   * mounts need. So a service's own `beforeStart` can't name that service.
   */
  service?: string | undefined;
  /** Run in a new container of this image, with the workspace mounted. */
  image?: string | undefined;
  env?: Record<string, string> | undefined;
};

export type PluginAction<Config = unknown> = {
  /** One line, shown when a user lists a service's actions. */
  description: string;
  /** Whether to restart the services that depend on this one afterwards. */
  restartsDependents?: boolean;
  /** `args` is what the user typed after the action's name. */
  run(context: PrepareContext<Config>, args: string[]): Promise<void>;
};

export type WatchContext<Config = unknown> = PluginService<Config> & {
  logger: Logger;
  /** Aborted when lo1 stops watching this service. */
  signal: AbortSignal;
};

export type WatchSignal = {
  /**
   * `restart` runs `beforeStart`, replaces the running service, then prepares the
   * new one. `prepare` only prepares it, and leaves it running.
   */
  action: "restart" | "prepare";
  /** Shown to the user, such as the file that changed. */
  reason: string;
};
