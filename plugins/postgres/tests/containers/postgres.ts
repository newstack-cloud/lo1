import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Runs the built lo1 and plugin with real containers, in throwaway workspaces. The proxy is off,
 * so nothing touches the hosts file or the trust store. `bun test` doesn't find this file by its
 * name: run it with `bun run test:containers`.
 */
const ROOT = resolve(import.meta.dir, "../../../..");
const LO1 = join(ROOT, "packages/cli/dist/lo1.js");
const PLUGIN = join(ROOT, "plugins/postgres/dist/index.js");

/** Longer than the minute that lo1 gives Postgres to become healthy, so that lo1 can say why. */
const COMMAND_TIMEOUT_MS = 90_000;
const PULL_TIMEOUT_MS = 180_000;

// Each command has its own limit. A test that Bun stops would carry on alongside the next one.
setDefaultTimeout(600_000);

type Query = { url: string; sql: string };

type Workspace = {
  name: string;
  /** Postgres's port on this machine. */
  hostPort: number;
  /**
   * Starts Postgres with these settings, and a service that runs `query` if there is one.
   * `service` is for what `lo1.yaml` sets outside the plugin's settings.
   */
  up: (settings: object, query?: Query, service?: object) => Promise<string>;
  /** The same, for settings that lo1 should fail with. */
  failToStart: (settings: object) => Promise<string>;
  down: (...args: string[]) => Promise<string>;
};

/** Gives a test a workspace, and removes what it started, whether or not the test passes. */
async function inWorkspace(test: (workspace: Workspace) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "lo1-containers-"));
  const name = `lo1test-${randomUUID().slice(0, 8)}`;
  const hostPort = await findFreePort();
  const lo1 = (...args: string[]) => run("node", [LO1, ...args], { cwd: dir });
  const start = async (settings: object, query?: Query, service?: object) => {
    await writeWorkspace(dir, { name, hostPort, settings, query, service });
    return lo1("up", "--detach");
  };
  const down = async (...args: string[]) => succeed(await lo1("down", ...args));

  try {
    await test({
      name,
      hostPort,
      up: async (...options) => succeed(await start(...options)),
      failToStart: async (settings) => {
        const { output, code } = await start(settings);
        if (code === 0) throw new Error(`lo1 up should have failed. It printed:\n${output}`);
        return output;
      },
      down,
    });
  } finally {
    // If this fails, the directory stays, as lo1 needs it to remove the containers.
    await down("--clean");
    await rm(dir, { recursive: true, force: true });
  }
}

type WorkspaceOptions = {
  name: string;
  hostPort: number;
  settings: object;
  query?: Query;
  service?: object;
};

async function writeWorkspace(
  dir: string,
  { name, hostPort, settings, query, service }: WorkspaceOptions,
): Promise<void> {
  const reader = {
    image: "postgres:18",
    entrypoint: ["sh", "-c", 'psql "$$QUERY_URL" -v ON_ERROR_STOP=1 -qtAc "$$QUERY"'],
    // The image declares a volume here, which would be left behind.
    tmpfs: ["/var/lib/postgresql"],
  };
  const config = {
    version: "1",
    name,
    proxy: { enabled: false },
    plugins: { postgres: PLUGIN },
    services: {
      db: { type: "postgres", path: ".", hostPort, plugin: settings, ...service },
      ...(query && {
        reader: {
          type: "service",
          path: ".",
          mode: "container",
          compose: "./reader.json",
          initTask: true,
          dependsOn: ["db"],
          env: { QUERY_URL: query.url, QUERY: query.sql },
        },
      }),
    },
  };
  await writeFile(join(dir, "reader.json"), JSON.stringify({ services: { reader } }));
  await writeFile(join(dir, "lo1.yaml"), JSON.stringify(config));
}

type Result = { output: string; code: number };

function run(
  command: string,
  args: string[],
  { cwd, timeout = COMMAND_TIMEOUT_MS }: { cwd?: string; timeout?: number } = {},
): Promise<Result> {
  return new Promise((done) => {
    execFile(command, args, { cwd, timeout }, (error, stdout, stderr) => {
      const reason = error?.killed ? `\nStopped after ${timeout / 1000} seconds` : "";
      done({ output: stdout + stderr + reason, code: error ? 1 : 0 });
    });
  });
}

function succeed({ output, code }: Result): string {
  if (code !== 0) throw new Error(`The command failed. It printed:\n${output}`);
  return output;
}

/**
 * Picks a port below the range that the system chooses from. It could give one from that range to
 * another program before lo1 uses it.
 */
async function findFreePort(): Promise<number> {
  const port = randomInt(20_000, 30_000);
  return (await isFree(port)) ? port : findFreePort();
}

function isFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer()
      .once("error", () => done(false))
      .listen(port, () => server.close(() => done(true)));
  });
}

/** The address that other machines on the network use for this one, if it's on a network. */
function findNetworkAddress(): string | undefined {
  const addresses = Object.values(networkInterfaces()).flatMap((found = []) => found);
  return addresses.find(({ internal, family }) => !internal && family === "IPv4")?.address;
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port, timeout: 5000 });
    const finish = (connected: boolean) => {
      socket.destroy();
      done(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

const networkAddress = findNetworkAddress();

describe("Postgres in a real container", () => {
  beforeAll(async () => {
    for (const image of ["postgres:16", "postgres:18", "adminer:5"]) {
      const { code } = await run("docker", ["image", "inspect", image]);
      if (code !== 0) succeed(await run("docker", ["pull", image], { timeout: PULL_TIMEOUT_MS }));
    }
  });

  it("should give a service the database it asks for, with its extensions, and run Adminer on this machine only", () =>
    inWorkspace(async ({ name, up }) => {
      const settings = {
        adminer: { hostPort: await findFreePort() },
        databases: ["shop", "audit"],
        extensions: ["earthdistance"],
        user: "app",
        password: "p@ss/1:$",
      };
      const sql = "SELECT current_database() || ' has ' || extname FROM pg_extension";

      const output = await up(settings, { url: "${{ db.urls.audit }}", sql });

      // earthdistance needs cube.
      expect(output).toContain("[reader] audit has cube");
      expect(output).toContain("[reader] audit has earthdistance");

      const [link] = output.match(/http:\S+pgsql=\S+/) ?? [];
      const page = await (await fetch(link!)).text();
      expect(page).toContain('<option value="pgsql" selected>');
      expect(page).toContain('id="username" autofocus value="app"');

      const listContainers = ["ps", "--filter", `name=${name}`, "--format", "{{.Ports}}"];
      const ports = succeed(await run("docker", listContainers));
      expect(ports).toContain("127.0.0.1:");
      expect(ports).not.toMatch(/(0\.0\.0\.0|\[::\]):/);
    }));

  it.skipIf(!networkAddress)(
    "should only accept connections from the network when it has exposeToNetwork",
    () =>
      inWorkspace(async ({ hostPort, up, down }) => {
        await up({});
        expect(await canConnect("localhost", hostPort)).toBe(true);
        expect(await canConnect(networkAddress!, hostPort)).toBe(false);
        await down();

        await up({}, undefined, { exposeToNetwork: true });
        expect(await canConnect("localhost", hostPort)).toBe(true);
        expect(await canConnect(networkAddress!, hostPort)).toBe(true);
      }),
  );

  it("should keep data when stopped, and add a database that's listed later", () =>
    inWorkspace(async ({ up, down }) => {
      const url = "${{ db.urls.shop }}";
      await up({ databases: ["shop"] }, { url, sql: "CREATE TABLE t AS SELECT 'kept' AS value" });
      await down();

      const settings = { databases: ["shop", "audit"], parameters: { max_connections: 42 } };
      const sql = "SELECT value, current_setting('max_connections') FROM t";
      const output = await up(settings, { url, sql });

      expect(output).toContain("[reader] kept|42");
      expect(output).toContain("create database shop: unchanged");
      expect(output).toContain("create database audit: done");
    }));

  it("should refuse another version's data until it's deleted", () =>
    inWorkspace(async ({ up, failToStart, down }) => {
      await up({ version: 16 });
      await down();

      const refusal = await failToStart({ version: 18 });
      expect(refusal).toContain("This data is from Postgres 16, but db now runs version 18");

      expect(await down("--clean")).toContain("Removed volumes");
      await up({ version: 18 });
    }));

  it("should refuse a changed password, and start again with the old one", () =>
    inWorkspace(async ({ up, failToStart, down }) => {
      await up({ password: "first" });
      await down();

      const refusal = await failToStart({ password: "second" });
      expect(refusal).toContain("set up with a different password");

      await up({ password: "first" });
    }));

  it("should start once a mistake that stopped the first setup is corrected", () =>
    inWorkspace(async ({ name, up, failToStart }) => {
      const failure = await failToStart({ parameters: { max_conections: 42 } });
      expect(failure).toContain('unrecognized configuration parameter "max_conections"');

      const sql = "SELECT 'connected to ' || current_database()";
      const output = await up({}, { url: "${{ db.url }}", sql });

      expect(output).toContain(`[reader] connected to ${name}`);
    }));

  it("should say so when the image doesn't include an extension", () =>
    inWorkspace(async ({ failToStart }) => {
      const failure = await failToStart({ extensions: ["vector"] });

      expect(failure).toContain(`The image postgres:18 doesn't include the extension "vector"`);
    }));
});
