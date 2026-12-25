import { afterEach, describe, expect, it } from "bun:test";
import type { ServicePlan, WatchSignal } from "@lo1/sdk";
import { createWorkspace, fixturePlan, hasEvent, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace;
afterEach(() => workspace?.remove());

const db = { type: "box", path: "." };
const search = { type: "box", path: ".", hostPort: 5433 };
const api = { type: "service", path: ".", port: 4000, command: "serve", dependsOn: ["db"] };

const processPlan = (): ServicePlan => ({
  run: { kind: "process", command: "serve", env: { MODE: "dev" } },
});

/** The journal without `plan` entries, since a restart may or may not plan again. */
const withoutPlans = () => workspace.journal.filter((entry) => !entry.startsWith("plan "));

describe.skip("a plugin service's lifecycle (skipped until lo1 runs, prepares and restarts plugin services)", () => {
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
      // lo1 may stop watching after an unknown action, and then `handled` never resolves.
      await Promise.race([handled, until(hasReported)]);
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

    // lo1 may stop the new process when `prepare` fails, or keep it until it shuts down.
    it("should not leave a process running after lo1 exits when prepare fails on a restart", async () => {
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

      // On exit, lo1 stops the processes it has handles for.
      for (const handle of started.handles) await handle.stop();
      expect(workspace.runningProcesses).toEqual([]);
    });
  });
});
