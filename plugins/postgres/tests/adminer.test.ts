import { describe, expect, it } from "bun:test";
import type {
  ContainerRun,
  Logger,
  PluginContext,
  PluginService,
  PrepareContext,
  Viewpoint,
} from "@lo1/sdk";
import createPlugin from "../src/index";
import { settingsSchema, type Settings } from "../src/settings";

const fromHost: Viewpoint = {
  address: (port = "main") => ({ host: "localhost", port: port === "adminer" ? 9000 : 5432 }),
  resolve: (text) => text,
};

async function plan(settings: object) {
  const service: PluginService<Settings> = {
    name: "db",
    path: "/work/shop",
    workspace: { name: "shop", dir: "/work/shop" },
    config: settingsSchema.parse(settings),
  };
  const plugin = await createPlugin({} as PluginContext);
  const { run, outputs } = await plugin.plan(service);
  return { plugin, service, run: run as ContainerRun, outputs: outputs!(fromHost) };
}

/** The steps that lo1 runs once Postgres is healthy, and what the plugin prints. */
async function prepare(settings: object): Promise<string[]> {
  const { plugin, service, outputs } = await plan(settings);
  const printed: string[] = [];
  await plugin.prepare?.({
    ...service,
    outputs,
    step: async (title, run) => {
      await run();
      printed.push(title);
    },
    exec: async () => ({ stdout: "1", stderr: "" }),
    logger: { info: (message) => void printed.push(message) } as Partial<Logger> as Logger,
  } as Partial<PrepareContext<Settings>> as PrepareContext<Settings>);
  return printed;
}

describe("Adminer beside a Postgres service", () => {
  it("should run once Postgres is healthy, on the port from the settings", async () => {
    const { run } = await plan({ adminer: { hostPort: 9000 } });

    expect(run.containers.adminer).toEqual({
      image: "adminer:5",
      depends_on: { main: { condition: "service_healthy" } },
    });
    expect(run.ports).toEqual({
      main: { port: 5432, hostPort: undefined },
      adminer: { container: "adminer", port: 8080, hostPort: 9000 },
    });
  });

  it("should not run, or have a link, unless it's turned on", async () => {
    const { run, outputs } = await plan({});

    expect(Object.keys(run.containers)).toEqual(["main"]);
    expect(Object.keys(run.ports!)).toEqual(["main"]);
    expect(outputs).not.toHaveProperty("adminerUrl");
    expect(await prepare({})).toEqual(["create database shop"]);
  });

  it("should have a link that fills in the server, user and database", async () => {
    const { outputs } = await plan({ adminer: true, user: "app user&" });

    expect(outputs.adminerUrl).toBe("http://localhost:9000/?pgsql=db&username=app+user%26&db=shop");
  });

  it("should leave the database out of the link when there are several", async () => {
    const { outputs } = await plan({ adminer: true, databases: ["shop", "audit"] });

    expect(outputs.adminerUrl).toBe("http://localhost:9000/?pgsql=db&username=postgres");
  });

  it("should print the link once the databases are there", async () => {
    expect(await prepare({ adminer: true })).toEqual([
      "create database shop",
      "Browse db with Adminer: http://localhost:9000/?pgsql=db&username=postgres&db=shop",
    ]);
  });
});
