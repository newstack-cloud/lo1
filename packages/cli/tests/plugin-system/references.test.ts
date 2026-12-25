import { afterEach, describe, expect, it } from "bun:test";
import type { Plugin, ServicePlan } from "@lo1/sdk";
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

describe.skip("references between services (skipped until lo1 runs plugin services and fills in ${{ service.output }})", () => {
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

  it.each([
    ["an unknown service", {}],
    ["a skipped service", { db: { ...db, mode: "skip" } }],
  ])("should refuse a reference to %s before anything starts", async (_case, others) => {
    workspace = await createWorkspace({
      services: { ...others, api: { ...api, dependsOn: [], env: { DB: "${{ db.url }}" } } },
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

    await expect(workspace.up()).rejects.toThrow(mentions("orders", "users"));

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
      },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DB).toBe("fixture://localhost:54329");
    expect(hasEvent(workspace.events, "api", "dependsOn")).toBe(true);
    expect(hasEvent(workspace.events, "web", "dependsOn")).toBe(false);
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
});

describe.skip("variables a plugin sets for dependents (skipped until lo1 runs plugin services and passes them on)", () => {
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

  // So these can't go in the state file's `pluginEnvVars`, which `lo1 restart` reads.
  it("should not write them to the state file, where a password would outlive the run", async () => {
    workspace = await createWorkspace({
      plugin: setsForDependents(() => ({ DATABASE_URL: "fixture://user:hunter2@db" })),
      services: { db, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env.DATABASE_URL).toContain("hunter2");
    expect(await workspace.read(".lo1/state.json")).not.toContain("hunter2");
  });
});
