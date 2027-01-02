import { describe, expect, it } from "bun:test";
import type { ExecOptions, PluginContext, PrepareContext } from "@lo1/sdk";
import createPlugin from "../src/index";
import { settingsSchema, type Settings } from "../src/settings";

type Call = { database: string; name: string; sql: string; argv: string[] };

/** `answer` stands in for `psql`, and returns what it prints. By default, it finds nothing. */
async function prepare(settings: object, answer: (call: Call) => string = () => "") {
  const calls: Call[] = [];
  const steps: string[] = [];

  const context = {
    name: "db",
    path: "/work/shop",
    workspace: { name: "shop", dir: "/work/shop" },
    config: settingsSchema.parse(settings),
    outputs: {},
    step: async (title, run) => {
      steps.push(`${title}: ${await run()}`);
    },
    exec: async (container: string, argv: string[], { input = "" }: ExecOptions = {}) => {
      expect([container, argv[0]]).toEqual(["main", "psql"]);
      const valueOf = (flag: string) => argv[argv.indexOf(flag) + 1];
      const call = { database: valueOf("-d"), name: argv.at(-1)!, sql: input, argv };
      calls.push(call);
      return { stdout: answer(call), stderr: "" };
    },
  } as Partial<PrepareContext<Settings>> as PrepareContext<Settings>;

  const plugin = await createPlugin({} as PluginContext);
  await plugin.prepare?.(context);

  return { calls, steps };
}

describe("creating a Postgres service's databases", () => {
  it("should create one named after the workspace when none are listed", async () => {
    const { calls, steps } = await prepare({});

    expect(calls).toMatchObject([
      {
        database: "postgres",
        name: "name=shop",
        sql: "SELECT 1 FROM pg_database WHERE datname = :'name';",
      },
      {
        database: "postgres",
        name: "name=shop",
        sql: 'CREATE DATABASE :"name" TEMPLATE template0;',
      },
    ]);
    expect(steps).toEqual(["create database shop: done"]);
  });

  it("should create each database, and each extension in all of them", async () => {
    const { calls, steps } = await prepare({
      databases: ["shop", "audit"],
      extensions: ["vector"],
    });

    const created = calls.filter(({ sql }) => sql.startsWith("CREATE"));
    expect(created).toMatchObject([
      { database: "postgres", name: "name=shop" },
      { database: "shop", name: "name=vector" },
      { database: "postgres", name: "name=audit" },
      { database: "audit", name: "name=vector" },
    ]);
    expect(created[1].sql).toBe('CREATE EXTENSION :"name" CASCADE;');
    expect(steps).toEqual([
      "create database shop: done",
      "create extension vector (shop): done",
      "create database audit: done",
      "create extension vector (audit): done",
    ]);
  });

  it("should report what was there already as unchanged", async () => {
    const { calls, steps } = await prepare({ extensions: ["vector"] }, () => "1\n");

    // It looks for each one where it would create it, and creates nothing.
    expect(calls).toMatchObject([
      {
        database: "postgres",
        name: "name=shop",
        sql: expect.stringMatching(/^SELECT .* datname = :'name'/),
      },
      {
        database: "shop",
        name: "name=vector",
        sql: expect.stringMatching(/^SELECT .* extname = :'name'/),
      },
    ]);
    expect(steps).toEqual([
      "create database shop: unchanged",
      "create extension vector (shop): unchanged",
    ]);
  });

  it.each([
    ["Postgres 15 and later", 'ERROR:  extension "vector" is not available'],
    [
      "Postgres 14 and older",
      'ERROR:  could not open extension control file "/extension/vector.control": No such file',
    ],
  ])("should say to change the image when it lacks an extension, on %s", async (_, message) => {
    const fail = ({ sql }: Call) => {
      if (!sql.startsWith("CREATE EXTENSION")) return "";
      throw new Error(message);
    };

    await expect(prepare({ extensions: ["vector"] }, fail)).rejects.toThrow(
      'The image postgres:18 doesn\'t include the extension "vector", or one that it needs. ' +
        "Set image to one that does",
    );
  });

  it("should connect as the user from the settings, and fail if the SQL does", async () => {
    const { calls } = await prepare({ user: "app" });

    const command = "psql -h 127.0.0.1 -U app -d postgres --no-psqlrc -qtA -v ON_ERROR_STOP=1";
    expect(calls).toHaveLength(2);
    for (const { argv } of calls) {
      expect(argv).toEqual([...command.split(" "), "-v", "name=shop"]);
    }
  });

  it("should pass on any other error as it is", async () => {
    const fail = ({ sql }: Call) => {
      if (!sql.startsWith("CREATE EXTENSION")) return "";
      throw new Error("permission denied");
    };

    await expect(prepare({ extensions: ["vector"] }, fail)).rejects.toThrow("permission denied");
  });
});
