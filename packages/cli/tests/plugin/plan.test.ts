import { describe, expect, it } from "bun:test";
import type { Plugin, ServiceConfig, ServicePlan, Viewpoint, WorkspaceConfig } from "@lo1/sdk";
import { planServices } from "../../src/plugin/plan";
import { checkPlan } from "../../src/plugin/plan-schema";

function makeConfig(services: Record<string, Partial<ServiceConfig>>): WorkspaceConfig {
  const defaults: ServiceConfig = {
    type: "box",
    path: ".",
    mode: "dev",
    dependsOn: [],
    initTask: false,
  };
  return {
    version: "1",
    name: "shop",
    services: Object.fromEntries(
      Object.entries(services).map(([name, service]) => [name, { ...defaults, ...service }]),
    ),
  };
}

function planAll(
  plan: unknown,
  config = makeConfig({ db: {} }),
  fileServices?: Map<string, string>,
) {
  const box: Plugin = { api: 1, plan: () => plan as ServicePlan };
  return planServices(config, new Map([["box", box]]), "/shop", fileServices);
}

const planContainers = (containers: Record<string, unknown>, ports?: unknown) => ({
  run: { kind: "containers", containers, ports },
});
const planMain = (main: object) => planContainers({ main: { image: "db:1", ...main } });

describe("planServices", () => {
  it("should plan only the services that plugins run", async () => {
    const config = makeConfig({
      db: {},
      skipped: { mode: "skip" },
      api: { type: "service", command: "serve" },
    });

    expect([...(await planAll(planMain({}), config)).keys()]).toEqual(["db"]);
  });

  it.each(["command", "containerImage", "compose"] as const)(
    "should refuse a service that sets %s, in any mode that runs it",
    async (setting) => {
      const service = { [setting]: "own" };
      const config = makeConfig({
        db: service,
        cache: { ...service, mode: "container" },
        skipped: { ...service, mode: "skip" },
      });

      const planning = planAll(planMain({}), config);

      await expect(planning).rejects.toThrow(`db (type "box"): can't set ${setting}`);
      await expect(planning).rejects.toThrow(`cache (type "box"): can't set ${setting}`);
      await expect(planning).rejects.not.toThrow("skipped");
    },
  );

  it("should refuse two services that publish the same port on this machine", async () => {
    const plugin: Plugin = {
      api: 1,
      plan: ({ hostPort }) => ({
        run: {
          kind: "containers",
          containers: { main: { image: "db:1" } },
          ports: { main: { port: 5432, hostPort } },
        },
      }),
    };
    const plan = (services: Record<string, Partial<ServiceConfig>>) =>
      planServices(makeConfig(services), new Map([["box", plugin]]), "/shop");

    await expect(plan({ db: {}, orders: {} })).rejects.toThrow(
      'Port 5432 is needed by both service "db" and service "orders". Change services.db.hostPort or services.orders.hostPort',
    );
    expect((await plan({ db: {}, orders: { hostPort: 5433 } })).size).toBe(2);
  });

  it.each([
    ["the proxy's port", 80, 'needed by both the proxy and service "db". Change proxy.port or'],
    ["a built-in service's port", 3000, 'needed by both service "api" and service "db"'],
  ])("should refuse a plugin's service on %s", async (_case, hostPort, message) => {
    const config = makeConfig({ db: {}, api: { type: "service", port: 3000 } });
    const plan = planContainers({ main: { image: "db:1" } }, { main: { port: 5432, hostPort } });

    await expect(planAll(plan, config)).rejects.toThrow(`Port ${hostPort} is ${message}`);
  });

  it("should not report two built-in services that share a port", async () => {
    const service = { type: "service", port: 3000 };

    await expect(planAll(planMain({}), makeConfig({ a: service, b: service }))).resolves.toBeDefined();
  });

  it("should refuse references in any service's env, which it can't fill in yet", async () => {
    const env = { URL: "${{ db.url }}" };
    const config = makeConfig({
      api: { type: "service", env },
      old: { type: "service", mode: "skip", env },
    });

    const planning = planServices(config, new Map(), "/shop");

    await expect(planning).rejects.toThrow("api: this version of lo1 can't fill in ${{ }}");
    await expect(planning).rejects.not.toThrow("old");
  });

  it("should accept a process", async () => {
    const plan: ServicePlan = { run: { kind: "process", command: "serve", env: { PORT: "80" } } };

    expect((await planAll(plan)).get("db")).toEqual(plan);
  });

  it("should read a plan's values from getters", async () => {
    class Database {
      get image() {
        return "db:1";
      }
    }

    const plans = await planAll(planContainers({ main: new Database() }));

    expect(plans.get("db")?.run).toEqual({
      kind: "containers",
      containers: { main: { image: "db:1" } },
    });
  });

  it("should call a plan's functions on the plan itself", async () => {
    class DatabasePlan implements ServicePlan {
      run = { kind: "process", command: "serve" } as const;
      #user = "shop";
      outputs() {
        return { user: this.#user };
      }
      dependentEnv() {
        return { DB_USER: this.#user };
      }
    }
    const from = {} as Viewpoint;

    const checked = checkPlan(new DatabasePlan());

    if (!("plan" in checked)) throw new Error(checked.problems.join());
    expect(checked.plan.outputs?.(from)).toEqual({ user: "shop" });
    expect(checked.plan.dependentEnv?.(from)).toEqual({ DB_USER: "shop" });
  });

  const reference = "${{ cache.url }}";
  it.each<[string, unknown, string]>([
    ["a process's command", { run: { kind: "process", command: `serve ${reference}` } }, "fill in"],
    [
      "a process's env",
      { run: { kind: "process", command: "serve", env: { URL: reference } } },
      "fill in",
    ],
    ["a container's command", planMain({ command: [reference] }), "fill in"],
    ["a container's entrypoint", planMain({ entrypoint: [reference] }), "fill in"],
    ["a container's environment", planMain({ environment: { URL: reference } }), "fill in"],
    ["dependentEnv", { ...planMain({}), dependentEnv: () => ({}) }, "dependentEnv"],
  ])("should refuse what this version can't do yet: %s", async (_case, plan, message) => {
    await expect(planAll(plan)).rejects.toThrow(message);
  });

  it.each<[string, unknown, string]>([
    ["no plan", undefined, "plan: Invalid input"],
    ["a plan field it doesn't know", { ...planMain({}), teardown: true }, "teardown"],
    ["outputs that aren't a function", { ...planMain({}), outputs: {} }, "plan.outputs"],
    ["a run with no kind", { run: {} }, "a plan with no kind of run"],
    ["a run field it doesn't know", { run: { ...planMain({}).run, network: "x" } }, "network"],
    ["a process with no command", { run: { kind: "process" } }, "plan.run.command"],
    ["a process field it doesn't know", { run: { kind: "process", command: "x", cwd: "/" } }, "cwd"],
    ["no main container", planContainers({ ui: { image: "ui:1" } }), 'called "main"'],
    ["a container that isn't one", planContainers({ main: null }), "plan.run.containers.main"],
    ["a container field it doesn't know", planMain({ privileged: true }), "privileged"],
    ["a container with nothing to run", planContainers({ main: {} }), "an image or a build"],
    [
      "a container name with a space",
      planContainers({ main: { image: "db:1" }, "a b": { image: "ui:1" } }),
      "containers.a b: A container's name",
    ],
    ["a command that isn't a list", planMain({ command: "serve" }), "main.command"],
    ["a list as the environment", planMain({ environment: ["A=b"] }), "main.environment"],
    ["a relative build context", planMain({ build: { context: "./db" } }), "absolute path"],
    ["a build field it doesn't know", planMain({ build: { context: "/db", ssh: [] } }), "ssh"],
    [
      "a healthcheck field it doesn't know",
      planMain({ healthcheck: { test: ["CMD", "x"], disable: true } }),
      "disable",
    ],
    ["a relative mount", planMain({ mounts: [{ path: "conf", target: "/c" }] }), "absolute path"],
    ["a mount with no target", planMain({ mounts: [{ volume: "data" }] }), "mounts.0.target"],
    [
      "a mount of both kinds",
      planMain({ mounts: [{ volume: "data", path: "/d", target: "/d" }] }),
      "either a volume or a path",
    ],
    [
      "a read-only volume",
      planMain({ mounts: [{ volume: "data", target: "/d", readOnly: true }] }),
      "Only a mount with a path",
    ],
    [
      "a volume name with a dot",
      planMain({ mounts: [{ volume: "a.b", target: "/d" }] }),
      "A volume's name",
    ],
    [
      "an unknown dependency",
      planMain({ depends_on: { cache: { condition: "service_started" } } }),
      `"cache" isn't a container`,
    ],
    [
      "a condition Compose doesn't have",
      planMain({ depends_on: { main: { condition: "healthy" } } }),
      "depends_on.main.condition",
    ],
    [
      "a port that isn't a number",
      planContainers({ main: { image: "db:1" } }, { main: { port: "5432" } }),
      "ports.main.port",
    ],
    [
      "a host port out of range",
      planContainers({ main: { image: "db:1" } }, { main: { port: 5432, hostPort: 70000 } }),
      "ports.main.hostPort",
    ],
    [
      "a port field it doesn't know",
      planContainers({ main: { image: "db:1" } }, { main: { port: 5432, protocol: "udp" } }),
      "protocol",
    ],
  ])("should refuse %s, naming the service", async (_case, plan, problem) => {
    const error: Error = await planAll(plan).then(
      () => expect.unreachable(),
      (err) => err,
    );

    expect(error.message).toContain('db (type "box")');
    expect(error.message).toContain(problem);
  });

  it("should report the problems of every service at once", async () => {
    const config = makeConfig({ db: {}, search: {} });

    await expect(planAll(planMain({ privileged: true }), config)).rejects.toThrow(
      /db \(type "box"\)[\s\S]*search \(type "box"\)/,
    );
  });

  it("should refuse a service name that Compose can't use", async () => {
    await expect(planAll(planMain({}), makeConfig({ "my db": {} }))).rejects.toThrow(
      "my db: a service that runs in containers",
    );
  });

  it.each([
    ["a Compose file has", ["db"], new Map([["db", "one in web's file"]]), "one in web's file"],
    ["the proxy has", ["lo1-shop-proxy"], undefined, "lo1's proxy"],
  ])("should refuse a service whose name %s", async (_case, names, fileServices, owner) => {
    const config = makeConfig(Object.fromEntries(names.map((name) => [name, {}])));

    await expect(planAll(planMain({}), config, fileServices)).rejects.toThrow(`as is ${owner}`);
  });

  const box = {};
  const service = { type: "service", command: "serve" };
  it.each<[string, Record<string, Partial<ServiceConfig>>, Map<string, string>, string]>([
    ["a Compose file has", { db: box }, new Map([["db-ui", "one in a file"]]), "one in a file"],
    ["the proxy has", { "lo1-shop": box }, new Map(), "lo1's proxy"],
    ["a service has", { db: box, "db-ui": service }, new Map(), 'service "db-ui"'],
    [
      "a planned service has",
      { db: box, "db-ui": box },
      new Map(),
      'container "main" of service "db-ui"',
    ],
    [
      "another planned container has",
      { db: box, "db-ui": box },
      new Map(),
      'container "ui-x" of service "db"',
    ],
  ])("should refuse a container whose name %s", async (_case, services, fileServices, owner) => {
    const container = { image: "ui:1" };
    const plan = planContainers({
      main: container,
      ui: container,
      proxy: container,
      "ui-x": container,
      x: container,
    });

    await expect(planAll(plan, makeConfig(services), fileServices)).rejects.toThrow(
      `as is ${owner}`,
    );
  });

  it("should refuse a container whose name a planned process has", async () => {
    const box: Plugin = {
      api: 1,
      plan: ({ name }) =>
        name === "db"
          ? {
              run: {
                kind: "containers",
                containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
              },
            }
          : { run: { kind: "process", command: "serve" } },
    };
    const config = makeConfig({ db: {}, "db-ui": {} });

    await expect(planServices(config, new Map([["box", box]]), "/shop")).rejects.toThrow(
      'as is service "db-ui"',
    );
  });

  it("should allow names that start with an underscore", async () => {
    const plan = planContainers({
      main: { image: "db:1", mounts: [{ volume: "_data", target: "/data" }] },
      _ui: { image: "ui:1" },
    });

    expect((await planAll(plan)).size).toBe(1);
  });

  it("should allow the name of something that doesn't run", async () => {
    const plan = planContainers({ main: { image: "db:1" }, proxy: { image: "ui:1" } });
    const config = makeConfig({ "lo1-shop": {}, "lo1-shop-proxy": { ...service, mode: "skip" } });

    const plans = await planAll(plan, { ...config, proxy: { enabled: false } as never });

    expect(plans.size).toBe(1);
  });
});
