import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmod, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findRunStatus, writeState, readState, removeState } from "../../src/orchestrator/state";
import type { WorkspaceState } from "../../src/orchestrator/types";

const sampleState: WorkspaceState = {
  workspaceName: "my-platform",
  projectName: "lo1-my-platform",
  fileArgs: [".lo1/docker-compose.yml"],
  workspaceDir: "/workspace",
  services: { "users-api": { runner: "process", pid: 50392 } },
};

describe("state", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-state-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("writeState", () => {
    it("should create .lo1/state.json with serialized state", async () => {
      await writeState(sampleState, dir);

      const raw = await readFile(join(dir, ".lo1", "state.json"), "utf-8");
      const parsed = JSON.parse(raw) as WorkspaceState;

      expect(parsed.workspaceName).toBe("my-platform");
      expect(parsed.projectName).toBe("lo1-my-platform");
      expect(parsed.services).toEqual({ "users-api": { runner: "process", pid: 50392 } });
    });

    it("should create .lo1 directory if it does not exist", async () => {
      await writeState(sampleState, dir);

      const raw = await readFile(join(dir, ".lo1", "state.json"), "utf-8");
      expect(raw).toBeTruthy();
    });

    it("should replace the file in one step, so that nothing reads it half written", async () => {
      await writeState(sampleState, dir);
      const reader = await open(join(dir, ".lo1", "state.json"));
      try {
        await writeState({ ...sampleState, workspaceName: "renamed" }, dir);

        // Writing into the same file would have changed what this reader sees.
        expect(JSON.parse(await reader.readFile("utf-8"))).toEqual(sampleState);
        expect((await readState(dir))?.workspaceName).toBe("renamed");
        expect(await readdir(join(dir, ".lo1"))).toEqual(["state.json"]);
      } finally {
        await reader.close();
      }
    });
  });

  describe("findRunStatus", () => {
    beforeEach(async () => {
      await writeState({ ...sampleState, runId: "this-run" }, dir);
      await writeFile(join(dir, ".lo1", "compose.generated.yaml"), "services: {}");
    });

    it("should not call a run stopped because its state can't be read", async () => {
      await chmod(join(dir, ".lo1", "state.json"), 0o000);

      expect(await findRunStatus(dir, "this-run")).toBe("current");
    });

    it("should call a run stopped once its state has gone", async () => {
      await removeState(dir);

      expect(await findRunStatus(dir, "this-run")).toBe("stopped");
    });
  });

  describe("readState", () => {
    // Stands in for Windows, where a file can't be read at the moment it's being replaced.
    it("should try again when the file can't be read for a moment", async () => {
      await writeState(sampleState, dir);
      const file = join(dir, ".lo1", "state.json");
      await chmod(file, 0o000);

      const reading = readState(dir);
      await Bun.sleep(10);
      await chmod(file, 0o600);

      expect(await reading).toEqual(sampleState);
    });

    it("should return parsed state when file exists", async () => {
      await writeState(sampleState, dir);

      const result = await readState(dir);

      expect(result).not.toBeNull();
      expect(result!.workspaceName).toBe("my-platform");
      expect(result!.fileArgs).toEqual([".lo1/docker-compose.yml"]);
      expect(result!.services).toEqual({ "users-api": { runner: "process", pid: 50392 } });
    });

    it("should return null when file does not exist", async () => {
      const result = await readState(dir);

      expect(result).toBeNull();
    });
  });

  describe("removeState", () => {
    it("should delete the state file", async () => {
      await writeState(sampleState, dir);
      await removeState(dir);

      const result = await readState(dir);
      expect(result).toBeNull();
    });

    it("should not throw when file does not exist", async () => {
      await expect(removeState(dir)).resolves.toBeUndefined();
    });
  });
});
