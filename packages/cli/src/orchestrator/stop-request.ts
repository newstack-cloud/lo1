import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createLog } from "../debug";
import { replaceFile } from "../files";
import type { LockPurpose, WhileHeld } from "./lock";

const debug = createLog("orchestrator:stop-request");

/** `token` says which command it's for, so that one left behind never stops a later command. */
type StopRequest = { token: string };

function requestPath(workspaceDir: string): string {
  return join(workspaceDir, ".lo1", "stop-request.json");
}

async function readRequest(workspaceDir: string): Promise<StopRequest | null> {
  try {
    return JSON.parse(await readFile(requestPath(workspaceDir), "utf-8")) as StopRequest;
  } catch {
    return null;
  }
}

async function removeRequest(workspaceDir: string): Promise<void> {
  await unlink(requestPath(workspaceDir)).catch(() => {});
}

type FollowOptions = {
  token: string;
  isHeld: () => Promise<boolean>;
  onStopRequest?: () => void;
  onLost?: () => void;
  requestPollMs?: number;
};

/**
 * Watches for requests to stop while a command holds the lock. Removing a request tells
 * `lo1 down` that it has been seen. This keeps watching while the command clears up, in case
 * `lo1 down` is run again.
 */
export function followStopRequests(
  workspaceDir: string,
  { token, isHeld, onStopRequest, onLost, requestPollMs = 200 }: FollowOptions,
): { stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const check = async () => {
    if (!(await isHeld())) {
      if (stopped) return;
      stopped = true;
      onLost?.();
      return;
    }
    const request = await readRequest(workspaceDir);
    if (stopped || request?.token !== token || !onStopRequest) return;
    await removeRequest(workspaceDir);
    onStopRequest();
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void check()
        .catch((err: unknown) => debug("checking for a request to stop failed: %s", err))
        .then(schedule);
    }, requestPollMs);
    timer.unref();
  };

  schedule();

  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

type AskOptions = {
  /** What the holder may be doing for it to be asked to stop. */
  purposes: LockPurpose[];
  /** Waits for a command that isn't asked to stop. */
  waitForOthers: WhileHeld;
  onWaiting: (message: string) => void;
  /** How long the holder has to react before this goes ahead without it. */
  reactMs?: number;
};

/**
 * Asks the command that holds the lock to stop, then waits for it to clear up. If it doesn't
 * react within `reactMs`, this takes the lock from it. That happens when it's frozen, such as
 * after Ctrl+Z in a macOS or Linux terminal, which suspends a program without ending it.
 * Commands whose purpose isn't in `purposes` are only waited for.
 */
export function askHolderToStop(
  workspaceDir: string,
  { purposes, waitForOthers, onWaiting, reactMs = 10_000 }: AskOptions,
): WhileHeld {
  let asked: { token: string; deadline: number; hasReacted: boolean } | undefined;

  return async (holder) => {
    const { pid, purpose, token } = holder;
    if (!token || !purpose || !purposes.includes(purpose)) return waitForOthers(holder);

    if (asked?.token !== token) {
      const request: StopRequest = { token };
      await replaceFile(requestPath(workspaceDir), JSON.stringify(request));
      asked = { token, deadline: Date.now() + reactMs, hasReacted: false };
      onWaiting(`Stopping lo1 ${purpose} (pid ${pid}), which is still running`);
      return "wait";
    }
    if (asked.hasReacted) return "wait";

    if ((await readRequest(workspaceDir))?.token !== token) {
      asked.hasReacted = true;
      onWaiting(`Waiting for lo1 ${purpose} (pid ${pid}) to clear up`);
      return "wait";
    }
    if (Date.now() < asked.deadline) return "wait";
    onWaiting(`lo1 ${purpose} (pid ${pid}) isn't responding, so going ahead without it`);
    // The request stays, as removing it would tell another `lo1 down` that the holder had reacted.
    return "take over";
  };
}
