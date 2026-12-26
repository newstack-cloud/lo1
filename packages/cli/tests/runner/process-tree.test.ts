import { describe, expect, it, mock, spyOn } from "bun:test";
import { platform } from "node:os";
import { startProcess } from "../../src/runner/process";
import { isGroupAlive, isTreeAlive, stopProcessTree } from "../../src/runner/process-tree";

describe("isGroupAlive", () => {
  const killThrowing = (code: string) =>
    (() => {
      throw Object.assign(new Error(code), { code });
    }) as unknown as typeof process.kill;

  it("probes the whole group, not just its leader", () => {
    const kill = mock(() => true) as unknown as typeof process.kill;

    expect(isGroupAlive(42, kill)).toBe(true);
    expect(kill).toHaveBeenCalledWith(-42, 0);
  });

  it("treats only ESRCH as the group being gone", () => {
    expect(isGroupAlive(42, killThrowing("ESRCH"))).toBe(false);
    expect(isGroupAlive(42, killThrowing("EPERM"))).toBe(true);
  });
});

describe("stopProcessTree", () => {
  // Above the highest pid on Linux, so nothing has it.
  const NO_PROCESS = 99_999_999;

  it.skipIf(platform() === "win32")(
    "should kill a process that ignores SIGTERM on time, whatever happens to the clock",
    async () => {
      const ready = Promise.withResolvers<void>();
      const handle = startProcess({
        serviceName: "api",
        command: "trap '' TERM; echo ready; while true; do sleep 0.1; done",
        cwd: process.cwd(),
        env: {},
        onOutput: () => ready.resolve(),
      });
      await ready.promise;
      const stoppedClock = spyOn(Date, "now").mockReturnValue(0);
      try {
        await stopProcessTree(handle.pid!, 200);

        expect(isTreeAlive(handle.pid!)).toBe(false);
      } finally {
        stoppedClock.mockRestore();
        await handle.stop(0);
      }
    },
  );

  it("should have Windows stop the process and everything it started", async () => {
    const exec = mock(async () => {});

    await stopProcessTree(NO_PROCESS, 100, { os: "win32", exec });

    expect(exec.mock.calls as unknown[]).toEqual([
      ["taskkill", ["/pid", String(NO_PROCESS), "/t", "/f"]],
    ]);
  });

  it("should not fail on Windows when the process has already exited", async () => {
    const exec = () => Promise.reject(new Error("process not found"));

    await expect(stopProcessTree(NO_PROCESS, 100, { os: "win32", exec })).resolves.toBeUndefined();
  });
});
