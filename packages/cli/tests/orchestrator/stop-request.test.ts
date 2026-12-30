import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireWorkspaceLock,
  lockPath,
  waitForHolder,
  type LockPurpose,
  type WorkspaceLockOptions,
} from "../../src/orchestrator/lock";
import { askHolderToStop } from "../../src/orchestrator/stop-request";

describe("askHolderToStop", () => {
  let dir: string;
  let messages: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-stop-request-"));
    messages = [];
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const requestFile = () => join(dir, ".lo1", "stop-request.json");
  const hold = (purpose: LockPurpose, options: Partial<WorkspaceLockOptions> = {}) =>
    acquireWorkspaceLock(dir, { purpose, ...options });
  const takeAsDown = ({ reactMs = 5000, waitMs = 5000 } = {}) =>
    acquireWorkspaceLock(dir, {
      purpose: "down",
      pollMs: 5,
      whileHeld: askHolderToStop(dir, {
        purposes: ["up", "restart"],
        waitForOthers: waitForHolder({ timeoutMs: waitMs }),
        reactMs,
        onWaiting: (message) => messages.push(message),
      }),
    });

  it("should tell the holder to stop, and wait until it has cleared up", async () => {
    const order: string[] = [];
    const holder = await hold("up", {
      onStopRequest: () => {
        order.push("asked to stop");
        // Longer than it had to react in, which no longer matters once it has.
        setTimeout(() => {
          order.push("cleared up");
          void holder.release();
        }, 600);
      },
    });

    const lock = await takeAsDown({ reactMs: 500 });
    order.push("down has the lock");
    await lock.release();

    expect(order).toEqual(["asked to stop", "cleared up", "down has the lock"]);
    expect(messages).toEqual([
      `Stopping lo1 up (pid ${process.pid}), which is still running`,
      `Waiting for lo1 up (pid ${process.pid}) to clear up`,
    ]);
  });

  it("should go ahead without a holder that doesn't react, which then finds out", async () => {
    const lost = Promise.withResolvers<void>();
    // With no onStopRequest, the holder never reacts, as when it's suspended.
    const holder = await hold("up", { onLost: lost.resolve });

    const lock = await takeAsDown({ reactMs: 50 });
    const taken = await readFile(lockPath(dir), "utf-8");
    await lost.promise;
    await holder.release();

    // The old holder must not remove the lock that now belongs to another command.
    expect(await readFile(lockPath(dir), "utf-8")).toBe(taken);
    expect(messages.at(-1)).toContain("isn't responding, so going ahead without it");
    await lock.release();
  });

  it("should not mistake another lo1 down going ahead for a reaction", async () => {
    const holder = { pid: process.pid, purpose: "up" as const, token: "suspended" };
    await mkdir(join(dir, ".lo1"));
    const ask = () =>
      askHolderToStop(dir, {
        purposes: ["up"],
        waitForOthers: async () => "wait",
        onWaiting: () => {},
        reactMs: 20,
      });
    const [first, second] = [ask(), ask()];
    await first(holder);
    await second(holder);
    await new Promise((r) => setTimeout(r, 30));

    expect(await first(holder)).toBe("take over");
    // The first is killed here, before it has the lock.
    expect(await second(holder)).toBe("take over");
  });

  it("should never ask another lo1 down to stop", async () => {
    const onStopRequest = mock(() => {});
    const holder = await hold("down", { onStopRequest });

    await expect(takeAsDown({ reactMs: 10, waitMs: 400 })).rejects.toThrow("Another lo1 command");

    expect(onStopRequest).not.toHaveBeenCalled();
    await holder.release();
  });

  it("should not stop a command that a leftover request wasn't for", async () => {
    const onStopRequest = mock(() => {});
    const holder = await hold("up", { onStopRequest });
    await writeFile(requestFile(), JSON.stringify({ token: "an-earlier-command" }));

    await new Promise((r) => setTimeout(r, 500));

    expect(onStopRequest).not.toHaveBeenCalled();
    await holder.release();
  });
});
