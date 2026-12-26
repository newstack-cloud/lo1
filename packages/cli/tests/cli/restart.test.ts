import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { assertCanRestart, loadNeededPlugins } from "../../src/cli/commands/restart";
import { removeState, writeState } from "../../src/orchestrator/state";
import type { WorkspaceState } from "../../src/orchestrator/types";

const PLUGIN = `export default () => ({
  api: 1,
  plan: () => ({ run: { kind: "process", command: "run" } }),
  config: {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        value.size === "big" ? { issues: [{ message: "Expected a number" }] } : { value: { size: 1 } },
    },
  },
});`;

const makeService = (service: Partial<ServiceConfig>): ServiceConfig => ({
  type: "box",
  path: ".",
  mode: "dev",
  dependsOn: [],
  initTask: false,
  ...service,
});

const config: WorkspaceConfig = {
  version: "1",
  name: "shop",
  plugins: { box: "./box.mjs", other: "@acme/not-installed" },
  services: {
    db: makeService({}),
    broken: makeService({ plugin: { size: "big" } }),
    other: makeService({ type: "other" }),
    api: makeService({ type: "service", command: "serve" }),
  },
};

describe("loadNeededPlugins", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-restart-")));
    await writeFile(join(dir, "box.mjs"), PLUGIN);
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("should load the plugins and check the settings of the named services only", async () => {
    const loaded = await loadNeededPlugins(["db"], config, dir, () => {});

    expect([...loaded.plugins.keys()]).toEqual(["box"]);
    expect(loaded.config.services.db.plugin).toEqual({ size: 1 });
  });

  it("should refuse a named service whose settings are wrong", async () => {
    await expect(loadNeededPlugins(["broken"], config, dir, () => {})).rejects.toThrow(
      "services.broken.plugin: Expected a number",
    );
  });

  it("should load no plugins when only built-in services are named", async () => {
    const loaded = await loadNeededPlugins(["api"], config, dir, () => {});

    expect(loaded).toEqual({ config, plugins: new Map() });
  });

  it("should refuse a plugin declared under the named service's built-in type", async () => {
    const shadowed = { ...config, plugins: { service: "./box.mjs" } };

    await expect(loadNeededPlugins(["api"], shadowed, dir, () => {})).rejects.toThrow(
      "which is built into lo1",
    );
  });
});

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
