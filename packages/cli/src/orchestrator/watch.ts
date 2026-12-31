import type { WatchSignal } from "@lo1/sdk";
import { createLog } from "../debug";
import { toPluginService } from "../plugin/service";
import { createLogger } from "./load";
import { prepareService, restartService, type RestartContext } from "./restart";
import type { ServiceHandle } from "./service";

const debug = createLog("orchestrator:watch");

export type WatchHandle = {
  /** Stops watching and resolves once any work already under way has finished. */
  stop: () => Promise<void>;
};

export type WatchOptions = {
  /** Runs each restart or preparation exclusively, e.g. under the workspace's lock. */
  runExclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Reads the config again before acting on a signal, inside `runExclusive`, as `lo1 restart`
   * does. Without it, a restart would undo what an earlier `lo1 restart` applied.
   */
  reload?: (name: string) => Promise<Pick<RestartContext, "config" | "registry">>;
  /** Called with each replacement handle, inside `runExclusive`, to record it. */
  onReplaced?: (handle: ServiceHandle) => Promise<void>;
  /** Called once a restart has finished or failed, inside `runExclusive`. */
  onFinished?: (name: string) => Promise<void>;
  /**
   * The service's handle as the state file records it, read inside
   * `runExclusive`. Lets a restart pick up a process `lo1 restart` started
   * since this watcher last replaced the service.
   */
  recordedHandle?: (name: string) => Promise<ServiceHandle | undefined>;
};

type Watcher = { controller: AbortController; iterator?: AsyncIterator<WatchSignal> };

/** Only logs a failure, since an iterator that can't close mustn't keep lo1 from shutting down. */
async function closeWatcher({ controller, iterator }: Watcher): Promise<void> {
  try {
    controller.abort();
    await iterator?.return?.();
  } catch (err) {
    debug("closing a watcher failed: %s", err);
  }
}

/** Whether two handles refer to different host processes or containers. */
function isDifferentInstance(held: ServiceHandle | undefined, recorded: ServiceHandle): boolean {
  if (recorded.type === "process") return recorded.pid !== held?.pid;
  if (recorded.type === "container") return recorded.containerId !== held?.containerId;
  // Compose services are recreated by compose itself, whichever handle is used.
  return false;
}

/** State shared by all the watched services. */
type Watching = {
  /** Where teardown looks for what to stop, so a restarted service's new handle goes here. */
  handles: ServiceHandle[];
  ctx: RestartContext;
  options: WatchOptions;
  /** Restarts and preparations under way. */
  inFlight: Set<Promise<void>>;
  hasStopped: boolean;
};

/**
 * Follows each plugin's watch() for the services it owns, and restarts or prepares a
 * service on every signal. Restarted handles replace the old ones in `handles`, so teardown
 * stops the new ones. Work on one service never overlaps; when it fails, that's reported and
 * watching continues.
 */
export function watchPluginServices(
  handles: ServiceHandle[],
  ctx: RestartContext,
  options: WatchOptions = {},
): WatchHandle {
  const watching: Watching = { handles, ctx, options, inFlight: new Set(), hasStopped: false };
  const watchers: Watcher[] = [];
  const closeAll = () => {
    watching.hasStopped = true;
    for (const watcher of watchers) void closeWatcher(watcher);
  };

  try {
    for (const [name, service] of Object.entries(ctx.config.services)) {
      const plugin = ctx.plugins.get(service.type);
      if (service.mode === "skip" || service.initTask || !plugin?.watch) continue;

      const watcher: Watcher = { controller: new AbortController() };
      watchers.push(watcher);
      const iterable = plugin.watch({
        ...toPluginService(name, ctx.config, ctx.workspaceDir),
        logger: createLogger(ctx.emit),
        signal: watcher.controller.signal,
      });
      watcher.iterator = iterable[Symbol.asyncIterator]();
      void follow(name, watcher, watcher.iterator, watching);
    }
  } catch (err) {
    // Don't leave the watchers that did start running behind a failed setup.
    closeAll();
    throw err;
  }

  return {
    stop: async () => {
      closeAll();
      await Promise.allSettled([...watching.inFlight]);
    },
  };
}

/** Follows a service's signals until watching stops or its plugin fails. */
async function follow(
  name: string,
  watcher: Watcher,
  iterator: AsyncIterator<WatchSignal>,
  watching: Watching,
): Promise<void> {
  debug("watching %s", name);
  try {
    await actOnSignals(name, iterator, watching);
  } catch (err) {
    if (watching.hasStopped) {
      // Expected: an iterator may reject with an AbortError when it's told to stop.
      debug("%s's watcher ended with: %s", name, err);
      return;
    }
    void closeWatcher(watcher);
    watching.ctx.emit({ kind: "error", message: `Watching "${name}" failed: ${String(err)}` });
  }
}

const actions = {
  restart: { label: "Restarting", run: restartAndReplace },
  prepare: { label: "Preparing", run: prepareAgain },
};

async function actOnSignals(
  name: string,
  iterator: AsyncIterator<WatchSignal>,
  watching: Watching,
): Promise<void> {
  const { ctx, inFlight } = watching;
  const runExclusive = watching.options.runExclusive ?? ((fn) => fn());
  while (!watching.hasStopped) {
    const next = await iterator.next();
    if (next.done || watching.hasStopped) return;

    const { action, reason } = next.value;
    if (!Object.hasOwn(actions, action)) {
      const message = `The plugin watching "${name}" asked for "${action}", which lo1 can't do`;
      ctx.emit({ kind: "error", message });
      continue;
    }

    const { label, run } = actions[action];
    ctx.emit({ kind: "phase", phase: `${label} ${name}: ${reason}` });
    const work = runExclusive(() => run(name, watching)).catch((err: unknown) =>
      reportFailure(`${label} "${name}"`, err, ctx),
    );
    inFlight.add(work);
    await work;
    inFlight.delete(work);
  }
}

async function restartAndReplace(name: string, watching: Watching): Promise<void> {
  const { handles, options } = watching;
  const held = handles.find((h) => h.serviceName === name);
  const current = await currentHandle(name, held, options);
  // Replaced as soon as it's running, so that teardown stops it even if a later step fails.
  const onStarted = async (handle: ServiceHandle) => {
    const index = handles.findIndex((h) => h.serviceName === name);
    if (index === -1) handles.push(handle);
    else handles[index] = handle;
    await options.onReplaced?.(handle);
  };
  const latest = await reload(name, watching);
  try {
    await restartService(name, current, { ...latest, onStarted });
  } finally {
    await options.onFinished?.(name);
  }
}

async function prepareAgain(name: string, watching: Watching): Promise<void> {
  await prepareService(name, await reload(name, watching));
}

/** The handle to restart from: ours, unless `lo1 restart` has replaced the service since. */
async function currentHandle(
  name: string,
  held: ServiceHandle | undefined,
  { recordedHandle }: WatchOptions,
): Promise<ServiceHandle | undefined> {
  const recorded = await recordedHandle?.(name);
  if (!recorded || !isDifferentInstance(held, recorded)) return held;
  debug("%s was restarted elsewhere; restarting from the recorded handle", name);
  return recorded;
}

async function reload(name: string, { ctx, options }: Watching): Promise<RestartContext> {
  return { ...ctx, ...(await options.reload?.(name)) };
}

function reportFailure(what: string, err: unknown, { signal, emit }: RestartContext): void {
  // Expected on Ctrl+C, which ends whatever lo1 is doing.
  if (signal?.aborted) return debug("%s was interrupted: %s", what, err);
  const message = err instanceof Error ? err.message : String(err);
  emit({ kind: "error", message: `${what} failed: ${message}` });
}
