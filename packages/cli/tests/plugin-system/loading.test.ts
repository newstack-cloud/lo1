import { afterEach, describe, expect, it } from "bun:test";
import type { Plugin, PluginService } from "@lo1/sdk";
import { createWorkspace, fixturePlan, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace | undefined;
afterEach(() => workspace?.remove());

describe("loading plugins", () => {
  it("should load a plugin from the workspace's node_modules", async () => {
    workspace = await createWorkspace({
      plugins: { crate: "@acme/lo1-plugin-crate" },
      services: { db: { type: "crate", path: "." } },
      files: {
        "node_modules/@acme/lo1-plugin-crate/package.json": JSON.stringify({
          name: "@acme/lo1-plugin-crate",
          version: "1.0.0",
          type: "module",
          // As in @lo1/sdk. `require.resolve` can't find a package with only an `import` entry.
          exports: { ".": { import: "./index.js" } },
        }),
        "node_modules/@acme/lo1-plugin-crate/index.js": `export default () => ({
          api: 1,
          plan: () => ({ run: { kind: "containers", containers: { main: { image: "crate:1" } } } }),
        });`,
      },
    });

    const started = await workspace.up({ withoutRunning: true });

    expect([...started.plugins.keys()]).toContain("crate");
  });

  it("should load a workspace's own plugin from a TypeScript file", async () => {
    workspace = await createWorkspace({
      plugins: { crate: "./plugins/crate.ts" },
      services: { db: { type: "crate", path: "." } },
      files: {
        "plugins/crate.ts": `import type { PluginFactory } from "@lo1/sdk";
          import { image } from "./image.ts";
          const createPlugin: PluginFactory = () => ({
            api: 1,
            plan: () => ({ run: { kind: "containers", containers: { main: { image } } } }),
          });
          export default createPlugin;`,
        "plugins/image.ts": `export const image: string = "crate:1";`,
      },
    });

    const started = await workspace.up({ withoutRunning: true });

    expect([...started.plugins.keys()]).toContain("crate");
  });

  it("should name the plugin and give the reason when its factory throws", async () => {
    workspace = await createWorkspace({
      factory: () => {
        throw new Error("no licence file");
      },
      services: { db: { type: "box", path: "." } },
    });

    await expect(workspace.up({ withoutRunning: true })).rejects.toThrow(
      mentions("./plugins/box.mjs", "no licence file"),
    );
  });
});

/** Validates asynchronously, as a Standard Schema may. */
const databasesSchema: Plugin["config"] = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: async (value) => {
      const { databases = ["main"] } = value as { databases?: unknown };
      return Array.isArray(databases)
        ? { value: { databases } }
        : { issues: [{ message: "Expected a list", path: ["databases"] }] };
    },
  },
};

/** Runs a workspace with one service, and returns what its plugin's `plan` was given. */
async function planService(service: Record<string, unknown>, files?: Record<string, string>) {
  const planned: PluginService[] = [];
  workspace = await createWorkspace({
    files,
    plugin: {
      config: databasesSchema,
      plan: (given) => {
        planned.push(given);
        return fixturePlan();
      },
    },
    services: { db: { type: "box", ...service } },
  });
  await workspace.up({ withoutRunning: true });
  return planned;
}

describe("a plugin's settings", () => {
  it("should report settings that fail the plugin's schema, with the service and field", async () => {
    await expect(planService({ path: ".", plugin: { databases: "shop" } })).rejects.toThrow(
      mentions("db", "databases", "Expected a list"),
    );

    expect(workspace?.journal).toEqual([]);
  });

  it("should start the workspace with the settings the plugin's schema returns", async () => {
    workspace = await createWorkspace({
      plugin: { config: databasesSchema, plan: () => fixturePlan() },
      services: { db: { type: "box" } },
    });

    const started = await workspace.up({ withoutRunning: true });

    expect(started.config.services.db.plugin).toEqual({ databases: ["main"] });
  });
});

describe.skip("the settings a plugin gets (skipped until lo1 calls plan)", () => {
  it("should give the plugin the settings its schema returns, with defaults filled in", async () => {
    const [service] = await planService({ path: "." });

    expect(service.config).toEqual({ databases: ["main"] });
  });

  it.each([
    ["an object", `export default { databases: ["shop"] };`],
    ["an async function", `export default async () => ({ databases: ["shop"] });`],
  ])("should read settings from a module that exports %s", async (_case, source) => {
    const [service] = await planService(
      { path: ".", plugin: "./db.config.ts" },
      { "db.config.ts": source },
    );

    expect(service.config).toEqual({ databases: ["shop"] });
  });

  it("should use the workspace's root for a service with no path", async () => {
    const [service] = await planService({});

    expect(service.path).toBe(service.workspace.dir);
    expect(service.path).toBe(workspace!.dir);
  });
});
