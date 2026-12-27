import { afterEach, describe, expect, it } from "bun:test";
import type { PrepareContext, ServicePlan, WatchSignal } from "@lo1/sdk";
import type { ContainerExecOptions } from "../../src/runner/exec";
import { createWorkspace, fixturePlan, hasEvent, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace;
afterEach(() => workspace?.remove());

const db = { type: "box", path: "." };
const search = { type: "box", path: ".", hostPort: 5433 };
const api = { type: "service", path: ".", port: 4000, command: "serve", dependsOn: ["db"] };

const processPlan = (): ServicePlan => ({
  run: { kind: "process", command: "serve", env: { MODE: "dev" } },
});

/** The journal without `plan` entries, for tests that are about the rest. */
const withoutPlans = () => workspace.journal.filter((entry) => !entry.startsWith("plan "));

describe("a plugin service's lifecycle", () => {
  it("should start a dependent only once the service is prepared", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name }) => {
          workspace.journal.push(`prepare ${name}`);
          await Bun.sleep(5);
          workspace.journal.push(`prepared ${name}`);
        },
      },
      services: { db, api },
    });

    await workspace.up();

    expect(withoutPlans()).toEqual([
      "beforeStart db",
      "up db",
      "healthy db",
      "prepare db",
      "prepared db",
      "start api",
    ]);
  });

  it("should prepare a dependency before a dependent plugin's beforeStart", async () => {
    workspace = await createWorkspace({
      services: { db, search: { ...search, dependsOn: ["db"] } },
    });

    await workspace.up();

    const { journal } = workspace;
    expect(journal).toContain("prepare db");
    expect(journal.indexOf("beforeStart search")).toBeGreaterThan(journal.indexOf("prepare db"));
  });

  it("should run the user's preStart hook before beforeStart", async () => {
    workspace = await createWorkspace({
      services: { db: { ...db, hooks: { preStart: "npm install" } } },
    });

    await workspace.up();

    expect(withoutPlans().slice(0, 3)).toEqual(["preStart db", "beforeStart db", "up db"]);
  });

  it("should run a process the plugin describes, then prepare it", async () => {
    workspace = await createWorkspace({ plugin: { plan: processPlan }, services: { db } });

    await workspace.up();

    expect(withoutPlans()).toEqual(["beforeStart db", "start db", "prepare db"]);
    expect(workspace.processes.db).toMatchObject({ command: "serve", env: { MODE: "dev" } });
  });

  it("should give prepare the outputs with addresses that work from the host", async () => {
    let outputs: Record<string, string> = {};
    workspace = await createWorkspace({
      plugin: { prepare: async (context) => void (outputs = context.outputs) },
      services: { db: { ...db, hostPort: 54329 } },
    });

    await workspace.up();

    expect(outputs).toEqual({ url: "fixture://localhost:54329" });
  });

  it("should not plan or run a skipped service, but still start its dependents", async () => {
    workspace = await createWorkspace({ services: { db: { ...db, mode: "skip" }, api } });

    await workspace.up();

    expect(workspace.journal).toEqual(["start api"]);
  });

  it("should stop when a step fails, naming the service and step, and start no dependents", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ step }) =>
          step("create index", async () => {
            throw new Error("disk full");
          }),
      },
      services: { db, api },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "create index", "disk full"));

    expect(withoutPlans()).toEqual(["beforeStart db", "up db", "healthy db"]);
  });

  it("should stop a process whose prepare fails", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: processPlan,
        prepare: async () => {
          throw new Error("disk full");
        },
      },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "disk full"));

    expect(workspace.journal).toContain("start db");
    expect(workspace.runningProcesses).toEqual([]);
  });

  it("should start neither a service whose beforeStart fails nor its dependents", async () => {
    workspace = await createWorkspace({
      plugin: {
        beforeStart: async () => {
          throw new Error("no template");
        },
      },
      services: { db, api },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "no template"));

    expect(withoutPlans()).toEqual([]);
  });

  it("should abort a prepare under way and stop what's running when interrupted", async () => {
    const interrupt = new AbortController();
    let aborted = false;
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            });
            interrupt.abort();
          }),
      },
      services: {
        cache: { type: "service", path: ".", command: "cache" },
        db: { ...db, dependsOn: ["cache"] },
        api,
      },
    });

    await expect(workspace.up({ signal: interrupt.signal })).rejects.toThrow();

    expect(aborted).toBe(true);
    expect(workspace.journal).toContain("stop cache");
    expect(workspace.journal).not.toContain("start api");
  });

  it("should prepare the services of one layer at the same time", async () => {
    let waiting = 0;
    let release = () => {};
    const bothPreparing = new Promise<void>((resolve) => (release = resolve));
    workspace = await createWorkspace({
      plugin: {
        // Each waits for the other, so preparing them one at a time would hang.
        prepare: async () => {
          waiting += 1;
          if (waiting === 2) release();
          await bothPreparing;
        },
      },
      services: { db, search },
    });

    await workspace.up();

    expect(waiting).toBe(2);
  });

  it("should start and wait for every container in the plan", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: {
            kind: "containers",
            containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
          },
        }),
      },
      services: { db },
    });

    await workspace.up();

    const prepared = workspace.journal.indexOf("prepare db");
    const beforePrepare = workspace.journal.slice(0, prepared);
    expect(beforePrepare).toEqual(
      expect.arrayContaining(["up db", "up db-ui", "healthy db", "healthy db-ui"]),
    );
  });

  // The plan has no outputs, since a `url` output would replace this one.
  it("should give host processes the port a plugin publishes on the host", async () => {
    workspace = await createWorkspace({
      plugin: { plan: () => ({ run: fixturePlan({ hostPort: 54329 }).run }) },
      services: { db, api },
    });

    await workspace.up();

    expect(workspace.processes.api.env.LO1_SERVICE_DB_URL).toBe("http://localhost:54329");
  });

  it("should report a step once it's done, though another service in the layer fails", async () => {
    let eventsBeforeDone = Infinity;
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ name, step }) =>
          step(`load ${name} data`, async () => {
            if (name === "db") throw new Error("disk full");
            await Bun.sleep(5);
            eventsBeforeDone = workspace.events.length;
          }),
      },
      services: { db, search },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "disk full"));

    expect(hasEvent(workspace.events.slice(eventsBeforeDone), "load search data")).toBe(true);
  });

  it("should show a failure at once when another service in the layer is still starting", async () => {
    const interrupt = new AbortController();
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name }) => {
          if (name === "db") throw new Error("disk full");
          await new Promise(() => {});
        },
      },
      services: { db, search },
    });

    const starting = workspace.up({ signal: interrupt.signal });
    starting.catch(() => {});
    const errors = () => workspace.events.filter((event) => event.kind === "error");
    for (let i = 0; i < 200 && errors().length === 0; i++) await Bun.sleep(5);
    interrupt.abort();
    await expect(starting).rejects.toThrow();

    expect(errors()).toHaveLength(1);
    expect(hasEvent(errors(), "db", "disk full", "Waiting for search")).toBe(true);
  });

  it("should show every failure once when several services in a layer fail", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name }) => {
          if (name === "search") await Bun.sleep(5);
          throw new Error(`${name} disk full`);
        },
      },
      services: { db, search },
    });

    await expect(workspace.up()).rejects.toThrow("search disk full");

    const errors = workspace.events.filter((event) => event.kind === "error");
    expect(errors).toHaveLength(1);
    expect(hasEvent(errors, "db disk full")).toBe(true);
  });

  it("should not show a failure twice when nothing else is starting", async () => {
    workspace = await createWorkspace({
      plugin: { prepare: () => Promise.reject(new Error("disk full")) },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow("disk full");

    expect(workspace.events.filter((event) => event.kind === "error")).toEqual([]);
  });

  it("should name the innermost step that failed", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ step }) =>
          step("load data", () =>
            step("create index", async () => {
              throw new Error("disk full");
            }),
          ),
      },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow('failed in prepare at "create index": disk full');
  });

  // An unhandled rejection fails the test, as it would crash lo1.
  it("should report a step that fails when the plugin didn't wait for it", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ step }) => {
          void step("load samples", async () => {
            throw new Error("offline");
          });
          await Bun.sleep(5);
        },
      },
      services: { db },
    });

    await workspace.up();

    expect(hasEvent(workspace.events, "load samples", "offline")).toBe(true);
  });

  it("should count a step as done, whatever else a JavaScript plugin returns from it", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ step }) => step("load", async () => ({ stdout: "hunter2" }) as unknown as "done"),
      },
      services: { db },
    });

    await workspace.up();

    expect(workspace.events).toContainEqual(expect.objectContaining({ kind: "step", result: "done" }));
    expect(hasEvent(workspace.events, "hunter2")).toBe(false);
  });

  it.each<[string, unknown, string]>([
    [
      "an error with no message, only the errors in it",
      new AggregateError([new Error("connect ECONNREFUSED ::1:5432")]),
      "connect ECONNREFUSED ::1:5432",
    ],
    [
      "an error whose cause has the reason",
      new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }),
      "fetch failed: connect ECONNREFUSED",
    ],
    ["an object", { code: 7 }, "code: 7"],
    ["an object that can't become text", Object.create(null), "null prototype"],
  ])("should give the reason when a plugin throws %s", async (_case, thrown, reason) => {
    workspace = await createWorkspace({
      plugin: { prepare: () => Promise.reject(thrown) },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions('"db"', "failed in prepare: ", reason));
  });

  it("should report a step that had nothing to do", async () => {
    workspace = await createWorkspace({
      plugin: { prepare: ({ step }) => step("create bucket", async () => "unchanged") },
      services: { db },
    });

    await workspace.up();

    expect(hasEvent(workspace.events, "create bucket", "unchanged")).toBe(true);
  });

  it("should report a step's error and carry on when the plugin catches it", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ step }) =>
          step("load samples", async () => {
            throw new Error("offline");
          }).catch(() => {}),
      },
      services: { db, api },
    });

    await workspace.up();

    expect(hasEvent(workspace.events, "load samples", "offline")).toBe(true);
    expect(workspace.journal).toContain("start api");
  });

  it("should name the service when its plugin fails outside a step", async () => {
    workspace = await createWorkspace({
      plugin: { prepare: () => Promise.reject(new Error("disk full")) },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(
      'Service "db" (type "box") failed in prepare: disk full',
    );
  });

  it("should not wait for a plugin that ignores an interrupt", async () => {
    const interrupt = new AbortController();
    workspace = await createWorkspace({
      plugin: {
        prepare: () => {
          interrupt.abort();
          return new Promise(() => {});
        },
      },
      services: { db, api },
    });

    await expect(workspace.up({ signal: interrupt.signal })).rejects.toThrow("Startup aborted");

    expect(workspace.journal).not.toContain("start api");
  });

  it("should start no more steps once interrupted", async () => {
    const interrupt = new AbortController();
    const ran: string[] = [];
    const finished = Promise.withResolvers<void>();
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ step }) => {
          try {
            await step("first", async () => {
              ran.push("first");
              interrupt.abort();
            });
            await step("second", async () => void ran.push("second"));
          } finally {
            finished.resolve();
          }
        },
      },
      services: { db },
    });

    await expect(workspace.up({ signal: interrupt.signal })).rejects.toThrow("Startup aborted");
    await finished.promise;

    expect(ran).toEqual(["first"]);
  });

  it("should not report the step that an interrupt stopped as failed", async () => {
    const interrupt = new AbortController();
    const finished = Promise.withResolvers<void>();
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ step, signal }) =>
          step("load", async () => {
            interrupt.abort();
            signal.throwIfAborted();
          }).finally(finished.resolve),
      },
      services: { db },
    });

    await expect(workspace.up({ signal: interrupt.signal })).rejects.toThrow("Startup aborted");
    await finished.promise;

    expect(workspace.events.filter((event) => event.kind === "step")).toEqual([]);
  });

  it("should not call beforeStart, or report a failure, once interrupted", async () => {
    const interrupt = new AbortController();
    const called: string[] = [];
    workspace = await createWorkspace({
      plugin: {
        // Interrupts once the layer's services are on their way.
        beforeStart: async ({ name }) => {
          called.push(name);
          interrupt.abort();
        },
      },
      services: { db, search },
    });

    await expect(workspace.up({ signal: interrupt.signal })).rejects.toThrow("Startup aborted");

    expect(called).toEqual(["db"]);
    expect(workspace.events.filter((event) => event.kind === "error")).toEqual([]);
  });

  it("should give prepare a process's own port, and no proxy URL when the proxy is off", async () => {
    let seen: Record<string, string> = {};
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          ...processPlan(),
          outputs: ({ address, proxyUrl }) => ({
            port: String(address().port),
            proxyUrl: String(proxyUrl),
          }),
        }),
        prepare: async ({ outputs }) => void (seen = outputs),
      },
      services: { db: { ...db, port: 7000 } },
    });

    await workspace.up();

    expect(seen).toEqual({ port: "7000", proxyUrl: "undefined" });
  });

  it("should run the user's postStart hook once the service is prepared", async () => {
    workspace = await createWorkspace({
      services: { db: { ...db, hooks: { postStart: "./check.sh" } } },
    });

    await workspace.up();

    expect(withoutPlans().slice(-2)).toEqual(["prepare db", "postStart db"]);
  });

  it("should let the service's own env replace what the plan gives a process", async () => {
    workspace = await createWorkspace({
      plugin: { plan: processPlan },
      services: { db: { ...db, env: { MODE: "test" } } },
    });

    await workspace.up();

    expect(workspace.processes.db.env.MODE).toBe("test");
  });

  describe("exec", () => {
    const uiPlan = (): ServicePlan => ({
      run: {
        kind: "containers",
        containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
      },
    });

    it("should run a command in the container the plugin names, and return its output", async () => {
      const calls: ContainerExecOptions[] = [];
      let result: unknown;
      workspace = await createWorkspace({
        plugin: {
          plan: uiPlan,
          prepare: async ({ exec }) => {
            result = await exec("ui", ["load", "-"], { input: "rows", env: { MODE: "fast" } });
          },
        },
        execInContainer: async (options) => {
          calls.push(options);
          return { stdout: "loaded", stderr: "" };
        },
        services: { db },
      });

      await workspace.up();

      expect(calls).toMatchObject([
        { service: "db-ui", argv: ["load", "-"], input: "rows", env: { MODE: "fast" } },
      ]);
      expect(calls[0].signal).toBeInstanceOf(AbortSignal);
      expect(result).toEqual({ stdout: "loaded", stderr: "" });
    });

    it.each([
      ["a container the plan doesn't have", uiPlan, "web", {}, 'no container "web", only: main, ui'],
      ["a service that's a process", processPlan, "main", {}, "runs as a process"],
      ["an init task's finished container", uiPlan, "main", { initTask: true }, "has finished"],
    ])("should refuse %s", async (_case, plan, container, settings, message) => {
      workspace = await createWorkspace({
        plugin: { plan, prepare: async ({ exec }) => void (await exec(container, ["ls"])) },
        services: { db: { ...db, ...settings } },
      });

      await expect(workspace.up()).rejects.toThrow(mentions("db", message));
    });
  });

  describe("of an init task", () => {
    const task = { ...db, initTask: true };

    it("should wait for the main container to finish and the others to be healthy, then prepare it", async () => {
      workspace = await createWorkspace({
        plugin: {
          plan: () => ({
            run: {
              kind: "containers",
              containers: { main: { image: "migrate:1" }, cache: { image: "cache:1" } },
            },
          }),
        },
        services: { db: task, api },
      });

      await workspace.up();

      expect(withoutPlans()).toEqual([
        "beforeStart db",
        "up db",
        "up db-cache",
        "finished db",
        "healthy db-cache",
        "prepare db",
        "start api",
      ]);
    });

    it("should wait for a process to finish, then prepare it", async () => {
      workspace = await createWorkspace({
        plugin: { plan: processPlan },
        services: { db: task, api },
      });
      workspace.exitCodes.db = 0;

      await workspace.up();

      expect(withoutPlans()).toEqual(["beforeStart db", "start db", "prepare db", "start api"]);
    });

    it.each([
      ["process", processPlan],
      ["container", fixturePlan],
    ])("should not prepare a %s that fails, or start its dependents", async (_kind, plan) => {
      workspace = await createWorkspace({
        plugin: { plan: () => plan() },
        services: { db: task, api },
      });
      workspace.exitCodes.db = 2;

      await expect(workspace.up()).rejects.toThrow('"db" exited with code 2');

      expect(workspace.journal).not.toContain("prepare db");
      expect(workspace.journal).not.toContain("start api");
    });
  });

  it.each([
    ["resolve", ({ resolve }: PrepareContext) => void resolve("${{ db.url }}"), "references"],
    [
      "exec's env",
      ({ exec }: PrepareContext) => exec("main", ["ls"], { env: { URL: "${{ db.url }}" } }),
      "references",
    ],
    ["task", ({ task }: PrepareContext) => task({ command: "migrate" }), "tasks"],
  ])("should say that this version can't do what %s needs", async (_case, use, message) => {
    workspace = await createWorkspace({
      plugin: { prepare: async (context) => void (await use(context)) },
      services: { db },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "This version of lo1", message));
  });

  // Stopping a container isn't in the journal, so `preStop` marks when the old one goes.
  describe.each([
    ["container", fixturePlan, ["recreate db", "healthy db"]],
    ["process", processPlan, ["stop db", "start db"]],
  ] as const)("on a restart of a %s", (_kind, plan, replace) => {
    const hooks = { preStart: "npm install", preStop: "./drain.sh" };

    it("should run beforeStart while the old instance is up, then replace and prepare it", async () => {
      workspace = await createWorkspace({
        plugin: { plan: () => plan() },
        services: { db: { ...db, hooks } },
      });
      const started = await workspace.up();
      workspace.journal.length = 0;

      await workspace.restart("db", started);

      expect(withoutPlans()).toEqual([
        "preStart db",
        "beforeStart db",
        "preStop db",
        ...replace,
        "prepare db",
      ]);
    });

    it("should leave the old instance running when beforeStart fails", async () => {
      let isRestarting = false;
      workspace = await createWorkspace({
        plugin: {
          plan: () => plan(),
          beforeStart: async () => {
            if (isRestarting) throw new Error("no template");
          },
        },
        services: { db: { ...db, hooks } },
      });
      const started = await workspace.up();
      workspace.journal.length = 0;
      isRestarting = true;

      await expect(workspace.restart("db", started)).rejects.toThrow(mentions("no template"));

      expect(withoutPlans()).toEqual(["preStart db"]);
    });
  });

  it("should leave the old containers running when Compose can't read the new ones", async () => {
    let isRestarting = false;
    workspace = await createWorkspace({
      services: { db },
      checkComposeYaml: async () => {
        if (isRestarting) throw new Error("invalid healthcheck");
      },
    });
    const started = await workspace.up();
    workspace.journal.length = 0;
    isRestarting = true;

    await expect(workspace.restart("db", started)).rejects.toThrow("invalid healthcheck");

    expect(withoutPlans()).toEqual([]);
  });

  it("should give preStop the variables that the old process was started with", async () => {
    let key = "old";
    const plan = (): ServicePlan => ({
      run: { kind: "process", command: "serve", env: { KEY: key } },
    });
    const hooks = { preStop: "./save.sh" };
    workspace = await createWorkspace({ plugin: { plan }, services: { db: { ...db, hooks } } });
    const started = await workspace.up();
    key = "new";

    await workspace.restart("db", started);

    expect(workspace.hookEnv["db:preStop"].KEY).toBe("old");
    expect(workspace.processes.db.env.KEY).toBe("new");
  });

  describe("when its plugin plans something else on a restart", () => {
    const containers = { main: { image: "db:1" } };
    const ports = { main: { port: 5432 } };

    /** Starts `db` and `cache` with one plan, then restarts `db` once its plugin gives another. */
    async function restartWith(before: ServicePlan["run"], after: ServicePlan["run"]) {
      let run = before;
      workspace = await createWorkspace({
        plugin: {
          plan: ({ name }) => ({
            run: name === "db" ? run : { kind: "containers", containers: { main: { image: "cache:1" } } },
          }),
        },
        services: { db, cache: { type: "box", path: "." } },
      });
      const started = await workspace.up();
      const composeBefore = await workspace.composeFile();
      workspace.journal.length = 0;
      run = after;
      return { composeBefore, restarting: workspace.restart("db", started) };
    }

    it("should replace only that service's containers in the Compose file", async () => {
      const newer = { main: { image: "db:2", mounts: [{ volume: "data", target: "/data" }] } };

      const { composeBefore, restarting } = await restartWith(
        { kind: "containers", containers, ports },
        { kind: "containers", containers: newer, ports },
      );
      await restarting;

      const { services, volumes } = await workspace.composeFile();
      expect(services.db).toMatchObject({ image: "db:2", ports: ["5432:5432"] });
      expect(volumes).toEqual({ "db.data": {} });
      expect(services.cache).toEqual(composeBefore.services.cache);
      expect(workspace.journal).toContain("recreate db");
      expect(workspace.journal).not.toContain("recreate cache");
    });

    it.each([
      ["a port", { kind: "containers", containers, ports: { main: { port: 5432, hostPort: 5433 } } }, "ports"],
      ["the set of containers", { kind: "containers", containers: { ...containers, ui: { image: "ui:1" } }, ports }, "set of containers"],
      ["containers for a process", { kind: "process", command: "serve" }, "to a process"],
    ] as const)("should refuse to change %s, and leave the service as it is", async (_case, after, reason) => {
      const { composeBefore, restarting } = await restartWith({ kind: "containers", containers, ports }, after);

      await expect(restarting).rejects.toThrow(mentions('"db"', reason, "needs lo1 up to run again"));

      expect(workspace.journal).toEqual([]);
      expect(await workspace.composeFile()).toEqual(composeBefore);
    });
  });

  it.each([
    ["lo1 up didn't start it with a plugin", { type: "service", path: ".", command: "serve" }, db],
    ["a plugin no longer runs it", db, { type: "service", path: ".", command: "serve" }],
  ])("should refuse a restart when %s", async (reason, before, after) => {
    workspace = await createWorkspace({ services: { db: before } });
    const started = await workspace.up();
    workspace.journal.length = 0;
    const service = { mode: "dev" as const, dependsOn: [], initTask: false, ...after };
    const config = { ...started.config, services: { db: service } };

    await expect(workspace.restart("db", { ...started, config })).rejects.toThrow(mentions("db", reason, "lo1 up"));

    expect(workspace.journal.filter((entry) => !entry.startsWith("plan"))).toEqual([]);
  });

  describe("while watching", () => {
    /** Gives up after a second, so a failing test doesn't leave it polling. */
    async function until(condition: () => boolean) {
      for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
    }

    /** Yields each signal once lo1 has dealt with the one before, then resolves `handled`. */
    function watchFor(actions: WatchSignal["action"][]) {
      const handled = Promise.withResolvers<void>();
      async function* watch({ signal }: { signal: AbortSignal }): AsyncGenerator<WatchSignal> {
        for (const action of actions) yield { action, reason: "seed changed" };
        handled.resolve();
        if (signal.aborted) return;
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
      }
      return { watch, handled: handled.promise };
    }

    it.each([
      ["only prepare a service", "prepare", ["prepare db"]],
      [
        "restart and prepare a service",
        "restart",
        ["beforeStart db", "recreate db", "healthy db", "prepare db"],
      ],
    ] as const)("should %s when its watcher asks", async (_case, action, expected) => {
      const { watch, handled } = watchFor([action]);
      workspace = await createWorkspace({ plugin: { watch }, services: { db } });
      const started = await workspace.up();
      workspace.journal.length = 0;

      const watcher = workspace.watch(started);
      await handled;
      await watcher.stop();

      expect(withoutPlans()).toEqual([...expected]);
    });

    it("should report an unknown action as an error, and leave the service as it is", async () => {
      const unknownAction = "rebuild" as WatchSignal["action"];
      const { watch, handled } = watchFor([unknownAction]);
      workspace = await createWorkspace({ plugin: { watch }, services: { db } });
      const started = await workspace.up();
      workspace.journal.length = 0;
      const hasReported = () => {
        const errors = workspace.events.filter((event) => event.kind === "error");
        return hasEvent(errors, "db", unknownAction);
      };

      const watcher = workspace.watch(started);
      await handled;
      await watcher.stop();

      expect(hasReported()).toBe(true);
      expect(withoutPlans()).toEqual([]);
    });

    it("should report a prepare that fails, and keep watching", async () => {
      const { watch } = watchFor(["prepare", "prepare"]);
      const expectedRuns = ["on up", "failed", "after the failure"];
      const runs: string[] = [];
      workspace = await createWorkspace({
        plugin: {
          watch,
          prepare: async () => {
            const run = expectedRuns[runs.length];
            runs.push(run);
            if (run === "failed") throw new Error("bad seed");
          },
        },
        services: { db },
      });
      const started = await workspace.up();

      const watcher = workspace.watch(started);
      // If lo1 stops watching, the last run never comes.
      await until(() => runs.length === expectedRuns.length);
      await watcher.stop();

      expect(hasEvent(workspace.events, "db", "bad seed")).toBe(true);
      expect(runs).toEqual(expectedRuns);
    });

    it("should keep the new process when prepare fails on a restart, until lo1 exits", async () => {
      const { watch } = watchFor(["restart"]);
      let prepares = 0;
      workspace = await createWorkspace({
        plugin: {
          watch,
          plan: processPlan,
          prepare: async () => {
            prepares += 1;
            if (prepares === 2) throw new Error("bad seed");
          },
        },
        services: { db },
      });
      const started = await workspace.up();

      const watcher = workspace.watch(started);
      await until(() => prepares === 2);
      await watcher.stop();
      const starts = workspace.journal.filter((entry) => entry === "start db");
      expect(starts).toHaveLength(2);
      expect(workspace.runningProcesses).toEqual(["db"]);

      // On exit, lo1 stops the processes it has handles for.
      for (const handle of started.handles) await handle.stop();
      expect(workspace.runningProcesses).toEqual([]);
    });
  });
});
