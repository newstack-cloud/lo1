import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Plugin, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { replacePlannedContainers, writeComposeFile } from "../compose/generate";
import { createLog } from "../debug";
import { checkReferences, findLeftOutVariables } from "../discovery/check-references";
import { findPlannedService, toPlannedServices, type PlannedServices } from "../discovery/ports";
import { withPlan, type EndpointRegistry } from "../discovery/registry";
import { Lo1Error } from "../errors";
import { executeHook } from "../hooks/executor";
import { createPluginLifecycle, type PluginLifecycle } from "../plugin/lifecycle";
import { checkComposeYaml } from "../runner/compose";
import { execInContainer } from "../runner/exec";
import { planService } from "./load";
import { runServicePreStop } from "./stop";
import {
  raceAbort,
  selectRunner,
  startService,
  type ComposeContext,
  type ServiceHandle,
} from "./service";
import type { OrchestratorDeps, OrchestratorEvent } from "./types";

const debug = createLog("orchestrator:restart");

export class RestartError extends Lo1Error {
  constructor(message: string, code = "RestartError") {
    super(message, code);
    this.name = "RestartError";
  }
}

/** Everything needed to start a service again outside the initial `lo1 up`. */
export type RestartContext = {
  config: WorkspaceConfig;
  workspaceDir: string;
  registry: EndpointRegistry;
  plugins: Map<string, Plugin>;
  /** What plugins planned when `lo1 up` started, which the proxy and other services rely on. */
  plannedServices: PlannedServices;
  compose: ComposeContext;
  /** Restarted host processes outlive the command that restarted them. */
  detached: boolean;
  signal?: AbortSignal;
  emit: (event: OrchestratorEvent) => void;
  /**
   * Called as soon as the new instance is running. Once this succeeds, a later error leaves it
   * running, unless it's an init task.
   */
  onStarted?: (handle: ServiceHandle) => Promise<void>;
  deps: Pick<
    OrchestratorDeps,
    "startService" | "executeHook" | "checkComposeYaml" | "writeComposeFile" | "execInContainer"
  >;
};

export const defaultRestartDeps: RestartContext["deps"] = {
  startService,
  executeHook,
  checkComposeYaml,
  writeComposeFile,
  execInContainer: (options) => execInContainer(options),
};

/** Stops waiting for a plugin on Ctrl+C, since its own code may never finish. */
export async function untilInterrupted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  const result = await raceAbort(work, signal);
  if (result === "aborted") throw new RestartError("Restart interrupted");
  return result;
}

/**
 * Asks a service's plugin again what to run, so that changed settings take effect, and checks
 * that a restart can apply it. This doesn't change anything itself and produces nothing for a
 * built-in service.
 */
export async function planRestart(
  name: string,
  ctx: RestartContext,
): Promise<ServicePlan | undefined> {
  const plan = await untilInterrupted(
    planService(name, ctx.config, ctx.plugins, ctx.workspaceDir),
    ctx.signal,
  );
  const recorded = findPlannedService(ctx.plannedServices, name);
  // Whether it sets its own URL can change, as only services that restart later see it.
  const before = recorded && { ...recorded };
  delete before?.setsUrl;
  const after = plan && toPlannedServices(new Map([[name, plan]]), ctx.config.services)[name];
  const change = describeChange(before, after);
  if (change) {
    throw new RestartError(`Service "${name}" needs lo1 up to run again, because ${change}`);
  }

  if (!plan) selectRunner(name, ctx.config.services[name]);

  return plan;
}

type Planned = PlannedServices[string] | undefined;

/** A change that reaches further than the service itself, such as to the proxy. */
function describeChange(before: Planned, after: Planned): string | undefined {
  if (isDeepStrictEqual(before, after)) return undefined;
  if (!before) return "lo1 up didn't start it with a plugin";
  if (!after) return "a plugin no longer runs it";
  if (before.kind !== after.kind) {
    return after.kind === "process"
      ? "it has changed from containers to a process"
      : "it has changed from a process to containers";
  }

  const hasOtherContainers =
    before.kind === "containers" &&
    after.kind === "containers" &&
    !isDeepStrictEqual(before.containers, after.containers);

  return hasOtherContainers
    ? "its set of containers has changed"
    : "its ports, or the scheme of its URL, have changed";
}

/**
 * Runs the current instance's preStop hook, writes the Compose file that has the new one's
 * containers, then stops it. If this fails or is interrupted before that, it's left running.
 */
async function stopCurrent(
  name: string,
  current: ServiceHandle | undefined,
  ctx: RestartContext,
  composeYaml: string | undefined,
): Promise<void> {
  const { initTask } = ctx.config.services[name];
  // A finished init task has only its record left, but one still running is a process.
  const isRunning = current?.running && (!initTask || current.type === "process");
  if (isRunning) await runPreStop(name, current, ctx);
  // From here on the old instance goes, so this is the last point at which it can be kept.
  if (ctx.signal?.aborted) {
    throw new RestartError(`Restart interrupted. "${name}" hasn't been restarted.`);
  }

  if (composeYaml) await ctx.deps.writeComposeFile(composeYaml, ctx.workspaceDir);
  // `container` was recorded by lo1 0.5 or earlier, which ran plugin containers outside
  // Compose. stop() removes it even when it has exited.
  if (isRunning || current?.type === "container") {
    await current.stop();
    current.releaseLogs?.();
  }
  if (isRunning) ctx.emit({ kind: "service", service: name, status: "stopped" });
  ctx.emit({ kind: "service", service: name, status: "starting" });
}

/**
 * Stops a service (running its preStop hook) and starts it again, waiting for it to be ready.
 * An init task is simply run again and waited on. `plan` is what `planRestart` gave.
 *
 * What comes before a plugin's service starts runs while the old instance is still up, so
 * that it's left running if any of that fails.
 */
export async function restartService(
  name: string,
  current: ServiceHandle | undefined,
  ctx: RestartContext,
  plan?: ServicePlan,
): Promise<ServiceHandle> {
  const serviceConfig = ctx.config.services[name];
  debug("restartService: %s (init task: %s)", name, serviceConfig.initTask);
  const planned = plan ?? (await planRestart(name, ctx));
  const ownCtx = planned ? { ...ctx, registry: withPlan(ctx.registry, name, planned) } : ctx;
  checkReferences(ownCtx.registry, [name]);
  reportLeftOutVariables(name, ownCtx, planned !== undefined);
  const composeYaml = planned && (await prepareComposeFile(name, planned, ownCtx));

  const beforeStarting = () => stopCurrent(name, current, ownCtx, composeYaml);
  if (!planned) await beforeStarting();

  let started: ServiceHandle | undefined;
  try {
    const handle = await ctx.deps.startService({
      serviceName: name,
      serviceConfig,
      config: ctx.config,
      registry: ownCtx.registry,
      workspaceDir: resolve(ctx.workspaceDir),
      compose: ctx.compose,
      ...(planned && {
        plugin: createLifecycle(name, planned, ownCtx),
        beforeStarting,
      }),
      detached: ctx.detached,
      recreate: true,
      signal: ctx.signal,
      onStarted: async (newInstance) => {
        // Others get the new plan's outputs now that something runs with them. A built-in
        // service's container keeps the environment that `lo1 up` wrote, even when it restarts.
        if (planned) ctx.registry.plans.set(name, planned);
        await ctx.onStarted?.(newInstance);
        started = newInstance;
      },
      onOutput: (line) => ctx.emit({ kind: "output", line }),
      onHookOutput: (output) => ctx.emit({ kind: "hook", hook: name, output }),
    });
    const status = serviceConfig.initTask ? "completed" : "started";
    ctx.emit({ kind: "service", service: name, status });
    return handle;
  } catch (err) {
    if (!started?.running || serviceConfig.initTask) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new RestartError(`${message}\nlo1 has left the new instance of "${name}" as it is`);
  }
}

/** Says which variables a restarted service, or only its hooks, go without. */
function reportLeftOutVariables(name: string, ctx: RestartContext, isPlanned: boolean): void {
  const { mode, hooks } = ctx.config.services[name];
  // A built-in service's container keeps the environment that `lo1 up` wrote. Its hooks don't.
  const keepsEnvironment = !isPlanned && mode === "container";
  if (keepsEnvironment && !hooks?.preStart && !hooks?.postStart) return;

  const describe = keepsEnvironment ? () => `The hooks of ${name} run` : undefined;
  for (const message of findLeftOutVariables(ctx.registry, [name], describe)) {
    ctx.emit({ kind: "error", message });
  }
}

/** Has a plugin prepare a running service again, without restarting it. */
export async function prepareService(name: string, ctx: RestartContext): Promise<void> {
  const plan = await planRestart(name, ctx);
  if (!plan) return;
  const registry = withPlan(ctx.registry, name, plan);
  await createLifecycle(name, plan, { ...ctx, registry }).prepare();
}

async function runPreStop(
  name: string,
  current: ServiceHandle,
  ctx: RestartContext,
): Promise<void> {
  ctx.emit({ kind: "service", service: name, status: "stopping" });
  await runServicePreStop({
    handle: current,
    config: ctx.config,
    workspaceDir: ctx.workspaceDir,
    registry: ctx.registry,
    executeHook: ctx.deps.executeHook,
    emit: ctx.emit,
    signal: ctx.signal,
  });
}

/** The Compose file with the service's new containers, checked while the old ones still run. */
async function prepareComposeFile(
  name: string,
  plan: ServicePlan,
  ctx: RestartContext,
): Promise<string | undefined> {
  if (plan.run.kind !== "containers") return undefined;
  const yaml = await replacePlannedContainers(name, plan, ctx);
  const { projectName } = ctx.compose;
  await ctx.deps.checkComposeYaml(yaml, { projectName, workspaceDir: ctx.workspaceDir });
  return yaml;
}

function createLifecycle(name: string, plan: ServicePlan, ctx: RestartContext): PluginLifecycle {
  const plugin = ctx.plugins.get(ctx.config.services[name].type);
  if (!plugin) throw new RestartError(`No plugin provides service "${name}"`);
  return createPluginLifecycle({
    ...ctx,
    name,
    plugin,
    plan,
    execInContainer: ctx.deps.execInContainer,
  });
}
