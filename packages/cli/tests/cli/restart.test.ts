import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCanRestart } from "../../src/cli/commands/restart";
import { removeState, writeState } from "../../src/orchestrator/state";
import type { WorkspaceState } from "../../src/orchestrator/types";

describe("assertCanRestart", () => {
  const { signal } = new AbortController();
  let dir: string;
  let state: WorkspaceState;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-restart-"));
    state = {
      workspaceName: "shop",
      projectName: "lo1-restart-test",
      fileArgs: [],
      workspaceDir: dir,
      services: { api: { runner: "process", pid: 100 } },
    };
    await writeState(state, dir);
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("should accept a run that hasn't changed", async () => {
    await expect(assertCanRestart(state, dir, signal)).resolves.toBeUndefined();
  });

  it("should refuse when lo1 up has replaced the run", async () => {
    await writeState({ ...state, services: { api: { runner: "process", pid: 200 } } }, dir);

    await expect(assertCanRestart(state, dir, signal)).rejects.toThrow(
      "Another lo1 command changed this workspace",
    );
  });

  it("should refuse when lo1 down has stopped the run", async () => {
    await removeState(dir);

    await expect(assertCanRestart(state, dir, signal)).rejects.toThrow("No running workspace");
  });

  it("should refuse once interrupted", async () => {
    await expect(assertCanRestart(state, dir, AbortSignal.abort())).rejects.toThrow(
      "Restart interrupted",
    );
  });
});
