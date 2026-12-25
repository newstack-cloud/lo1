import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, ServiceConfig, StandardSchemaV1, WorkspaceConfig } from "@lo1/sdk";
import { ConfigError } from "../../src/config/loader";
import { resolvePluginSettings } from "../../src/plugin/settings";

type Validate = StandardSchemaV1["~standard"]["validate"];

const makePlugin = (validate?: Validate): Plugin => ({
  api: 1,
  plan: () => ({ run: { kind: "process", command: "run" } }),
  ...(validate && { config: { "~standard": { version: 1, vendor: "test", validate } } }),
});

/** Needs a list of databases, and fills one in when there's none. */
const needsDatabases: Validate = (value) => {
  const { databases = ["main"] } = value as { databases?: unknown };
  return Array.isArray(databases)
    ? { value: { databases } }
    : { issues: [{ message: "Expected a list", path: ["databases"] }] };
};

const makeService = (service: Partial<ServiceConfig> = {}): ServiceConfig => ({
  type: "postgres",
  path: ".",
  mode: "dev",
  dependsOn: [],
  initTask: false,
  ...service,
});

const makeConfig = (services: Record<string, ServiceConfig>): WorkspaceConfig => ({
  version: "1",
  name: "shop",
  services,
});

let dir: string;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-plugin-settings-")));
  const files = {
    "object.ts": `export default { databases: ["shop"] as string[] };`,
    "function.ts": `export default async () => ({ databases: ["shop"] });`,
    "invalid.ts": `export default { databases: "shop" };`,
    "list.ts": `export default ["shop"];`,
    "null.ts": `export default null;`,
    "no-return.ts": `export default () => { ({ databases: ["shop"] }); };`,
    "named.ts": `export const databases = ["shop"];`,
    "throws.ts": `export default () => { throw new Error("no tenants file"); };`,
  };
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
});

afterAll(() => rm(dir, { recursive: true, force: true }));

/** Resolves the settings of one service, `db`. */
async function resolveDb(plugin: ServiceConfig["plugin"], validate?: Validate) {
  const config = makeConfig({ db: makeService({ plugin }) });
  const plugins = new Map([["postgres", makePlugin(validate)]]);
  return (await resolvePluginSettings(config, plugins, dir)).services.db.plugin;
}

describe("resolvePluginSettings", () => {
  it("should fill in the schema's defaults when there are no settings", async () => {
    expect(await resolveDb(undefined, needsDatabases)).toEqual({ databases: ["main"] });
  });

  it("should wait for a schema that validates asynchronously", async () => {
    const validate: Validate = async (value) => needsDatabases(value);

    expect(await resolveDb({}, validate)).toEqual({ databases: ["main"] });
  });

  it("should leave settings as written when the plugin has no schema", async () => {
    expect(await resolveDb({ url: "${{ api.url }}" })).toEqual({ url: "${{ api.url }}" });
  });

  it.each([
    ["an object", "./object.ts"],
    ["an async function, by a path with no ./", "function.ts"],
  ])("should read settings from a module that exports %s", async (_case, file) => {
    expect(await resolveDb(file, needsDatabases)).toEqual({ databases: ["shop"] });
  });

  it("should report settings from a module that fail the schema", async () => {
    await expect(resolveDb("./invalid.ts", needsDatabases)).rejects.toThrow(
      "services.db.plugin.databases: Expected a list",
    );
  });

  it.each([
    ["./missing.ts", "Couldn't read ./missing.ts"],
    ["./named.ts", "no default export"],
    ["./list.ts", "has to be an object"],
    ["./null.ts", "has to be an object"],
    ["./no-return.ts", "has to be an object"],
    ["./throws.ts", "no tenants file"],
  ])("should name the service and the problem when %s can't be used", async (file, problem) => {
    const error = await resolveDb(file).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).toContain("services.db.plugin: ");
    expect(String(error)).toContain(problem);
  });

  it("should report every service's problems at once", async () => {
    const validate: Validate = () => ({
      issues: [{ message: "Expected a list", path: ["databases"] }],
    });
    const config = makeConfig({ orders: makeService(), users: makeService() });

    const resolving = resolvePluginSettings(
      config,
      new Map([["postgres", makePlugin(validate)]]),
      dir,
    );

    await expect(resolving).rejects.toThrow(
      "Invalid plugin settings:\n" +
        "  - services.orders.plugin.databases: Expected a list\n" +
        "  - services.users.plugin.databases: Expected a list",
    );
  });

  it("should name the field when the schema's path holds its keys in objects", async () => {
    const validate: Validate = () => ({
      issues: [{ message: "Expected text", path: [{ key: "databases" }, 0] }],
    });

    await expect(resolveDb({}, validate)).rejects.toThrow(
      "services.db.plugin.databases.0: Expected text",
    );
  });

  it("should refuse settings that the schema rejects without a reason", async () => {
    await expect(resolveDb({}, () => ({ issues: [] }))).rejects.toThrow(
      "services.db.plugin: The plugin refused these settings",
    );
  });

  it("should name the service and plugin when the schema throws", async () => {
    const validate: Validate = () => {
      throw new Error("no connection");
    };

    await expect(resolveDb({}, validate)).rejects.toThrow(
      `services.db.plugin: The "postgres" plugin couldn't check these settings: no connection`,
    );
  });

  it("should not check services that are skipped, not named or not a plugin's", async () => {
    const plugin = { databases: "not a list" };
    const config = makeConfig({
      db: makeService({ plugin: { databases: ["shop"] } }),
      skipped: makeService({ plugin, mode: "skip" }),
      other: makeService({ plugin }),
      api: makeService({ plugin, type: "service" }),
    });
    const plugins = new Map([["postgres", makePlugin(needsDatabases)]]);

    const resolved = await resolvePluginSettings(config, plugins, dir, ["db", "skipped", "api"]);

    expect(resolved).toEqual(config);
  });
});
