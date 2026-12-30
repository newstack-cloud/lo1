import {
  acquireWorkspaceLock,
  waitForHolder,
  type LockPurpose,
  type WorkspaceLock,
} from "../orchestrator/lock";
import type { ServiceHandle } from "../orchestrator/service";
import { findRunStatus } from "../orchestrator/state";
import {
  REPLACED_MESSAGE,
  removeInfrastructure,
  stopHostProcesses,
  stopOwnProcesses,
  stopWorkspace,
} from "../orchestrator/stop";
import { askHolderToStop } from "../orchestrator/stop-request";
import type { OrchestratorEvent, WorkspaceState } from "../orchestrator/types";

type LockToStopOptions = {
  /** What another command may be doing for it to be asked to stop. Others are waited for. */
  interrupts: LockPurpose[];
  onWaiting: (message: string) => void;
  /** Called each time the lock turns out to be held still. */
  whileWaiting?: () => Promise<void>;
  signal?: AbortSignal;
  onLost?: () => void;
};

/** Takes the workspace's lock in order to stop everything. */
export function acquireLockToStop(
  workspaceDir: string,
  { interrupts, onWaiting, whileWaiting, signal, onLost }: LockToStopOptions,
): Promise<WorkspaceLock> {
  const askOrWait = askHolderToStop(workspaceDir, {
    purposes: interrupts,
    waitForOthers: waitForHolder({ onWaiting }),
    onWaiting,
  });

  return acquireWorkspaceLock(workspaceDir, {
    purpose: "down",
    signal,
    onLost,
    whileHeld: async (holder) => {
      await whileWaiting?.();
      return askOrWait(holder);
    },
  });
}

export type TeardownOptions = {
  workspaceDir: string;
  runId: string;
  /** Whether the new config was loaded. Until then, any recorded run is the previous one. */
  loaded: boolean;
  /** What this run first saved. Missing if it hadn't started anything. */
  saved?: WorkspaceState;
  handles?: ServiceHandle[];
  logsHandle?: { kill: () => void };
  /** The lock, if this still has it from starting. */
  lock?: WorkspaceLock;
  /** Aborted when another command takes the lock because this one didn't react in time. */
  lost: AbortController;
  skipTeardown: boolean;
  clean: boolean;
  onEvent: (event: OrchestratorEvent) => void;
};

/** Stops what a `lo1 up` started, unless another command already has. */
export async function teardown(opts: TeardownOptions): Promise<void> {
  if (!opts.loaded) return;
  opts.logsHandle?.kill();

  let { lock } = opts;
  try {
    while (!(await finishEndedRun({ ...opts, lock }))) {
      if (await stillHolds(lock, opts.lost)) return await stopRun(opts);
      lock = await takeLock(opts);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.onEvent({
      kind: "error",
      message: `Shutting down failed: ${message}. Run lo1 down to clean up`,
    });
  } finally {
    // The caller releases its own.
    if (lock !== opts.lock) await lock?.release();
  }
}

/**
 * Whether this has the lock. It's checked at the time, since a lo1 that has just been resumed
 * hasn't yet been told that another command took the lock meanwhile.
 */
async function stillHolds(
  lock: WorkspaceLock | undefined,
  lost: AbortController,
): Promise<boolean> {
  if (!lock) return false;
  if (await lock.isHeld()) return true;
  lost.abort();
  return false;
}

/** Takes the lock, or gives up without it once another command has stopped or replaced the run. */
async function takeLock(opts: TeardownOptions): Promise<WorkspaceLock | undefined> {
  const { workspaceDir, runId, lost, onEvent } = opts;
  const onWaiting = (phase: string) => onEvent({ kind: "phase", phase });
  const ended = new AbortController();
  // A run that lost its lock needs it back regardless of what has become of the run.
  const following = lost.signal.aborted
    ? undefined
    : followRun(workspaceDir, runId, () => ended.abort(), 200);

  try {
    return await acquireLockToStop(workspaceDir, {
      interrupts: ["restart"],
      onWaiting,
      signal: ended.signal,
      onLost: () => lost.abort(),
    });
  } catch (err) {
    if (ended.signal.aborted) return undefined;
    throw err;
  } finally {
    following?.stop();
  }
}

async function stopRun(opts: TeardownOptions): Promise<void> {
  if (opts.skipTeardown) {
    // Only containers are left running, as the option says.
    await stopHostProcesses(opts.workspaceDir, opts.handles);
    opts.onEvent({
      kind: "phase",
      phase: "Skipping teardown (--skip-teardown). Run lo1 down to clean up.",
    });
    return;
  }

  opts.onEvent({ kind: "phase", phase: "Shutting down..." });
  await stopWorkspace({
    workspaceDir: opts.workspaceDir,
    handles: opts.handles,
    clean: opts.clean,
    // The command that took the lock runs the rest of the hooks.
    signal: opts.lost.signal,
    onEvent: opts.onEvent,
  });
}

/**
 * Finishes a run that another command has already stopped or replaced, and says so. Returns
 * false if this run still has something to stop, or needs the lock to finish.
 */
async function finishEndedRun(opts: TeardownOptions): Promise<boolean> {
  const { workspaceDir, runId, saved, handles, lock, lost, clean, onEvent } = opts;
  const status = await findRunStatus(workspaceDir, runId);
  if (status === "current") return false;
  // It ended before it had started anything.
  if (!saved) return true;
  if (status === "missing") return false;

  if (status === "replaced") {
    onEvent({ kind: "phase", phase: REPLACED_MESSAGE });
    await stopOwnProcesses(handles);
    return true;
  }

  // Containers may have started after `lo1 down` finished. Removing them needs the lock, so
  // this is checked again once we have it.
  const hasLock = await stillHolds(lock, lost);
  if (lost.signal.aborted && !hasLock) return false;
  onEvent({ kind: "phase", phase: "Another lo1 command has stopped this workspace" });
  await stopOwnProcesses(handles);
  if (!lost.signal.aborted) return true;

  // Stopping them can take a while, in which this could have been suspended again.
  if (!(await stillHolds(lock, lost))) return false;
  await removeInfrastructure(saved, { clean });
  return true;
}

/**
 * Calls `onEnded` when `lo1 down` or another `lo1 up` has stopped a run, which otherwise would
 * only find out when it's told to stop.
 */
export function followRun(
  workspaceDir: string,
  runId: string,
  onEnded: () => void,
  pollMs = 1000,
): { stop: () => void } {
  let isChecking = false;
  const check = async () => {
    const status = await findRunStatus(workspaceDir, runId);
    if (status === "stopped" || status === "replaced") onEnded();
  };

  const timer = setInterval(() => {
    if (isChecking) return;
    isChecking = true;
    void check().finally(() => (isChecking = false));
  }, pollMs);

  return { stop: () => clearInterval(timer) };
}
