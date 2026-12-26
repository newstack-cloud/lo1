import { describe, expect, it, mock } from "bun:test";
import { isGroupAlive } from "../../src/runner/process-tree";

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
