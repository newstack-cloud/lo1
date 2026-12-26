import { platform } from "node:os";

/**
 * Sends a signal to a process and, when it leads its own process group, to
 * everything it started. A dev command usually runs under `sh -c`, so
 * signalling only the shell would leave the real server running.
 */
export function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (platform() !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Not a process group leader; fall back to the process itself.
    }
  }

  process.kill(pid, signal);
}

/** Only ESRCH means the process is gone; any other error (EPERM) means it may still be running. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether anything in the process group `pid` leads is still running. Only
 * ESRCH means the group is gone; any other error (EPERM) means it may exist.
 */
export function isGroupAlive(pid: number, kill: typeof process.kill = process.kill): boolean {
  try {
    kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Detached services lead their own process group; on Windows there are no groups. */
function isTreeAlive(pid: number): boolean {
  if (platform() === "win32") return isAlive(pid);
  return isGroupAlive(pid) || isAlive(pid);
}

function trySignal(pid: number, signal: NodeJS.Signals): void {
  try {
    signalProcessTree(pid, signal);
  } catch {
    // Process may have already exited
  }
}

/**
 * Stops a process lo1 did not spawn in this run, waiting for it and its
 * children to exit so its port is free again, and killing whatever is left
 * of the group if it outlasts the timeout.
 */
export async function stopProcessTree(pid: number, timeoutMs: number): Promise<void> {
  trySignal(pid, "SIGTERM");
  if (await waitForTreeExit(pid, timeoutMs)) return;

  trySignal(pid, "SIGKILL");
  // SIGKILL can't be ignored, but the kernel may take a moment to release the
  // tree; wait so a restart doesn't start while the old process holds its port.
  await waitForTreeExit(pid, KILL_WAIT_MS);
}

const KILL_WAIT_MS = 2000;

/** Polls until the process tree is gone; false if it outlasts `timeoutMs`. */
async function waitForTreeExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isTreeAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}
