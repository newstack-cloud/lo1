import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCanRestart, restartServices } from "../../src/cli/commands/restart";
import { initLogDir } from "../../src/logs/writer";
import { readState, removeState, writeState } from "../../src/orchestrator/state";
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

describe("restartServices", () => {
  it("should use the addresses that plugins planned when the workspace started", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-restart-")));
    try {
      const command = `node -e "fs.writeFileSync('url', process.env.LO1_SERVICE_DB_URL)"`;
      const services = {
        db: { type: "box", path: "." },
        migrate: { type: "service", path: ".", command, initTask: true },
      };
      const plugins = { box: "./box.mjs" };
      await writeFile(
        join(dir, "lo1.yaml"),
        JSON.stringify({ version: "1", name: "shop", plugins, services }),
      );
      const state: WorkspaceState = {
        workspaceName: "shop",
        projectName: "lo1-shop",
        fileArgs: [],
        workspaceDir: dir,
        services: {},
        plannedServices: {
          db: { kind: "containers", ports: { main: { container: "db", port: 5432, hostPort: 15432 } } },
        },
      };
      await writeState(state, dir);
      await initLogDir(dir);

      await restartServices(["migrate"], dir, new AbortController().signal);

      expect(await readFile(join(dir, "url"), "utf-8")).toBe("http://localhost:15432");
      expect((await readState(dir))?.plannedServices).toEqual(state.plannedServices);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
