import { afterEach, describe, expect, it } from "bun:test";
import type { ContainerDef, ContainerRun, Plugin, ServicePlan } from "@lo1/sdk";
import { createWorkspace, fixturePlan, hasEvent, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace;
afterEach(() => workspace?.remove());

const db = { type: "box", path: ".", hostPort: 54329 };
const search = { type: "box", path: ".", hostPort: 5433, dependsOn: ["db"] };
const api = { type: "service", path: ".", port: 4000, command: "serve", dependsOn: ["db"] };
const worker = {
  type: "service",
  path: ".",
  mode: "container",
  containerImage: "worker:1",
  dependsOn: ["db"],
};

/** A plugin whose services each set `variables` for their dependents. */
const setsForDependents = (
  variables: NonNullable<ServicePlan["dependentEnv"]>,
): Partial<Plugin> => ({
  plan: (service) => ({ ...fixturePlan(service), dependentEnv: variables }),
});

/** Each service's value differs, because its port on the host does. */
const setsDatabaseUrl = setsForDependents((from) => {
  const { host, port } = from.address();
  return { DATABASE_URL: `fixture://${host}:${port}` };
});

const hasStartedAnything = () =>
  workspace.journal.some((entry) => /^(up|start|beforeStart) /.test(entry));

describe("references between services", () => {
  it("should give each service an address that works where it runs", async () => {
    workspace = await createWorkspace({
      services: {
        db,
        api: { ...api, env: { DB: "${{ db.url }}/shop" } },
        worker: { ...worker, env: { DB: "${{ db.url }}/shop" } },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DB).toBe("fixture://localhost:54329/shop");
    const { services } = await workspace.composeFile();
    expect(services.worker.environment.DB).toBe("fixture://db:5432/shop");
  });

  it("should give a service of a built-in type a url, host and port to refer to", async () => {
    const env = { API: "${{ api.url }}", AT: "${{ api.host }}:${{ api.port }}" };
    workspace = await createWorkspace({
      services: {
        api: { ...api, dependsOn: [] },
        web: { type: "service", path: ".", command: "serve", dependsOn: ["api"], env },
        worker: { ...worker, dependsOn: ["api"], env },
      },
    });

    await workspace.up();

    expect(workspace.processes.web.env).toMatchObject({
      API: "http://localhost:4000",
      AT: "localhost:4000",
    });
    const { services } = await workspace.composeFile();
    expect(services.worker.environment).toMatchObject({
      API: "http://host.docker.internal:4000",
      AT: "host.docker.internal:4000",
    });
  });

  it("should use a service's scheme in its url, in references and discovery variables", async () => {
    const env = { CACHE: "${{ cache.url }}" };
    workspace = await createWorkspace({
      services: {
        cache: {
          type: "service",
          path: ".",
          port: 6379,
          hostPort: 63790,
          mode: "container",
          containerImage: "redis:8",
          scheme: "redis",
        },
        api: { ...api, dependsOn: ["cache"], env },
        worker: { ...worker, dependsOn: ["cache"], env },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env).toMatchObject({
      CACHE: "redis://localhost:63790",
      LO1_SERVICE_CACHE_URL: "redis://localhost:63790",
    });
    const { services } = await workspace.composeFile();
    expect(services.worker.environment).toMatchObject({
      CACHE: "redis://cache:6379",
      LO1_SERVICE_CACHE_URL: "redis://cache:6379",
    });
  });

  it("should offer a service's proxy URL to refer to, and to its plugin", async () => {
    workspace = await createWorkspace({
      proxy: { enabled: true },
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: (from) => ({ console: `${from.proxyUrl}/console` }),
        }),
      },
      services: {
        db,
        api: { ...api, env: { PROXY: "${{ db.proxyUrl }}", CONSOLE: "${{ db.console }}" } },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env).toMatchObject({
      PROXY: "http://db.shop.local",
      CONSOLE: "http://db.shop.local/console",
    });
  });

  it("should use the scheme a plugin plans, and offer no proxy URL if it isn't HTTP", async () => {
    let proxyUrl: string | undefined = "not asked for";
    workspace = await createWorkspace({
      proxy: { enabled: true },
      plugin: {
        plan: () => ({
          run: {
            kind: "containers",
            containers: { main: { image: "db:1" } },
            ports: { main: { port: 5432 } },
          },
          scheme: "postgres",
          outputs: (from) => {
            proxyUrl = from.proxyUrl;
            return {};
          },
        }),
      },
      services: { db: { type: "box", path: "." }, api: { ...api, env: { DB: "${{ db.url }}" } } },
    });

    const { plannedServices } = await workspace.up();

    const { env } = workspace.processes.api;
    expect(env).toMatchObject({
      DB: "postgres://localhost:5432",
      LO1_SERVICE_DB_URL: "postgres://localhost:5432",
    });
    expect(env).not.toHaveProperty("LO1_SERVICE_DB_PROXY_URL");
    expect(proxyUrl).toBeUndefined();
    // Later commands only have what's saved.
    expect(plannedServices.db).toMatchObject({ scheme: "postgres" });
  });

  it("should use the scheme a plugin plans for a process on the host", async () => {
    workspace = await createWorkspace({
      proxy: { enabled: true },
      plugin: { plan: () => ({ run: { kind: "process", command: "serve" }, scheme: "redis" }) },
      services: { cache: { type: "box", path: ".", port: 6379 }, api: { ...api, dependsOn: ["cache"] } },
    });

    const { plannedServices } = await workspace.up();

    const { env } = workspace.processes.api;
    expect(env).toMatchObject({ LO1_SERVICE_CACHE_URL: "redis://localhost:6379" });
    expect(env).not.toHaveProperty("LO1_SERVICE_CACHE_PROXY_URL");
    expect(plannedServices.cache).toMatchObject({ kind: "process", scheme: "redis" });
  });

  it("should not warn that names clash over a proxy URL that a service doesn't have", async () => {
    const cache = { type: "service", path: ".", command: "serve", port: 6379, scheme: "redis" };
    workspace = await createWorkspace({
      proxy: { enabled: true },
      services: { cache, "cache-proxy": { ...cache, port: 6380 } },
    });

    await workspace.up();

    expect(hasEvent(workspace.events, "stands for both")).toBe(false);
  });

  it("should give a plugin the address of any port in its plan", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: {
            kind: "containers",
            containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
            ports: { main: { port: 5432 }, ui: { container: "ui", port: 80, hostPort: 8080 } },
          },
          outputs: (from) => {
            const { host, port } = from.address("ui");
            return { ui: `http://${host}:${port}` };
          },
        }),
      },
      services: {
        db,
        api: { ...api, env: { UI: "${{ db.ui }}" } },
        worker: { ...worker, env: { UI: "${{ db.ui }}" } },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.UI).toBe("http://localhost:8080");
    const { services } = await workspace.composeFile();
    expect(services.worker.environment.UI).toBe("http://db-ui:80");
  });

  it("should let a plugin's url replace the one lo1 works out, in discovery variables too", async () => {
    workspace = await createWorkspace({
      services: { db, api: { ...api, env: { DB: "${{ db.url }}" } } },
    });

    await workspace.up();

    expect(workspace.processes.api.env).toMatchObject({
      DB: "fixture://localhost:54329",
      LO1_SERVICE_DB_URL: "fixture://localhost:54329",
    });
  });

  it("should also give dependents a plugin's outputs as discovery variables", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({ ...fixturePlan(service), outputs: () => ({ dsn: "shop@db" }) }),
      },
      services: { db, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env.LO1_SERVICE_DB_DSN).toBe("shop@db");
  });

  it("should refuse an unknown output before anything starts, listing the valid ones", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({ ...fixturePlan(service), outputs: () => ({ dsn: "shop@db" }) }),
      },
      services: { db, api: { ...api, env: { DB: "${{ db.nope }}" } } },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("api", "db.nope", "dsn"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should refuse a reference to an unknown service before anything starts", async () => {
    workspace = await createWorkspace({
      services: { api: { ...api, dependsOn: [], env: { DB: "${{ db.url }}" } } },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("api", "db.url"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should refuse services whose outputs depend on each other before anything starts", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: (from) => ({ url: from.resolve((service.config as { peer: string }).peer) }),
        }),
      },
      services: {
        orders: { type: "box", path: ".", plugin: { peer: "${{ users.url }}" } },
        users: { ...search, dependsOn: [], plugin: { peer: "${{ orders.url }}" } },
      },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("need each other", "orders", "users"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should refuse an address with no port named when the plan has no main port", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: { kind: "containers", containers: { main: { image: "db:1" } } },
          outputs: (from) => ({ url: from.address().host }),
        }),
      },
      services: { db, api: { ...api, env: { DB: "${{ db.url }}" } } },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "main"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should warn about a reference to a service that isn't in dependsOn, and carry on", async () => {
    const env = { DB: "${{ db.url }}" };
    workspace = await createWorkspace({
      services: {
        db,
        api: { ...api, dependsOn: [], env },
        web: { ...api, port: 4001, env },
        // By way of `web`, `db` is ready first.
        admin: { ...api, port: 4002, dependsOn: ["web"], env },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DB).toBe("fixture://localhost:54329");
    expect(hasEvent(workspace.events, "api", "dependsOn")).toBe(true);
    expect(hasEvent(workspace.events, "web", "dependsOn")).toBe(false);
    expect(hasEvent(workspace.events, "admin", "dependsOn")).toBe(false);
  });

  it("should warn when only another container of a plan refers to a service", async () => {
    const ui = { image: "ui:1", environment: { DB: "${{ db.url }}" } };
    workspace = await createWorkspace({
      plugin: {
        plan: (service) =>
          service.name === "db"
            ? fixturePlan(service)
            : { run: { kind: "containers", containers: { main: { image: "search:1" }, ui } } },
      },
      services: { db, search: { ...search, dependsOn: [] } },
    });

    await workspace.up();

    expect(hasEvent(workspace.events, "search refers to", "db", "dependsOn")).toBe(true);
  });

  it("should leave references as text in a plugin's settings, and resolve them on request", async () => {
    const seen: Record<string, unknown> = {};
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name, config, resolve }) => {
          if (name !== "search") return;
          const { source } = config as { source: string };
          seen.setting = source;
          seen.fromPlugin = resolve(source);
          seen.fromContainer = resolve(source, "main");
        },
      },
      services: { db, search: { ...search, plugin: { source: "${{ db.url }}" } } },
    });

    await workspace.up();

    expect(seen).toEqual({
      setting: "${{ db.url }}",
      fromPlugin: "fixture://localhost:54329",
      fromContainer: "fixture://db:5432",
    });
  });

  it("should fill in references in a container's command, entrypoint and environment", async () => {
    const main = {
      image: "search:1",
      command: ["index", "${{ db.url }}"],
      entrypoint: ["init", "${{ db.url }}"],
      environment: { SOURCE: "${{ db.url }}" },
    };
    workspace = await createWorkspace({
      plugin: {
        plan: (service) =>
          service.name === "db"
            ? fixturePlan(service)
            : { run: { kind: "containers", containers: { main } } },
      },
      services: { db, search },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.search.command).toEqual(["index", "fixture://db:5432"]);
    expect(services.search.entrypoint).toEqual(["init", "fixture://db:5432"]);
    expect(services.search.environment.SOURCE).toBe("fixture://db:5432");
  });

  it("should fill in references in a process's command and env", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) =>
          service.name === "db"
            ? fixturePlan(service)
            : {
                run: {
                  kind: "process",
                  command: "index ${{ db.url }}",
                  env: { SOURCE: "${{ db.url }}" },
                },
              },
      },
      services: { db, search },
    });

    await workspace.up();

    expect(workspace.processes.search).toMatchObject({
      command: "index fixture://localhost:54329",
      env: { SOURCE: "fixture://localhost:54329" },
    });
  });

  it("should not look for references in what a plugin's outputs return", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: () => ({ url: "pass-${{ db.nope }}" }),
        }),
      },
      services: { db, api: { ...api, env: { DB: "${{ db.url }}" } } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DB).toBe("pass-${{ db.nope }}");
  });

  it("should give a plugin's outputs only to the services that depend on it", async () => {
    workspace = await createWorkspace({
      services: { db, api, other: { ...api, port: 4001, dependsOn: [] } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.LO1_SERVICE_DB_URL).toBe("fixture://localhost:54329");
    const { env } = workspace.processes.other;
    // Not lo1's own either, since `http://` would be wrong.
    expect(env.LO1_SERVICE_DB_URL).toBeUndefined();
    expect(env.LO1_SERVICE_DB_PORT).toBe("54329");
  });

  it("should keep lo1's url for every service when the plugin doesn't set one", async () => {
    workspace = await createWorkspace({
      plugin: { plan: (service) => ({ run: fixturePlan(service).run }) },
      services: { db, other: { ...api, dependsOn: [] } },
    });

    await workspace.up();

    expect(workspace.processes.other.env.LO1_SERVICE_DB_URL).toBe("http://localhost:54329");
  });

  it("should allow dots and capitals in an output's name", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: () => ({ "urls.my-village": "village", publicEndpoint: "public" }),
        }),
      },
      services: { db, api: { ...api, env: { VILLAGE: "${{ db.urls.my-village }}" } } },
    });

    await workspace.up();

    expect(workspace.processes.api.env).toMatchObject({
      VILLAGE: "village",
      LO1_SERVICE_DB_URLS_MY_VILLAGE: "village",
      LO1_SERVICE_DB_PUBLIC_ENDPOINT: "public",
    });
  });

  it.each<[string, () => unknown, string]>([
    ["a name with a space", () => ({ "admin url": "x" }), "admin url"],
    ["a value that isn't a string", () => ({ port: 5432 }), "port"],
    ["a promise", async () => ({ url: "x" }), "async"],
    ["nothing", () => undefined, "object"],
  ])("should refuse outputs with %s before anything starts", async (_case, outputs, problem) => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({ ...fixturePlan(service), outputs }) as unknown as ServicePlan,
      },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", problem));

    expect(hasStartedAnything()).toBe(false);
  });

  it.each<[string, Record<string, Record<string, unknown>>, string[]]>([
    [
      "two plugin services",
      { "my-db": db, my_db: { ...db, hostPort: 54330 } },
      ["my-db", "my_db", "LO1_SERVICE_MY_DB_ADMIN_URL"],
    ],
    [
      "a plugin's service and another",
      { "my-db": db, my_db: { ...api, dependsOn: [] } },
      ["my-db", "my_db", "LO1_SERVICE_MY_DB_URL"],
    ],
    [
      "another service and a plugin's",
      { my_db: { ...api, dependsOn: [] }, "my-db": db },
      ["my-db", "my_db", "LO1_SERVICE_MY_DB_URL"],
    ],
    [
      "a service and an output",
      { db, "db-admin": { ...api, dependsOn: [] } },
      ["db-admin", "admin-url", "LO1_SERVICE_DB_ADMIN_URL"],
    ],
  ])("should refuse %s that give the same variable", async (_case, services, parts) => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: () => ({ url: "x", "admin-url": "x" }),
        }),
      },
      services,
    });

    await expect(workspace.up()).rejects.toThrow(mentions(...parts));

    expect(hasStartedAnything()).toBe(false);
  });

  it.each([
    ["my-db", "my_db", "LO1_SERVICE_MY_DB_URL"],
    ["api", "api-proxy", "LO1_SERVICE_API_PROXY_URL"],
  ])("should only warn when lo1's own variables for %s and %s clash", async (a, b, variable) => {
    workspace = await createWorkspace({
      services: {
        [a]: { ...api, dependsOn: [] },
        [b]: { ...api, port: 4001, dependsOn: [] },
        web: { ...api, port: 4002, dependsOn: [] },
      },
    });

    await workspace.up();

    expect(workspace.events).toContainEqual({
      kind: "error",
      message: expect.stringMatching(
        new RegExp(`^${variable} stands for both .* of "${a}" and .* of "${b}"`),
      ),
    });
    // What the warning says services get.
    expect(workspace.processes.web.env[variable]).toBe("http://localhost:4001");
  });

  it("should report every mistake at once", async () => {
    workspace = await createWorkspace({
      services: {
        db: { ...db, plugin: { source: "${{ typo.url }}" } },
        api: { ...api, env: { A: "${{ db.nope }}", B: "${{ missing.url }}", C: "${{ db }}" } },
      },
    });

    await expect(workspace.up()).rejects.toThrow(
      mentions("typo.url", "db.nope", "missing.url", "C of api"),
    );
  });

  it("should keep $${{ }} as a literal ${{ }}", async () => {
    const env = { TEMPLATE: "$${{ github.sha }}" };
    workspace = await createWorkspace({
      services: { api: { ...api, dependsOn: [], env }, worker: { ...worker, dependsOn: [], env } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.TEMPLATE).toBe("${{ github.sha }}");
    // Compose turns `$$` into `$`.
    const { services } = await workspace.composeFile();
    expect(services.worker.environment.TEMPLATE).toBe("$${{ github.sha }}");
  });

  it("should escape a $ in an output for Compose, but not one in the service's own env", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({ ...fixturePlan(service), outputs: () => ({ password: "pa$word" }) }),
      },
      services: { db, worker: { ...worker, env: { LOGIN: "${USER}:${{ db.password }}" } } },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.worker.environment).toMatchObject({
      LOGIN: "${USER}:pa$$word",
      LO1_SERVICE_DB_PASSWORD: "pa$$word",
    });
  });

  it("should let a service refer to itself, without a warning", async () => {
    workspace = await createWorkspace({
      proxy: { enabled: true },
      services: { api: { ...api, dependsOn: [], env: { PUBLIC_URL: "${{ api.proxyUrl }}" } } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.PUBLIC_URL).toBe("http://api.shop.local");
    expect(hasEvent(workspace.events, "dependsOn")).toBe(false);
  });

  it("should let a plugin's service refer to itself, without a warning", async () => {
    workspace = await createWorkspace({
      services: { db: { ...db, env: { SELF: "${{ db.url }}" } } },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.db.environment.SELF).toBe("fixture://db:5432");
    expect(hasEvent(workspace.events, "dependsOn")).toBe(false);
  });

  it("should refuse a reference to the proxy's URL when it's off", async () => {
    const web = { ...api, port: 4002, dependsOn: [], env: { ADDRESS: "${{ web.proxyUrl }}" } };
    workspace = await createWorkspace({ proxy: { enabled: false }, services: { web } });

    await expect(workspace.up()).rejects.toThrow(
      mentions("ADDRESS of web", "web.proxyUrl", "only: url"),
    );

    expect(hasStartedAnything()).toBe(false);
  });

  it.each<[string, Partial<ContainerDef>]>([
    ["command", { command: ["--from", "${{ db.nope }}"] }],
    ["entrypoint", { entrypoint: ["${{ db.nope }}"] }],
  ])("should check references in the %s of a plan", async (_case, texts) => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: { kind: "containers", containers: { main: { image: "db:1", ...texts } } },
        }),
      },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("the plan of db", "db.nope"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should restart a service whatever another's references are like", async () => {
    workspace = await createWorkspace({
      services: { api: { ...api, dependsOn: [] }, web: { ...api, port: 4002, dependsOn: [] } },
    });
    const started = await workspace.up();
    const services = { ...started.config.services };
    services.web = { ...services.web, env: { DB: "${{ db.nope }}" } };
    const config = { ...started.config, services };

    await workspace.restart("api", {
      ...started,
      config,
      registry: { ...started.registry, config },
    });

    expect(workspace.runningProcesses).toContain("api");
  });

  it("should refer to the right service when one's name starts with another's", async () => {
    workspace = await createWorkspace({
      services: {
        cache: { ...api, dependsOn: [] },
        "cache.eu": { ...api, port: 4001, dependsOn: [] },
        web: { ...api, port: 4002, dependsOn: [], env: { EU: "${{ cache.eu.port }}" } },
      },
    });

    await workspace.up();

    expect(workspace.processes.web.env.EU).toBe("4001");
  });

  it("should fill in references in a service that has its own Compose file", async () => {
    workspace = await createWorkspace({
      services: {
        db,
        worker: {
          type: "service",
          path: ".",
          mode: "container",
          compose: "worker.yaml",
          dependsOn: ["db"],
          env: { DB: "${{ db.url }}/shop" },
        },
      },
      files: { "worker.yaml": "services: { worker: { image: 'worker:1' } }" },
    });

    await workspace.up({ withoutRunning: true });

    expect(await workspace.read(".lo1/worker.compose.yaml")).toContain("fixture://db:5432/shop");
  });

  it("should fill in references in exec's env only, with addresses for the container", async () => {
    const calls: { argv: string[]; env?: Record<string, string> }[] = [];
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name, exec }) => {
          if (name !== "search") return;
          await exec("main", ["load", "${{ db.url }}"], { env: { SOURCE: "${{ db.url }}" } });
        },
      },
      execInContainer: async ({ argv, env }) => {
        calls.push({ argv, env });
        return { stdout: "", stderr: "" };
      },
      services: { db, search },
    });

    await workspace.up();

    expect(calls).toEqual([
      { argv: ["load", "${{ db.url }}"], env: { SOURCE: "fixture://db:5432" } },
    ]);
  });

  it("should refuse to resolve for a container that isn't in the plan", async () => {
    workspace = await createWorkspace({
      plugin: { prepare: async ({ resolve }) => void resolve("${{ db.url }}", "ui") },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("resolve", '"ui"', "main"));
  });

  it("should use a restarted service's new outputs when a dependent restarts", async () => {
    let password = "old";
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const planned = password;
          return { ...fixturePlan(service), outputs: () => ({ password: planned }) };
        },
      },
      services: { db, api: { ...api, env: { PASSWORD: "${{ db.password }}" } } },
    });
    const started = await workspace.up();
    password = "new";

    await workspace.restart("api", started);
    expect(workspace.processes.api.env.PASSWORD).toBe("old");

    await workspace.restart("db", started);
    await workspace.restart("api", started);
    expect(workspace.processes.api.env.PASSWORD).toBe("new");
  });

  it("should keep a service's old outputs when its new containers can't start", async () => {
    let password = "old";
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const planned = password;
          return { ...fixturePlan(service), outputs: () => ({ password: planned }) };
        },
      },
      services: { db, api: { ...api, env: { PASSWORD: "${{ db.password }}" } } },
    });
    const started = await workspace.up();
    password = "new";
    workspace.failingContainers.add("db");

    await expect(workspace.restart("db", started)).rejects.toThrow("couldn't start db");
    await workspace.restart("api", started);

    expect(workspace.processes.api.env.PASSWORD).toBe("old");
  });

  it("should keep a service's old outputs when a restart can't stop it", async () => {
    let password = "old";
    workspace = await createWorkspace({
      plugin: {
        plan: () => {
          const planned = password;
          return {
            run: { kind: "process", command: "serve" },
            outputs: () => ({ password: planned }),
          };
        },
      },
      services: {
        db: { type: "box", path: ".", port: 5432 },
        api: { ...api, env: { PASSWORD: "${{ db.password }}" } },
      },
    });
    const started = await workspace.up();
    password = "new";
    const handles = started.handles.map((handle) =>
      handle.serviceName === "db"
        ? { ...handle, running: true, stop: () => Promise.reject(new Error("still running")) }
        : handle,
    );

    await expect(workspace.restart("db", { ...started, handles })).rejects.toThrow("still running");
    await workspace.restart("api", started);

    expect(workspace.processes.api.env.PASSWORD).toBe("old");
  });

  it("should only replace lo1's url for the consumers that a plugin gives one", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: (from): Record<string, string> =>
            from.address().host === "localhost" ? { url: "fixture://host" } : { dsn: "container" },
        }),
      },
      services: { db, api, worker },
    });

    await workspace.up();

    expect(workspace.processes.api.env.LO1_SERVICE_DB_URL).toBe("fixture://host");
    const { services } = await workspace.composeFile();
    expect(services.worker.environment).toMatchObject({
      LO1_SERVICE_DB_URL: "http://db:5432",
      LO1_SERVICE_DB_DSN: "container",
    });
  });

  it("should refuse outputs that give the same variable only in containers", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: (from): Record<string, string> =>
            from.address().host === "localhost"
              ? { "admin-url": "x" }
              : { "admin-url": "x", admin_url: "y" },
        }),
      },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(
      mentions("LO1_SERVICE_DB_ADMIN_URL", "admin-url", "admin_url"),
    );

    expect(hasStartedAnything()).toBe(false);
  });

  it("should leave a service running when a restart can't work out a reference", async () => {
    workspace = await createWorkspace({ services: { db, api } });
    const started = await workspace.up();
    const services = { ...started.config.services };
    services.api = { ...services.api, env: { DB: "${{ db.nope }}" } };
    const config = { ...started.config, services };

    await expect(
      workspace.restart("api", {
        ...started,
        config,
        registry: { ...started.registry, config },
      }),
    ).rejects.toThrow("db.nope");

    expect(workspace.runningProcesses).toContain("api");
  });

  it("should give preStop the variables the service started with, not the latest", async () => {
    let password = "old";
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const planned = password;
          return { ...fixturePlan(service), outputs: () => ({ password: planned }) };
        },
      },
      services: {
        db,
        api: {
          ...api,
          env: { PASSWORD: "${{ db.password }}" },
          hooks: { preStart: "./migrate.sh", preStop: "./drain.sh" },
        },
      },
    });
    const started = await workspace.up();
    password = "new";

    await workspace.restart("db", started);
    await workspace.restart("api", started);

    expect(workspace.hookEnv["api:preStart"].PASSWORD).toBe("new");
    expect(workspace.hookEnv["api:preStop"].PASSWORD).toBe("old");
  });

  it("should not check the references of a skipped service", async () => {
    const off = { ...api, dependsOn: [], mode: "skip", env: { DB: "${{ missing.url }}" } };
    workspace = await createWorkspace({ services: { api: { ...api, dependsOn: [] }, off } });

    await workspace.up();

    expect(workspace.runningProcesses).toEqual(["api"]);
  });

  it("should fill in the environment of a plan's other containers", async () => {
    const environment = { DB: "${{ db.port }}" };
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const { run, ...others } = fixturePlan(service) as ServicePlan & { run: ContainerRun };
          const containers = { ...run.containers, ui: { image: "ui:1", environment } };
          return { ...others, run: { ...run, containers } };
        },
      },
      services: { db },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services["db-ui"].environment.DB).toBe("5432");
  });

  it("should restart a service when the outputs of one it doesn't use now fail", async () => {
    let isBroken = false;
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: () => {
            if (isBroken) throw new Error("broken");
            return {};
          },
        }),
      },
      services: { db, api: { ...api, dependsOn: [] } },
    });
    const started = await workspace.up();
    isBroken = true;

    await workspace.restart("api", started);

    expect(workspace.runningProcesses).toContain("api");
  });

  it.each<[string, Record<string, unknown> | undefined]>([
    ["removed", undefined],
    ["skipped", { mode: "skip" }],
  ])("should restart a service after an unrelated one is %s", async (_case, change) => {
    workspace = await createWorkspace({ services: { db, api: { ...api, dependsOn: [] } } });
    const started = await workspace.up();
    const { db: former, ...services } = started.config.services;
    if (change) Object.assign(services, { db: { ...former, ...change } });
    const config = { ...started.config, services };

    await workspace.restart("api", {
      ...started,
      config,
      registry: { ...started.registry, config },
    });

    expect(workspace.runningProcesses).toContain("api");
  });

  it("should not mind a planned reference that the service's own env replaces", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: {
            kind: "containers",
            containers: { main: { image: "db:1", environment: { KEY: "${{ missing.url }}" } } },
          },
        }),
      },
      services: { db: { ...db, env: { KEY: "own" } } },
    });

    await workspace.up();

    expect((await workspace.composeFile()).services.db.environment.KEY).toBe("own");
  });

  it("should not write outputs to the state file, where a password would outlive the run", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: () => ({ url: "fixture://user:hunter2@db" }),
        }),
      },
      services: { db, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env.LO1_SERVICE_DB_URL).toContain("hunter2");
    expect(await workspace.read(".lo1/state.json")).not.toContain("hunter2");
  });
});

describe("references to a service that's switched off", () => {
  const skippedDb = { ...db, mode: "skip" };
  const messages = () =>
    workspace.events.flatMap((event) => (event.kind === "error" ? [event.message] : []));

  it("should leave out only the variables that refer to it, and say so", async () => {
    const env = { DB: "${{ db.url }}/shop", KEEP: "yes" };
    workspace = await createWorkspace({
      services: { db: skippedDb, api: { ...api, env }, worker: { ...worker, env } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.KEEP).toBe("yes");
    expect(workspace.processes.api.env).not.toHaveProperty("DB");
    const { services } = await workspace.composeFile();
    expect(services.worker.environment.KEEP).toBe("yes");
    expect(services.worker.environment).not.toHaveProperty("DB");
    expect(messages()).toEqual([
      'api starts without DB, since "db" is skipped',
      'worker starts without DB, since "db" is skipped',
    ]);
  });

  it("should do the same for a service that --services leaves out", async () => {
    const web = { ...api, port: 4002, dependsOn: [], env: { API: "${{ api.url }}" } };
    workspace = await createWorkspace({ services: { db, api, web } });

    await workspace.up({ serviceFilter: ["web"] });

    expect(workspace.runningProcesses).toEqual(["web"]);
    expect(workspace.journal).not.toContain("plan db");
    expect(workspace.processes.web.env).not.toHaveProperty("API");
    expect(workspace.processes.web.env).not.toHaveProperty("LO1_SERVICE_API_URL");
    expect(messages()).toEqual(['web starts without API, since "api" is skipped']);
    expect(JSON.parse(await workspace.read(".lo1/state.json")).leftOut).toEqual(["db", "api"]);
  });

  it("should still refuse a service that doesn't exist when --services leaves some out", async () => {
    const web = { ...api, port: 4002, dependsOn: [], env: { API: "${{ apy.url }}" } };
    workspace = await createWorkspace({ services: { db, api, web } });

    await expect(workspace.up({ serviceFilter: ["web"] })).rejects.toThrow(
      mentions("API of web", 'no service called "apy"'),
    );
  });

  it("should start --services whatever is wrong with the ones left out", async () => {
    const web = { ...api, port: 4002, dependsOn: [] };
    workspace = await createWorkspace({
      services: {
        web,
        one: { ...api, type: "unknown", dependsOn: ["two"] },
        two: { ...api, dependsOn: ["one", "missing"] },
      },
    });

    await workspace.up({ serviceFilter: ["web"] });

    expect(workspace.runningProcesses).toEqual(["web"]);
  });

  it("should still refuse a mistake in the same variable", async () => {
    const web = { ...api, port: 4002, dependsOn: [] };
    workspace = await createWorkspace({
      services: { db: skippedDb, web: { ...web, env: { BOTH: "${{ db.url }},${{ web.nope }}" } } },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("BOTH of web", "web.nope"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should not put lo1's own variable in place of one that's left out", async () => {
    const env = { LO1_SERVICE_WEB_URL: "${{ db.url }}" };
    const web = { ...api, port: 4002, dependsOn: [], env };
    workspace = await createWorkspace({ services: { db: skippedDb, web } });

    await workspace.up();

    expect(workspace.processes.web.env).not.toHaveProperty("LO1_SERVICE_WEB_URL");
  });

  it("should resolve to nothing in a plugin's settings, for the plugin to decide", async () => {
    const seen: unknown[] = [];
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ config, resolve }) => {
          const { source } = config as { source: string };
          seen.push(resolve(source), resolve(source, "main"));
        },
      },
      services: { db: skippedDb, search: { ...search, plugin: { source: "${{ db.url }}/x" } } },
    });

    await workspace.up();

    expect(seen).toEqual([undefined, undefined]);
    expect(messages()).toEqual([]);
  });

  it("should leave out what refers to an output that needs it", async () => {
    const outputs: unknown[] = [];
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          outputs: (from) => {
            const url = from.resolve("${{ db.url }}/index");
            return { url, port: undefined, key: "k" };
          },
        }),
        prepare: async (context) => void outputs.push(context.outputs),
      },
      services: {
        db: skippedDb,
        search,
        api: {
          ...api,
          dependsOn: ["search"],
          env: { SEARCH: "${{ search.url }}", KEY: "${{ search.key }}" },
        },
      },
    });

    await workspace.up();

    const { env } = workspace.processes.api;
    expect(env.KEY).toBe("k");
    expect(env.LO1_SERVICE_SEARCH_KEY).toBe("k");
    expect(env).not.toHaveProperty("SEARCH");
    // Not lo1's own either, since the plugin says that they have no value.
    expect(env).not.toHaveProperty("LO1_SERVICE_SEARCH_URL");
    expect(env).not.toHaveProperty("LO1_SERVICE_SEARCH_PORT");
    expect(messages()).toEqual(['api starts without SEARCH, since "url" of "search" has no value']);
    expect(outputs).toEqual([{ url: undefined, port: undefined, key: "k" }]);
  });

  it("should leave out variables in the environment of every container in a plan", async () => {
    const environment = { DB: "${{ db.url }}", KEEP: "yes" };
    const containers = {
      main: { image: "search:1", environment },
      ui: { image: "ui:1", environment },
    };
    workspace = await createWorkspace({
      plugin: { plan: () => ({ run: { kind: "containers", containers } }) },
      services: { db: skippedDb, search },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.search.environment).not.toHaveProperty("DB");
    expect(services.search.environment.KEEP).toBe("yes");
    expect(services["search-ui"].environment).toEqual({ KEEP: "yes" });
    expect(messages()).toEqual([
      'search starts without DB, since "db" is skipped',
      'search-ui starts without DB, since "db" is skipped',
    ]);
  });

  it.each<[string, ServicePlan["run"]]>([
    ["container", { kind: "containers", containers: { main: { image: "x:1", command: ["${{ db.url }}"] } } }],
    ["process", { kind: "process", command: "index ${{ db.url }}" }],
  ])("should refuse one in the command of a planned %s before anything starts", async (_kind, run) => {
    workspace = await createWorkspace({
      plugin: { plan: () => ({ run }) },
      services: { db: skippedDb, search },
    });

    await expect(workspace.up()).rejects.toThrow(
      mentions("the plan of search", "db.url", '"db" is skipped'),
    );

    expect(hasStartedAnything()).toBe(false);
  });

  it("should leave out a variable of a plugin's command in a container, and say so", async () => {
    const calls: unknown[] = [];
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ exec }) =>
          void (await exec("main", ["load"], { env: { DB: "${{ db.url }}", KEEP: "yes" } })),
      },
      execInContainer: async ({ env }) => {
        calls.push(env);
        return { stdout: "", stderr: "" };
      },
      services: { db: skippedDb, search },
    });

    await workspace.up();

    expect(calls).toEqual([{ KEEP: "yes" }]);
    expect(messages()).toEqual([
      'A command in search runs without DB, since "db" is skipped',
    ]);
  });

  const hooks = { preStart: "./setup.sh" };
  it.each([
    ["host process", api, ['app starts without DB, since "db" is skipped']],
    // It keeps the environment that `lo1 up` wrote, but its hooks don't.
    ["container", worker, []],
    [
      "container with hooks",
      { ...worker, hooks },
      ['The hooks of app run without DB, since "db" is skipped'],
    ],
  ])("should restart a %s after one it refers to is skipped", async (_case, service, expected) => {
    const env = { DB: "${{ db.url }}" };
    workspace = await createWorkspace({ services: { db, app: { ...service, env } } });
    const started = await workspace.up();
    const services = { ...started.config.services };
    services.db = { ...services.db, mode: "skip" };
    const config = { ...started.config, services };

    await workspace.restart("app", {
      ...started,
      config,
      registry: { ...started.registry, config },
    });

    expect(messages()).toEqual(expected);
  });
});

describe("variables a plugin sets for dependents", () => {
  const messages = () =>
    workspace.events.flatMap((event) => (event.kind === "error" ? [event.message] : []));

  it("should set them for dependents only, with addresses that work where each runs", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: { db, api, worker, other: { type: "service", path: ".", command: "serve" } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DATABASE_URL).toBe("fixture://localhost:54329");
    const { services } = await workspace.composeFile();
    expect(services.worker.environment.DATABASE_URL).toBe("fixture://db:5432");
    expect(workspace.processes.other.env.DATABASE_URL).toBeUndefined();
  });

  it("should escape a $ in one for a container, so Compose doesn't expand it", async () => {
    workspace = await createWorkspace({
      plugin: setsForDependents(() => ({ PASSWORD: "pa$word" })),
      services: { db, worker },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.worker.environment.PASSWORD).toBe("pa$$word");
  });

  it("should let a service's own value win", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: { db, api: { ...api, env: { DATABASE_URL: "mine" } } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DATABASE_URL).toBe("mine");
  });

  it("should still set them when a dependent restarts", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: { db, api: { ...api, env: { DB: "${{ db.url }}" } } },
    });
    const started = await workspace.up();
    delete workspace.processes.api;

    await workspace.restart("api", started);

    expect(workspace.processes.api.env).toMatchObject({
      DATABASE_URL: "fixture://localhost:54329",
      DB: "fixture://localhost:54329",
    });
  });

  it("should refuse two dependencies that set one variable differently, naming both", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: {
        orders: db,
        users: { ...search, dependsOn: [] },
        api: { ...api, dependsOn: ["orders", "users"] },
      },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("DATABASE_URL", "orders", "users"));

    expect(hasStartedAnything()).toBe(false);
  });

  it("should accept two dependencies that set one variable to the same value", async () => {
    workspace = await createWorkspace({
      plugin: setsForDependents(() => ({ REGION: "eu" })),
      services: {
        orders: db,
        users: { ...search, dependsOn: [] },
        api: { ...api, dependsOn: ["orders", "users"] },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.REGION).toBe("eu");
  });

  it("should not write them to the state file, where a password would outlive the run", async () => {
    workspace = await createWorkspace({
      plugin: setsForDependents(() => ({ DATABASE_URL: "fixture://user:hunter2@db" })),
      services: { db, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DATABASE_URL).toContain("hunter2");
    expect(await workspace.read(".lo1/state.json")).not.toContain("hunter2");
  });

  it("should let the dependent's own env, then its plan, win", async () => {
    const set = (value: string) => ({ OWN: value, PLANNED: value, GIVEN: value });
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const plan = fixturePlan(service) as ServicePlan & { run: ContainerRun };
          if (service.name === "db") return { ...plan, dependentEnv: () => set("dependency") };
          const { GIVEN: _, ...environment } = set("plan");
          const main = { ...plan.run.containers.main, environment };
          return { ...plan, run: { ...plan.run, containers: { main } } };
        },
      },
      services: { db, search: { ...search, env: { OWN: "own" } } },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.search.environment).toMatchObject({
      OWN: "own",
      PLANNED: "plan",
      GIVEN: "dependency",
    });
  });

  it("should accept dependencies that disagree on what the dependent's plan sets", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const plan = fixturePlan(service) as ServicePlan & { run: ContainerRun };
          if (service.name !== "search") {
            return { ...plan, dependentEnv: () => ({ PASSWORD: service.name }) };
          }
          const main = { ...plan.run.containers.main, environment: { PASSWORD: "plan" } };
          return { ...plan, run: { ...plan.run, containers: { main } } };
        },
      },
      services: {
        orders: db,
        users: { ...search, hostPort: 5434, dependsOn: [] },
        search: { ...search, dependsOn: ["orders", "users"], hooks: { preStart: "./setup.sh" } },
      },
    });

    const started = await workspace.up();
    await workspace.restart("search", started);

    expect((await workspace.composeFile()).services.search.environment.PASSWORD).toBe("plan");
    // A hook runs on the host, where it doesn't get what the plan sets in the container.
    expect(workspace.hookEnv["search:preStart"]).not.toHaveProperty("PASSWORD");
  });

  it("should not stand in, nor should lo1's own, for a plan's variable with no value", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => {
          const plan = fixturePlan(service) as ServicePlan & { run: ContainerRun };
          if (service.name === "db") return { ...plan, dependentEnv: () => ({ CACHE: "from db" }) };
          const main = {
            ...plan.run.containers.main,
            environment: { CACHE: "${{ cache.url }}", LO1_SERVICE_DB_URL: "${{ cache.url }}" },
          };
          return { ...plan, run: { ...plan.run, containers: { main } } };
        },
      },
      services: { db, search, cache: { ...api, dependsOn: [], mode: "skip" } },
    });

    await workspace.up();

    const { services } = await workspace.composeFile();
    expect(services.search.environment).not.toHaveProperty("CACHE");
    expect(services.search.environment).not.toHaveProperty("LO1_SERVICE_DB_URL");
    expect(messages()).toEqual([
      'search starts without CACHE, since "cache" is skipped',
      'search starts without LO1_SERVICE_DB_URL, since "cache" is skipped',
    ]);
  });

  it("should leave out one that has no value, and say so", async () => {
    workspace = await createWorkspace({
      plugin: setsForDependents((from) => ({
        CACHE: from.resolve("${{ cache.url }}"),
        DB: from.resolve("${{ db.port }}"),
      })),
      services: { db, api, cache: { ...api, dependsOn: [], mode: "skip" } },
    });

    await workspace.up();

    expect(workspace.processes.api.env).not.toHaveProperty("CACHE");
    expect(workspace.processes.api.env.DB).toBe("54329");
    expect(messages()).toEqual(['api starts without CACHE, since "db" gives it no value']);
  });

  it.each([
    ["first", ["orders", "users"]],
    ["last", ["users", "orders"]],
  ])("should use the value of another dependency when the %s has none", async (_case, dependsOn) => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          dependentEnv: () => ({ REGION: service.name === "users" ? "eu" : undefined }),
        }),
      },
      services: { orders: db, users: { ...search, dependsOn: [] }, api: { ...api, dependsOn } },
    });

    await workspace.up();

    expect(workspace.processes.api.env.REGION).toBe("eu");
    expect(messages()).toEqual([]);
  });

  it("should accept dependencies that disagree on what a service's own env sets", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: {
        orders: db,
        users: { ...search, dependsOn: [] },
        api: { ...api, dependsOn: ["orders", "users"], env: { DATABASE_URL: "mine" } },
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DATABASE_URL).toBe("mine");
  });

  it("should not show the values that two dependencies disagree on", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: (service) => ({
          ...fixturePlan(service),
          dependentEnv: () => ({ PASSWORD: `hunter-${service.name}` }),
        }),
      },
      services: {
        orders: db,
        users: { ...search, dependsOn: [] },
        api: { ...api, dependsOn: ["orders", "users"] },
      },
    });

    const message = await workspace.up().then(String, String);

    expect(message).toContain("PASSWORD of api");
    expect(message).not.toContain("hunter");
  });

  it("should not ask for those of a skipped dependency", async () => {
    workspace = await createWorkspace({
      plugin: setsDatabaseUrl,
      services: { db: { ...db, mode: "skip" }, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env).not.toHaveProperty("DATABASE_URL");
  });

  it.each<[string, () => unknown, string]>([
    ["throws", () => { throw new Error("no password set"); }, "no password set"],
    ["is async", async () => ({}), "can't be async"],
    ["gives a number", () => ({ PORT: 5432 }), '"PORT" in dependentEnv has to be a string'],
    ["gives a name with a space", () => ({ "DB URL": "x" }), "can't be a variable's name"],
    ["gives one of lo1's names", () => ({ LO1_SERVICE_API_URL: "x" }), "can't set LO1_SERVICE_API_URL"],
    ["gives one in lower case", () => ({ lo1_service_api_url: "x" }), "can't set lo1_service_api_url"],
  ])("should refuse a dependentEnv that %s before starting anything", async (_case, given, reason) => {
    workspace = await createWorkspace({
      plugin: setsForDependents(given as NonNullable<ServicePlan["dependentEnv"]>),
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(
      mentions("the variables that db sets for its dependents", reason),
    );

    expect(hasStartedAnything()).toBe(false);
  });
});
