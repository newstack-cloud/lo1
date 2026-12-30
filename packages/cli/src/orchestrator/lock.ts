import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { followStopRequests } from "./stop-request";

const debug = createLog("orchestrator:lock");

export class WorkspaceLockError extends Lo1Error {
  constructor(message: string) {
    super(message, "WorkspaceLocked");
    this.name = "WorkspaceLockError";
  }
}

/** What a command is doing with the lock. `down` is also `lo1 up` shutting down. */
export type LockPurpose = "up" | "restart" | "down";

export type LockHolder = {
  pid: number;
  /** Missing when lo1 0.5 or earlier holds the lock. */
  purpose?: LockPurpose;
  /** Differs each time the lock is taken. */
  token?: string;
};

/** Says what to do while another command holds the lock. Throws to give up. */
export type WhileHeld = (holder: LockHolder) => Promise<"wait" | "take over">;

export type WorkspaceLockOptions = {
  purpose: LockPurpose;
  /** By default, waits up to two minutes. */
  whileHeld?: WhileHeld;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  /** Stops waiting for the lock, e.g. on Ctrl+C. */
  signal?: AbortSignal;
  /** Called when a command that's stopping the workspace asks the holder to stop. */
  onStopRequest?: () => void;
  /** Called when such a command has taken the lock, as the holder didn't react in time. */
  onLost?: () => void;
};

export type WorkspaceLock = {
  /** False once a command that's stopping the workspace has taken the lock. */
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
};

/** Tells a lo1 command run by a hook that the lo1 running the hook holds the lock. */
export const LOCK_TOKEN_VARIABLE = "LO1_LOCK_TOKEN";

let heldToken: string | undefined;

/** The variables that let a hook run `lo1 restart` while this lo1 holds the lock. */
export function lockVariables(): Record<string, string> {
  return heldToken ? { [LOCK_TOKEN_VARIABLE]: heldToken } : {};
}

export function lockPath(workspaceDir: string): string {
  return join(workspaceDir, ".lo1", "state.lock");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

/**
 * Creates the lock with our pid already in it: the pid goes into a private
 * file that is then hard-linked into place, which fails if the lock exists.
 * Nobody can see a lock file without a pid and mistake it for a stale one.
 */
async function tryAcquire(path: string, content: string): Promise<boolean> {
  // Unique per attempt: the watcher may contend for the lock within one process.
  const own = `${path}.${process.pid}.${randomUUID()}`;
  await writeFile(own, content);
  try {
    await link(own, path);
    return true;
  } catch (err) {
    if (errorCode(err) === "EEXIST") return false;
    throw err;
  } finally {
    await unlink(own).catch(() => {});
  }
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** The lock file's contents, or null when there is no lock. Other read errors propagate. */
async function readLock(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/**
 * Removes the lock only if it still has the content we read. It's renamed before the final check,
 * so that nobody can replace it between that and the removal. If another command took it just
 * before the rename, it's put back.
 */
export async function removeLockIfUnchanged(path: string, expectedContent: string): Promise<void> {
  if ((await readLock(path)) !== expectedContent) return;

  const moved = `${path}.stale.${randomUUID()}`;
  try {
    await rename(path, moved);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }

  if ((await readFile(moved, "utf-8")) !== expectedContent) {
    debug("lock changed hands before it could be removed; restoring it");
    await link(moved, path).catch(() => {});
  }
  await unlink(moved).catch(() => {});
}

/** The pid comes first, on a line of its own, as that's all lo1 0.5 and earlier read. */
function formatHolder({ pid, purpose, token }: Required<LockHolder>): string {
  return `${pid}\n${purpose} ${token}\n`;
}

function parseHolder(content: string): LockHolder {
  const [pid, details = ""] = content.split("\n");
  const [purpose, token] = details.split(" ");
  return {
    pid: Number.parseInt(pid, 10),
    ...(token && { purpose: purpose as LockPurpose, token }),
  };
}

/** Who holds the lock, or null when it's gone or its holder has exited. */
async function liveHolder(
  path: string,
  isAlive: (pid: number) => boolean,
): Promise<{ holder: LockHolder; content: string } | null> {
  const content = await readLock(path);
  if (content === null) return null;

  const holder = parseHolder(content);
  if (Number.isInteger(holder.pid) && isAlive(holder.pid)) return { holder, content };

  await removeLockIfUnchanged(path, content);
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

/** Waits for the command holding the lock, saying so once, and gives up after `timeoutMs`. */
export function waitForHolder({
  timeoutMs = 120_000,
  onWaiting,
}: { timeoutMs?: number; onWaiting?: (message: string) => void } = {}): WhileHeld {
  const deadline = Date.now() + timeoutMs;
  let waitingFor: number | undefined;
  return async ({ pid }) => {
    if (Date.now() >= deadline) {
      throw new WorkspaceLockError(
        `Another lo1 command (pid ${pid}) is still changing this workspace. ` +
          `Wait for it to finish, then try again.`,
      );
    }
    if (waitingFor !== pid) onWaiting?.(`Waiting for another lo1 command (pid ${pid}) to finish`);
    waitingFor = pid;
    return "wait";
  };
}

/** Whether a hook of the lo1 that holds the lock is what started this one. */
function isRunByHolder({ token }: LockHolder): boolean {
  return token !== undefined && token === process.env[LOCK_TOKEN_VARIABLE];
}

type LockFileOptions = Pick<WorkspaceLockOptions, "whileHeld" | "pollMs" | "isAlive" | "signal"> & {
  purpose: LockPurpose;
};

type LockFile = { token: string; isHeld(): Promise<boolean>; remove(): Promise<void> };

/** Waits to create a lock file, taking over one whose holder has exited. */
async function takeLockFile(path: string, options: LockFileOptions): Promise<LockFile> {
  const { purpose, pollMs = 100, isAlive = isProcessAlive, signal } = options;
  const whileHeld = options.whileHeld ?? waitForHolder();
  await mkdir(dirname(path), { recursive: true });

  const token = randomUUID();
  const content = formatHolder({ pid: process.pid, purpose, token });
  while (!(await tryAcquire(path, content))) {
    if (signal?.aborted) throw new WorkspaceLockError("Stopped waiting for the workspace lock.");
    const held = await liveHolder(path, isAlive);
    if (held === null) continue;
    if ((await whileHeld(held.holder)) === "take over") {
      await removeLockIfUnchanged(path, held.content);
      continue;
    }
    await sleep(pollMs, signal);
  }

  debug("acquired %s", path);
  const isHeld = async () => (await readLock(path)) === content;
  return {
    token,
    isHeld,
    remove: async () => {
      await removeLockIfUnchanged(path, content).catch((err: unknown) =>
        debug("releasing %s failed: %s", path, err),
      );
      debug("released %s", path);
    },
  };
}

/** Thrown to stop waiting for a lock whose holder is waiting for this command. */
class RunByHolder extends Error {}

/**
 * Takes the workspace's lock, which a lo1 command holds while it starts, stops or restarts
 * anything, so that two never do so at once.
 */
export async function acquireWorkspaceLock(
  workspaceDir: string,
  options: WorkspaceLockOptions,
): Promise<WorkspaceLock> {
  const whileHeld = options.whileHeld ?? waitForHolder();
  let file: LockFile;
  try {
    file = await takeLockFile(lockPath(workspaceDir), {
      ...options,
      whileHeld: async (holder) => {
        if (isRunByHolder(holder)) throw new RunByHolder();
        return whileHeld(holder);
      },
    });
  } catch (err) {
    if (err instanceof RunByHolder) return acquireWithinHolder(workspaceDir, options);
    throw err;
  }

  heldToken = file.token;
  const following = followStopRequests(workspaceDir, { ...options, ...file });
  return {
    isHeld: file.isHeld,
    release: async () => {
      following.stop();
      if (heldToken === file.token) heldToken = undefined;
      await file.remove();
    },
  };
}

/**
 * The holder waits for its hook, so the hook's own command mustn't wait for the holder. Several
 * hooks can run at once, so their restarts take turns with a lock of their own.
 */
async function acquireWithinHolder(
  workspaceDir: string,
  { purpose, signal }: WorkspaceLockOptions,
): Promise<WorkspaceLock> {
  if (purpose === "restart") {
    const path = join(workspaceDir, ".lo1", "hook-restart.lock");
    const file = await takeLockFile(path, { purpose, signal });
    // While this waited, `lo1 down` can have gone ahead without the holder.
    const content = await readLock(lockPath(workspaceDir));
    if (content === null || !isRunByHolder(parseHolder(content))) {
      await file.remove();
      throw new WorkspaceLockError(
        "The lo1 command that ran this hook no longer controls the workspace. Nothing was restarted.",
      );
    }
    return { isHeld: file.isHeld, release: file.remove };
  }

  throw new WorkspaceLockError(
    `A hook can't run lo1 ${purpose}, because the lo1 command that runs the hook is waiting for it`,
  );
}

/**
 * Runs a change to the state file on its own, from reading it to writing it. `lo1 up` and a
 * restart that one of its hooks runs can both be changing it.
 */
export async function withStateLock<T>(workspaceDir: string, change: () => Promise<T>): Promise<T> {
  const path = join(workspaceDir, ".lo1", "state-change.lock");
  const file = await takeLockFile(path, { purpose: "restart", pollMs: 10 });
  try {
    return await change();
  } finally {
    await file.remove();
  }
}

/** Runs `fn` while holding the workspace's lock. */
export async function withWorkspaceLock<T>(
  workspaceDir: string,
  fn: () => Promise<T>,
  options: WorkspaceLockOptions,
): Promise<T> {
  const lock = await acquireWorkspaceLock(workspaceDir, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
