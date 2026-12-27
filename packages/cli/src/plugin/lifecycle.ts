import { inspect } from "node:util";
import type {
  BeforeStartContext,
  Plugin,
  PrepareContext,
  ServicePlan,
  StepResult,
  Viewpoint,
  WorkspaceConfig,
} from "@lo1/sdk";
import { containerName } from "../compose/plan";
import { createLog } from "../debug";
import { toPlannedServices } from "../discovery/ports";
import { createLogger } from "../orchestrator/load";
import { raceAbort, type ComposeContext } from "../orchestrator/service";
import type { OrchestratorDeps, OrchestratorEvent } from "../orchestrator/types";
import { serviceUrl } from "../proxy/domains";
import { PluginError } from "./loader";
import { hasReference } from "./plan";
import { toPluginService } from "./service";

const debug = createLog("plugin:lifecycle");

/** A service that a plugin planned: what to run, and what the plugin does around it. */
export type PluginLifecycle = {
  run: ServicePlan["run"];
  /** Runs on the host, before anything of the service starts. */
  beforeStart: () => Promise<void>;
  /** Makes the running service usable, before anything that depends on it starts. */
  prepare: () => Promise<void>;
};

export type PluginLifecycleOptions = {
  name: string;
  plugin: Plugin;
  plan: ServicePlan;
  config: WorkspaceConfig;
  workspaceDir: string;
  compose: ComposeContext;
  signal?: AbortSignal;
  emit: (event: OrchestratorEvent) => void;
  execInContainer: OrchestratorDeps["execInContainer"];
};

type Stage = "beforeStart" | "prepare";

/** What the parts of one service's lifecycle share. */
type LifecycleRun = {
  options: PluginLifecycleOptions;
  signal: AbortSignal;
  /** The step each error came from, so that the message can name it. */
  failedSteps: Map<unknown, string>;
};

export function createPluginLifecycle(options: PluginLifecycleOptions): PluginLifecycle {
  const { plugin, plan } = options;
  const run: LifecycleRun = {
    options,
    signal: options.signal ?? new AbortController().signal,
    failedSteps: new Map(),
  };

  return {
    run: plan.run,
    beforeStart: () =>
      runStage(run, "beforeStart", () => plugin.beforeStart?.(beforeStartContext(run))),
    prepare: () => runStage(run, "prepare", () => plugin.prepare?.(prepareContext(run))),
  };
}

async function runStage(
  { options: { name, config }, signal, failedSteps }: LifecycleRun,
  stage: Stage,
  work: () => Promise<void> | undefined,
): Promise<void> {
  try {
    signal.throwIfAborted();
    // Stops waiting on Ctrl+C, even for a plugin that ignores the signal.
    await raceAbort(Promise.resolve(work()), signal);
    signal.throwIfAborted();
  } catch (err) {
    if (signal.aborted) throw new PluginError("Startup aborted", err);

    debug("%s of %s failed: %o", stage, name, err);
    const step = failedSteps.get(err);
    const where = step === undefined ? "" : ` at "${step}"`;
    const { type } = config.services[name];
    throw new PluginError(
      `Service "${name}" (type "${type}") failed in ${stage}${where}: ${describeFailure(err)}`,
      err,
    );
  }
}

async function runStep(
  { options: { name, emit }, signal, failedSteps }: LifecycleRun,
  title: string,
  work: () => Promise<StepResult | void>,
): Promise<void> {
  signal.throwIfAborted();
  const startedAt = performance.now();
  const report = (result: { result: StepResult } | { result: "failed"; error: string }) =>
    emit({
      kind: "step",
      service: name,
      title,
      durationMs: Math.round(performance.now() - startedAt),
      ...result,
    });

  try {
    // A plugin in JavaScript can return anything, such as the output of `exec`.
    const isUnchanged = (await work()) === "unchanged";
    report({ result: isUnchanged ? "unchanged" : "done" });
  } catch (err) {
    // An error that passes through nested steps belongs to the innermost one.
    if (!failedSteps.has(err)) failedSteps.set(err, title);
    if (!signal.aborted) report({ result: "failed", error: describeFailure(err) });
    throw err;
  }
}

function beforeStartContext(run: LifecycleRun): BeforeStartContext {
  const { name, config, workspaceDir, emit } = run.options;
  return {
    ...toPluginService(name, config, workspaceDir),
    resolve: refuseReferences,
    step: (title, work) => {
      const result = runStep(run, title, work);
      // Without this, a step that fails and that the plugin didn't await would crash lo1.
      result.catch(() => {});
      return result;
    },
    task: async () => {
      throw new PluginError("This version of lo1 can't run tasks for a plugin yet");
    },
    logger: createLogger(emit),
    signal: run.signal,
  };
}

function prepareContext(run: LifecycleRun): PrepareContext {
  const { options, signal } = run;
  return {
    ...beforeStartContext(run),
    outputs: options.plan.outputs?.(hostViewpoint(options)) ?? {},
    exec: async (container, argv, { input, env = {} } = {}) => {
      signal.throwIfAborted();
      Object.values(env).forEach(refuseReferences);
      const service = findRunningContainer(options, container);
      return options.execInContainer({ ...options.compose, service, argv, input, env, signal });
    },
  };
}

/** Why a plugin's code failed. Node leaves the reason out of some errors' own message. */
function describeFailure(err: unknown, withCause = true): string {
  if (err instanceof AggregateError && !err.message) {
    return err.errors.map((inner) => describeFailure(inner, false)).join("; ");
  }
  if (!(err instanceof Error)) return typeof err === "string" ? err : inspect(err);

  const message = err.message || err.name;
  // `fetch` only says "fetch failed", and has the reason as its cause.
  const cause = withCause && err.cause instanceof Error ? describeFailure(err.cause, false) : "";
  return message.includes(cause) ? message : `${message}: ${cause}`;
}

/** Returns text as it is. A reference in it would otherwise reach a command unfilled. */
function refuseReferences(text: string): string {
  if (hasReference(text)) {
    throw new PluginError("This version of lo1 can't fill in ${{ }} references yet");
  }
  return text;
}

/** The service as the plugin's own code reaches it, which runs on the host. */
function hostViewpoint({ name, plan, config }: PluginLifecycleOptions): Viewpoint {
  const planned = toPlannedServices(new Map([[name, plan]]), config.services);
  const service = planned[name];
  const proxyUrl = config.proxy?.enabled === false ? undefined : serviceUrl(config, name, planned);

  return {
    address: (key = "main") => {
      const ports =
        service.kind === "containers"
          ? Object.entries(service.ports).map(([name, { hostPort }]) => [name, hostPort] as const)
          : [["main", config.services[name].port] as const];
      const port = new Map(ports).get(key);
      if (port === undefined) throw new PluginError(`The service has no port called "${key}"`);
      return { host: "localhost", port };
    },
    resolve: refuseReferences,
    ...(proxyUrl && { proxyUrl }),
  };
}

/** The Compose name of a container that `exec` can run a command in. */
function findRunningContainer(
  { name, plan: { run }, config }: PluginLifecycleOptions,
  key: string,
): string {
  if (run.kind !== "containers") {
    throw new PluginError("exec needs a container, and this service runs as a process");
  }

  if (!Object.hasOwn(run.containers, key)) {
    const known = Object.keys(run.containers).join(", ");
    throw new PluginError(`exec: the plan has no container "${key}", only: ${known}`);
  }

  if (key === "main" && config.services[name].initTask) {
    throw new PluginError(
      `exec: the container "main" has finished, because the service is an init task`,
    );
  }

  return containerName(name, key);
}
