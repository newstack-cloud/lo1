import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerRun, PluginContext, PluginService, Viewpoint } from "@lo1/sdk";
import createPlugin from "../src/index";
import { settingsSchema, type Settings } from "../src/settings";

type ServiceOptions = Partial<Omit<PluginService, "config">> & { settings?: object };

type StartOptions = { settings?: object; version?: string };

async function plan({ settings = {}, ...overrides }: ServiceOptions = {}) {
  const service: PluginService<Settings> = {
    name: "db",
    path: "/work/shop",
    workspace: { name: "shop", dir: "/work/shop" },
    config: settingsSchema.parse(settings),
    ...overrides,
  };
  const plugin = await createPlugin({} as PluginContext);
  const planned = await plugin.plan(service);
  const run = planned.run as ContainerRun;
  return { ...planned, run, main: run.containers.main };
}

function viewFrom(host: string, port: number): Viewpoint {
  return { address: () => ({ host, port }), resolve: (text) => text };
}

describe("what the Postgres plugin runs", () => {
  it("should run the image from the settings", async () => {
    const { main } = await plan({ settings: { image: "pgvector/pgvector:pg18" } });

    expect(main.image).toBe("pgvector/pgvector:pg18");
  });

  it("should start Postgres with the parameters from the settings", async () => {
    const { main } = await plan({ settings: { parameters: { max_connections: 200, jit: false } } });

    expect(main.command).toEqual(["postgres", "-c", "max_connections=200", "-c", "jit=false"]);
  });

  it("should keep the data in one volume, whichever path the image declares", async () => {
    const { main } = await plan();

    expect(main.mounts).toEqual([
      { volume: "data", target: "/var/lib/postgresql" },
      { volume: "data", target: "/var/lib/postgresql/data" },
    ]);
    expect(main.environment?.PGDATA).toBe("/var/lib/postgresql/data/pgdata");
  });

  it("should keep the data in memory when persist is false", async () => {
    const { main } = await plan({ settings: { persist: false } });

    expect(main.mounts).toEqual([
      { inMemory: true, target: "/var/lib/postgresql" },
      { inMemory: true, target: "/var/lib/postgresql/data" },
    ]);
  });

  it("should be healthy only once Postgres answers a query over the network", async () => {
    const { main } = await plan({ settings: { user: "app" } });

    const query = ["psql", "-h", "127.0.0.1", "-U", "app", "-d", "postgres", "-c", "SELECT 1"];
    expect(main.healthcheck?.test).toEqual(["CMD", ...query]);
  });

  it("should publish hostPort, and always listen on 5432 in the container", async () => {
    const { run } = await plan({ port: 5432, hostPort: 54329 });

    expect(run.ports).toEqual({ main: { port: 5432, hostPort: 54329 } });
  });

  it("should refuse another port, and say what to set instead", async () => {
    await expect(plan({ port: 5433 })).rejects.toThrow(
      "port can only be 5432. Set hostPort to change the port on your machine",
    );
  });
});

describe("the database for a workspace that doesn't list any", () => {
  it.each([
    ["shop", "shop"],
    ["my-shop_2", "my-shop_2"],
    ["My Shop/é", "My_Shop__"],
    ["a".repeat(70), "a".repeat(63)],
  ])("should name the database of workspace %p %p", async (name, database) => {
    const { outputs } = await plan({ workspace: { name, dir: "/work" } });

    expect(outputs?.(viewFrom("localhost", 5432)).database).toBe(database);
  });

  it("should refuse a workspace with the name of Postgres's own database", async () => {
    const workspace = { name: "template0", dir: "/work" };

    await expect(plan({ workspace })).rejects.toThrow(
      'Postgres has a database of its own called "template0", like this workspace. ' +
        "Set databases to choose another name",
    );
    await expect(plan({ workspace, settings: { databases: ["shop"] } })).resolves.toBeDefined();
  });
});

describe("what the Postgres plugin gives to other services", () => {
  it("should give each way to connect, with the address that works from there", async () => {
    const { main, outputs, scheme } = await plan();

    expect(outputs?.(viewFrom("localhost", 54329))).toEqual({
      url: "postgresql://postgres:postgres@localhost:54329/shop",
      host: "localhost",
      port: "54329",
      user: "postgres",
      password: "postgres",
      database: "shop",
      "urls.shop": "postgresql://postgres:postgres@localhost:54329/shop",
    });
    expect(outputs?.(viewFrom("db", 5432))).toMatchObject({
      url: "postgresql://postgres:postgres@db:5432/shop",
      host: "db",
    });
    expect(scheme).toBe("postgresql");
    expect(main.environment).toMatchObject({
      POSTGRES_USER: "postgres",
      POSTGRES_PASSWORD: "postgres",
      POSTGRES_DB: "postgres",
    });
  });

  it("should give the same when one database is listed as when none is", async () => {
    const listed = await plan({ settings: { databases: ["shop"] } });
    const unlisted = await plan();
    const from = viewFrom("db", 5432);

    expect(listed.outputs?.(from)).toEqual(unlisted.outputs!(from));
    expect(listed.dependentEnv?.(from)).toEqual(unlisted.dependentEnv!(from));
  });

  it("should only give a URL for each database when there are several", async () => {
    const { outputs, dependentEnv } = await plan({ settings: { databases: ["shop", "audit"] } });
    const from = viewFrom("db", 5432);

    expect(outputs?.(from)).toMatchObject({
      url: undefined,
      database: undefined,
      "urls.shop": "postgresql://postgres:postgres@db:5432/shop",
      "urls.audit": "postgresql://postgres:postgres@db:5432/audit",
    });
    expect(dependentEnv?.(from)).toEqual({ DATABASE_URL: undefined });
  });

  it("should use the user and password from the settings, escaped in the URL", async () => {
    const { main, outputs } = await plan({ settings: { user: "app user", password: "p@ss/1:$" } });

    expect(main.environment).toMatchObject({
      POSTGRES_USER: "app user",
      POSTGRES_PASSWORD: "p@ss/1:$",
    });
    expect(outputs?.(viewFrom("db", 5432))).toMatchObject({
      url: "postgresql://app%20user:p%40ss%2F1%3A%24@db:5432/shop",
      user: "app user",
      password: "p@ss/1:$",
    });
  });

  it("should set DATABASE_URL for the services that depend on it", async () => {
    const { dependentEnv } = await plan();

    expect(dependentEnv?.(viewFrom("db", 5432))).toEqual({
      DATABASE_URL: "postgresql://postgres:postgres@db:5432/shop",
    });
  });
});

describe.skipIf(process.platform === "win32")("starting the Postgres container", () => {
  const DELETE_IT =
    "to keep it, or run `lo1 down --clean` to delete it and start again. " +
    "That deletes every volume in this workspace.\n";
  let dir: string;
  let data: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-postgres-"));
    data = join(dir, "pgdata");
    // These stand in for the image's own scripts.
    await addScript("docker-entrypoint.sh", 'echo "started: $*"');
    await addScript(
      "docker-ensure-initdb.sh",
      'mkdir "$PGDATA" && echo "$PG_MAJOR" > "$PGDATA/PG_VERSION" && echo "set up: $*"',
    );
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function addScript(name: string, body: string) {
    await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  }

  async function start({ settings = {}, version = "18" }: StartOptions = {}) {
    const { main } = await plan({ settings });
    const [command, ...args] = [...main.entrypoint!, ...main.command!];
    return spawnSync(command, args, {
      encoding: "utf-8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        ...main.environment,
        PGDATA: data,
        PG_MAJOR: version,
      },
    });
  }

  it("should set up the data the first time, then start Postgres", async () => {
    const { status, stdout } = await start({ settings: { parameters: { jit: false } } });

    expect(stdout).toBe("set up: postgres -c jit=false\nstarted: postgres -c jit=false\n");
    expect(status).toBe(0);
  });

  it("should start Postgres on the data it already has when nothing changed", async () => {
    await start();

    expect((await start()).stdout).toBe("started: postgres\n");
  });

  it("should leave setting up to the entrypoint in an older image", async () => {
    await rm(join(dir, "docker-ensure-initdb.sh"));

    expect((await start()).stdout).toBe("started: postgres\n");
  });

  it("should keep what an older image sets up after another image's setup failed", async () => {
    await addScript("docker-ensure-initdb.sh", "exit 1");
    await start();
    await rm(join(dir, "docker-ensure-initdb.sh"));
    await addScript("docker-entrypoint.sh", 'mkdir "$PGDATA" && echo 18 > "$PGDATA/PG_VERSION"');
    await start();
    await addScript("docker-entrypoint.sh", 'cat "$PGDATA/PG_VERSION"');

    expect((await start()).stdout).toBe("18\n");
  });

  it("should never replace data that has lost its version", async () => {
    await start();
    await rm(join(data, "PG_VERSION"));
    await writeFile(join(data, "table"), "rows");

    await start();
    await start();

    expect(await readFile(join(data, "table"), "utf-8")).toBe("rows");
  });

  // The root user can read any directory.
  it.skipIf(process.getuid?.() === 0)(
    "should never replace data that it couldn't read the last time",
    async () => {
      await start();
      await writeFile(join(data, "table"), "rows");

      await chmod(data, 0o000);
      await start();
      await chmod(data, 0o700);

      expect((await start()).stdout).toBe("started: postgres\n");
      expect(await readFile(join(data, "table"), "utf-8")).toBe("rows");
    },
  );

  it("should stop straight away during setup, and set up again the next time", async () => {
    // Asks the start script to stop, as Docker would, and then takes a long time to finish.
    await addScript(
      "docker-ensure-initdb.sh",
      'mkdir "$PGDATA" && echo 18 > "$PGDATA/PG_VERSION" && kill "$PPID"\nexec sleep 10 > /dev/null 2>&1',
    );

    const before = performance.now();
    const stopped = await start();
    expect(performance.now() - before).toBeLessThan(4000);
    expect(stopped.status).toBe(1);

    await addScript("docker-ensure-initdb.sh", 'mkdir "$PGDATA" && echo "set up"');
    expect((await start()).stdout).toBe("set up\nstarted: postgres\n");
  });

  it("should set up again when that failed the last time", async () => {
    await addScript(
      "docker-ensure-initdb.sh",
      'mkdir "$PGDATA" && echo 18 > "$PGDATA/PG_VERSION" && [ "$*" = postgres ] && echo "set up"',
    );

    const failed = await start({ settings: { parameters: { max_conections: 5 } } });
    expect(failed.stdout).toBe("");
    expect(failed.status).toBe(1);

    expect((await start()).stdout).toBe("set up\nstarted: postgres\n");
  });

  it.each([
    [
      "another version's data",
      { version: "17" },
      { version: "18" },
      "This data is from Postgres 17, but db now runs version 18.\nGo back to version 17 ",
    ],
    [
      "data with another user",
      { settings: { user: "shop" } },
      { settings: { user: "app" } },
      "This data was set up with the user shop, but db now has the user app.\n" +
        "Go back to the user shop ",
    ],
    [
      "data with another password",
      { settings: { password: "first" } },
      { settings: { password: "second" } },
      "This data was set up with a different password from the one db has now.\n" +
        "Go back to the earlier password ",
    ],
  ])("should not start on %s, and say how to keep or delete it", async (_, first, second, why) => {
    await start(first);

    const { status, stdout, stderr } = await start(second);

    expect(stderr).toBe(why + DELETE_IT);
    expect(stdout).toBe("");
    expect(status).toBe(1);
    expect((await start(first)).stdout).toBe("started: postgres\n");
  });

  it("should not check the version when an image doesn't say its own", async () => {
    await start({ version: "17" });

    expect((await start({ version: "" })).stdout).toBe("started: postgres\n");
  });
});
