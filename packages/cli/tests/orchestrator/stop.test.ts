import { describe, it, expect, mock } from "bun:test";
import { resolve, join } from "node:path";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { startProcess } from "../../src/runner/process";
import {
  stopHostProcesses,
  stopWorkspace,
  hydrateHandles,
  runServicePreStop,
  type StopDeps,
} from "../../src/orchestrator/stop";
import type { ServiceHandle } from "../../src/orchestrator/service";
import { readState, writeState } from "../../src/orchestrator/state";
import type { WorkspaceState, OrchestratorEvent } from "../../src/orchestrator/types";
import { buildEndpointRegistry } from "../../src/discovery/registry";
import type { WorkspaceConfig } from "@lo1/sdk";

const sampleState: WorkspaceState = {
  workspaceName: "my-platform",
  projectName: "lo1-my-platform",
  fileArgs: [".lo1/docker-compose.yml"],
  workspaceDir: "/workspace",
  services: {
    "users-api": { runner: "container", containerId: "abc123" },
    "web": { runner: "process", pid: 12345 },
    "db": { runner: "compose" },
  },
};

/** Higher than any system gives a process. */
const EXITED_PID = 99_999_999;

function makeDeps(overrides: Partial<StopDeps> = {}): StopDeps {
  return {
    loadConfig: mock(() =>
      Promise.resolve({
        version: "1" as const,
        name: "my-platform",
        services: {},
      }),
    ),
    composeDown: mock(() => Promise.resolve()),
    executeHook: mock((_name, _cmd, _opts) =>
      Promise.resolve({ exitCode: 0, hookName: _name }),
    ),
    readState: mock(() => Promise.resolve(sampleState)),
    removeState: mock(() => Promise.resolve()),
    removeNetwork: mock(() => Promise.resolve()),
    removeVolumes: mock(() => Promise.resolve([])),
    exec: mock(() => Promise.resolve({ stdout: "", stderr: "" })),
    planTimeoutMs: 5000,
    ...overrides,
  };
}

describe("stopWorkspace", () => {
  it("should read state file on startup", async () => {
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(deps.readState).toHaveBeenCalledWith("/workspace");
  });

  it("should be a no-op when state file is missing", async () => {
    const deps = makeDeps({
      readState: mock(() => Promise.resolve(null)),
    });
    const events: OrchestratorEvent[] = [];

    await stopWorkspace(
      { workspaceDir: "/workspace", onEvent: (e) => events.push(e) },
      deps,
    );

    expect(deps.composeDown).not.toHaveBeenCalled();
    expect(deps.removeState).not.toHaveBeenCalled();
    expect(events.some((e) => e.kind === "phase" && e.phase.includes("No running"))).toBe(true);
  });

  describe("when the workspace has already stopped", () => {
    async function stopAgain(clean: boolean, overrides: Partial<StopDeps> = {}) {
      const deps = makeDeps({ readState: mock(() => Promise.resolve(null)), ...overrides });
      const phases: string[] = [];
      const onEvent = (e: OrchestratorEvent) => e.kind === "phase" && phases.push(e.phase);
      await stopWorkspace({ workspaceDir: "/workspace", clean, onEvent }, deps);
      return { deps, phases };
    }

    it("should remove the volumes it kept when asked to clean, and name them", async () => {
      const removeVolumes = mock((_project: string) =>
        Promise.resolve(["lo1-my-platform_db.data", "b"]),
      );

      const { phases } = await stopAgain(true, { removeVolumes });

      expect(removeVolumes.mock.calls).toEqual([["lo1-my-platform"]]);
      expect(phases.at(-1)).toBe("Removed volumes: lo1-my-platform_db.data, b");
    });

    it("should say when there are no volumes to remove", async () => {
      const { phases } = await stopAgain(true);

      expect(phases.at(-1)).toBe("Nothing is running, and there are no volumes to remove");
    });

    it("should keep the volumes when not asked to clean", async () => {
      const { deps, phases } = await stopAgain(false);

      expect(deps.removeVolumes).not.toHaveBeenCalled();
      expect(phases.at(-1)).toBe("No running workspace found");
    });

    it("should fail when it can't read which workspace to clean", async () => {
      const loadConfig = mock(() => Promise.reject(new Error("lo1.yaml is invalid")));

      await expect(stopAgain(true, { loadConfig })).rejects.toThrow("lo1.yaml is invalid");
    });
  });

  it("should stop the services it started when the state file has gone missing", async () => {
    const deps = makeDeps({ readState: mock(() => Promise.resolve(null)) });
    const stop = mock(() => Promise.resolve());
    const handle: ServiceHandle = { serviceName: "web", type: "process", running: true, stop };

    await stopWorkspace({ workspaceDir: "/workspace", handles: [handle] }, deps);

    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("should call preStop workspace hook when defined", async () => {
    const deps = makeDeps({
      loadConfig: mock(() =>
        Promise.resolve({
          version: "1" as const,
          name: "my-platform",
          services: {},
          hooks: { preStop: "echo bye" },
        }),
      ),
    });

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(deps.executeHook).toHaveBeenCalledTimes(1);
    const [hookName, command] = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0];
    expect(hookName).toBe("workspace:preStop");
    expect(command).toBe("echo bye");
  });

  it("should report a workspace preStop hook that fails, and still shut everything down", async () => {
    const deps = makeDeps({
      loadConfig: mock(() =>
        Promise.resolve({
          version: "1" as const,
          name: "my-platform",
          services: {},
          hooks: { preStop: "exit 1" },
        }),
      ),
      executeHook: mock(() => Promise.reject(new Error("exited with code 1"))),
    });
    const stop = mock(() => Promise.resolve());
    const handle: ServiceHandle = { serviceName: "web", type: "process", running: true, stop };
    const events: OrchestratorEvent[] = [];

    await stopWorkspace(
      { workspaceDir: "/workspace", handles: [handle], onEvent: (event) => events.push(event) },
      deps,
    );

    expect(events).toContainEqual({
      kind: "error",
      message: "The workspace's preStop hook failed: exited with code 1",
    });
    expect(stop).toHaveBeenCalled();
    expect(deps.composeDown).toHaveBeenCalled();
    expect(deps.removeState).toHaveBeenCalled();
  });

  it("should run a service's preStop hook in its directory before stopping it", async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      loadConfig: mock(() =>
        Promise.resolve({
          version: "1" as const,
          name: "my-platform",
          services: {
            web: {
              type: "app",
              path: "./web",
              port: 4000,
              mode: "dev" as const,
              dependsOn: [],
              initTask: false,
              hooks: { preStop: "./drain.sh" },
            },
          },
        }),
      ),
      executeHook: mock((name, _cmd, _opts) => {
        calls.push(`hook:${name}`);
        return Promise.resolve({ exitCode: 0, hookName: name });
      }),
    });
    const handle: ServiceHandle = {
      serviceName: "web",
      type: "process",
      pid: 12345,
      running: true,
      stop: mock(async () => {
        calls.push("stop:web");
      }),
    };

    await stopWorkspace({ workspaceDir: "/workspace", handles: [handle] }, deps);

    expect(calls).toEqual(["hook:web:preStop", "stop:web"]);
    const opts = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0][2];
    expect(opts.cwd).toBe(resolve("/workspace", "web"));
    expect(opts.env.LO1_SERVICE_NAME).toBe("web");
  });

  describe("a preStop hook of a process that a plugin planned", () => {
    /** Stops `search` as `lo1 down` does, with only `lo1.yaml` and the state file to go by. */
    async function stopSearch(
      plugin: string,
      {
        handles,
        planTimeoutMs = 5000,
        dependsOn = [],
      }: { handles?: ServiceHandle[]; planTimeoutMs?: number; dependsOn?: string[] } = {},
    ) {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-stop-")));
      try {
        await writeFile(join(dir, "box.mjs"), plugin);
        const hooks = { preStop: "./save.sh" };
        const service = { path: ".", mode: "dev" as const, dependsOn: [], initTask: false };
        const events: OrchestratorEvent[] = [];
        const deps = makeDeps({
          planTimeoutMs,
          loadConfig: async () => ({
            version: "1",
            name: "shop",
            plugins: { box: "./box.mjs" },
            services: {
              search: { ...service, type: "box", hooks, env: { MODE: "own" }, dependsOn },
              ...Object.fromEntries(dependsOn.map((name) => [name, { ...service, type: "box" }])),
            },
          }),
          readState: async () => ({
            ...sampleState,
            workspaceDir: dir,
            services: { search: { runner: "process" } },
            plannedServices: Object.fromEntries(
              ["search", ...dependsOn].map((name) => [name, { kind: "process" }]),
            ),
          }),
        });

        await stopWorkspace(
          { workspaceDir: dir, handles, onEvent: (event) => events.push(event) },
          deps,
        );

        const [, , { env, omit }] = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0];
        expect(deps.composeDown).toHaveBeenCalled();
        return { env, omit, events };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("should get the variables from the plan, though the service's own win", async () => {
      const { env } = await stopSearch(`export default () => ({
        api: 1,
        plan: () => ({ run: { kind: "process", command: "x", env: { KEY: "k", MODE: "plan" } } }),
      });`);

      expect(env).toMatchObject({ KEY: "k", MODE: "own" });
    });

    it("should get what the process was started with when lo1 up stops it", async () => {
      const handle: ServiceHandle = {
        serviceName: "search",
        type: "process",
        running: true,
        env: { KEY: "started with" },
        omit: ["DB"],
        stop: async () => {},
      };

      const { env, omit, events } = await stopSearch(`throw new Error("not needed");`, {
        handles: [handle],
      });

      expect(env.KEY).toBe("started with");
      expect(omit).toEqual(["DB"]);
      expect(events.filter(({ kind }) => kind === "error")).toEqual([]);
    });

    it("should still run, and say what's missing, when the plugin fails", async () => {
      const { env, events } = await stopSearch(`throw new Error("no such file");`);

      expect(env.KEY).toBeUndefined();
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/preStop hook of "search" runs without.*no such file/s),
      });
    });

    it("should not get a dependency's value that its own plan might replace", async () => {
      const { env, omit, events } = await stopSearch(
        `export default () => ({
          api: 1,
          plan: ({ name }) => {
            if (name === "search") throw new Error("no such file");
            const run = { kind: "process", command: "x" };
            return { run, dependentEnv: () => ({ DATABASE_URL: "from db" }) };
          },
        });`,
        { dependsOn: ["db"] },
      );

      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(omit).toEqual(["DATABASE_URL"]);
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/runs without the variables that plugins set for it/),
      });
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/runs without DATABASE_URL: the service's own plan might/),
      });
    });

    it("should run without a variable that two dependencies disagree on", async () => {
      const { env, omit, events } = await stopSearch(
        `export default () => ({
          api: 1,
          plan: ({ name }) => ({
            run: { kind: "process", command: "x" },
            dependentEnv: () => ({ DATABASE_URL: name }),
          }),
        });`,
        { dependsOn: ["orders", "users"] },
      );

      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(omit).toEqual(["DATABASE_URL"]);
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/runs without DATABASE_URL: "orders" and "users" set it/),
      });
    });

    it("should say when one dependency's variables fail, and still get another's", async () => {
      const { env, events } = await stopSearch(
        `export default () => ({
          api: 1,
          plan: ({ name }) => ({
            run: { kind: "process", command: "x" },
            dependentEnv: () => {
              if (name === "db") throw new Error("no password");
              return { CACHE_URL: "redis://cache" };
            },
          }),
        });`,
        { dependsOn: ["db", "cache"] },
      );

      expect(env.CACHE_URL).toBe("redis://cache");
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/without the variables that "db" sets.*: no password/),
      });
    });

    it("should still run when the plugin never finishes planning", async () => {
      const { env, events } = await stopSearch(
        `export default () => ({ api: 1, plan: () => new Promise(() => {}) });`,
        { planTimeoutMs: 20 },
      );

      expect(env.MODE).toBe("own");
      expect(events).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/runs without.*took longer than/),
      });
    });
  });

  describe("a preStop hook that refers to a plugin's service", () => {
    /** Stops `api` as `lo1 down` does, with only `lo1.yaml` and the state file to go by. */
    async function stopApi(plugin: string, state: Partial<WorkspaceState> = {}) {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-stop-")));
      try {
        await writeFile(join(dir, "box.mjs"), plugin);
        const service = { path: ".", mode: "dev" as const, initTask: false };
        const events: OrchestratorEvent[] = [];
        const ports = { main: { container: "db", port: 5432, hostPort: 15432 } };
        const deps = makeDeps({
          loadConfig: async () => ({
            version: "1",
            name: "shop",
            plugins: { box: "./box.mjs" },
            services: {
              db: { ...service, type: "box", dependsOn: [] },
              cache: { ...service, type: "service", port: 6379, scheme: "redis", dependsOn: [] },
              api: {
                ...service,
                type: "service",
                dependsOn: ["db"],
                hooks: { preStop: "./save.sh" },
                env: { DB: "${{ db.url }}", CACHE: "${{ cache.url }}" },
              },
            },
          }),
          readState: async () => ({
            ...sampleState,
            workspaceDir: dir,
            services: { api: { runner: "process" } },
            plannedServices: {
              db: { kind: "containers", containers: ["db"], ports, setsUrl: true },
            },
            ...state,
          }),
        });

        await stopWorkspace({ workspaceDir: dir, onEvent: (event) => events.push(event) }, deps);

        const [, , { env, omit }] = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0];
        expect(deps.composeDown).toHaveBeenCalled();
        return { env, omit, errors: events.filter(({ kind }) => kind === "error") };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("should ask the plugin again for the outputs", async () => {
      const { env, errors } = await stopApi(`export default () => ({
        api: 1,
        plan: () => ({
          run: { kind: "containers", containers: { main: { image: "db:1" } } },
          outputs: (from) => ({ url: "box://" + from.address().host + ":" + from.address().port }),
        }),
      });`);

      expect(env).toMatchObject({
        DB: "box://localhost:15432",
        LO1_SERVICE_DB_URL: "box://localhost:15432",
        CACHE: "redis://localhost:6379",
      });
      expect(errors).toEqual([]);
    });

    it("should ask again for the variables it sets, and leave out one with no value", async () => {
      const { env, omit, errors } = await stopApi(`export default () => ({
        api: 1,
        plan: () => ({
          run: { kind: "containers", containers: { main: { image: "db:1" } } },
          dependentEnv: (from) => ({ DB_PORT: String(from.address().port), DB_KEY: undefined }),
        }),
      });`);

      expect(env.DB_PORT).toBe("15432");
      expect(omit).toEqual(["DB_KEY"]);
      expect(errors).toEqual([
        {
          kind: "error",
          message: 'The preStop hook of "api" runs without DB_KEY: "db" gives it no value',
        },
      ]);
    });

    it("should leave out what refers to a service that --services left out", async () => {
      const { env, omit, errors } = await stopApi(`throw new Error("not needed");`, {
        plannedServices: {},
        leftOut: ["db", "cache"],
      });

      expect(env).not.toHaveProperty("CACHE");
      expect(env).not.toHaveProperty("LO1_SERVICE_CACHE_URL");
      expect(omit).toEqual(["DB", "CACHE"]);
      expect(errors).toContainEqual({
        kind: "error",
        message: 'The preStop hook of "api" runs without CACHE: "cache" is skipped',
      });
    });

    it("should use the mode that the workspace was started with", async () => {
      const { env } = await stopApi(`throw new Error("not needed");`, {
        modeOverride: "container",
        services: { api: { runner: "compose" } },
      });

      expect(env.CACHE).toBe("redis://cache:6379");
    });

    it.each([
      ["can't be loaded", `throw new Error("no such file");`],
      [
        "can't give its outputs",
        `export default () => ({
          api: 1,
          plan: () => ({
            run: { kind: "containers", containers: { main: { image: "db:1" } } },
            outputs: () => { throw new Error("no such file"); },
          }),
        });`,
      ],
    ])("should leave out what it can't work out when a plugin %s", async (_case, plugin) => {
      // As when lo1 runs from something that another lo1 started.
      process.env.LO1_SERVICE_DB_URL = "box://elsewhere";
      process.env.LO1_SERVICE_CACHE_URL = "redis://elsewhere";
      const { env, omit, errors } = await stopApi(plugin).finally(() => {
        delete process.env.LO1_SERVICE_DB_URL;
        delete process.env.LO1_SERVICE_CACHE_URL;
      });

      expect(env.DB).toBeUndefined();
      expect(omit).toEqual(["DB", "LO1_SERVICE_DB_URL"]);
      // Not lo1's own either, since `http://` would be wrong.
      expect(env.LO1_SERVICE_DB_URL).toBeUndefined();
      expect(env.CACHE).toBe("redis://localhost:6379");
      expect(errors).toContainEqual({
        kind: "error",
        message: expect.stringMatching(/preStop hook of "api" runs without DB: .*no such file/s),
      });
    });
  });

  it("should give a preStop hook the addresses that plugins planned", async () => {
    const service = { path: ".", mode: "dev" as const, dependsOn: [], initTask: false };
    const deps = makeDeps({
      readState: mock(() =>
        Promise.resolve({
          workspaceName: "shop",
          projectName: "lo1-shop",
          fileArgs: [],
          workspaceDir: "/workspace",
          services: {},
          plannedServices: {
            db: { kind: "containers" as const, containers: ["db"], ports: { main: { container: "db", port: 5432, hostPort: 15432 } } },
          },
        }),
      ),
      loadConfig: mock(() =>
        Promise.resolve({
          version: "1" as const,
          name: "shop",
          services: {
            db: { ...service, type: "postgres" },
            api: { ...service, type: "service", hooks: { preStop: "./drain.sh" } },
          },
        }),
      ),
    });
    const api: ServiceHandle = {
      serviceName: "api",
      type: "process",
      running: true,
      stop: async () => {},
    };

    await stopWorkspace({ workspaceDir: "/workspace", handles: [api] }, deps);

    const [, , options] = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0];
    expect(options.env.LO1_SERVICE_DB_URL).toBe("http://localhost:15432");
  });

  it("should keep stopping services when a preStop hook fails", async () => {
    const deps = makeDeps({
      loadConfig: mock(() =>
        Promise.resolve({
          version: "1" as const,
          name: "my-platform",
          services: {
            web: {
              type: "app",
              path: "./web",
              mode: "dev" as const,
              dependsOn: [],
              initTask: false,
              hooks: { preStop: "exit 1" },
            },
          },
        }),
      ),
      executeHook: mock(() => Promise.reject(new Error("exit 1"))),
    });
    const stop = mock(() => Promise.resolve());
    const handle: ServiceHandle = {
      serviceName: "web",
      type: "process",
      pid: 12345,
      running: true,
      stop,
    };
    const events: OrchestratorEvent[] = [];

    await stopWorkspace(
      { workspaceDir: "/workspace", handles: [handle], onEvent: (e) => events.push(e) },
      deps,
    );

    expect(stop).toHaveBeenCalled();
    expect(deps.composeDown).toHaveBeenCalled();
    expect(events).toContainEqual({
      kind: "error",
      message: 'preStop hook for "web" failed: exit 1',
    });
  });

  it("should also stop processes in the state file that it holds no handle for", async () => {
    const killCalls: number[] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      if (signal === 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      killCalls.push(pid);
      return true;
    }) as typeof process.kill;

    try {
      const tracked: ServiceHandle = {
        serviceName: "api",
        type: "process",
        pid: 999,
        running: true,
        stop: mock(() => Promise.resolve()),
      };
      await stopWorkspace({ workspaceDir: "/workspace", handles: [tracked] }, makeDeps());

      expect(tracked.stop).toHaveBeenCalled();
      expect(killCalls.some((pid) => Math.abs(pid) === 12345)).toBe(true);
    } finally {
      process.kill = originalKill;
    }
  });

  it("should stop what the workspace's preStop hook has restarted", async () => {
    const hooks = { preStop: "lo1 restart db" };
    let state = sampleState;
    const exec = mock(() => Promise.resolve({ stdout: "", stderr: "" }));
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve({ version: "1" as const, name: "my-platform", services: {}, hooks })),
      readState: mock(async () => state),
      executeHook: mock(async (hookName: string) => {
        const restarted = { runner: "container" as const, containerId: "restarted" };
        state = { ...sampleState, services: { db: restarted } };
        return { exitCode: 0, hookName };
      }),
      exec,
    });

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(exec).toHaveBeenCalledWith("docker", ["stop", "-t", "10", "restarted"]);
  });

  it("should leave a run alone that started during the workspace's preStop hook", async () => {
    const hooks = { preStop: "sleep 60" };
    let state: WorkspaceState = { ...sampleState, runId: "this-run", services: {} };
    const exec = mock(() => Promise.resolve({ stdout: "", stderr: "" }));
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve({ version: "1" as const, name: "my-platform", services: {}, hooks })),
      readState: mock(async () => state),
      executeHook: mock(async (hookName: string) => {
        const newer = { runner: "container" as const, containerId: "newer" };
        state = { ...sampleState, runId: "newer-run", services: { db: newer } };
        return { exitCode: 0, hookName };
      }),
      exec,
    });
    const stopped: string[] = [];
    const own = (serviceName: string, type: ServiceHandle["type"]): ServiceHandle => ({
      serviceName,
      type,
      running: true,
      stop: async () => void stopped.push(serviceName),
    });

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);
    state = { ...sampleState, runId: "this-run", services: {} };
    const handles = [own("api", "process"), own("db", "compose")];
    await stopWorkspace({ workspaceDir: "/workspace", handles }, deps);

    expect(exec).not.toHaveBeenCalled();
    expect(stopped).toEqual(["api"]);
    expect(deps.composeDown).not.toHaveBeenCalled();
  });

  it.each([
    ["before removing infrastructure", 0],
    ["while removing infrastructure", 1],
  ])("should leave a run alone that started %s", async (_case, removals) => {
    const newer = { ...sampleState, runId: "newer-run", services: {} };
    let state = { ...sampleState, runId: "this-run", services: {} };
    const composeDown = mock(async () => void (state = newer));
    const handle: ServiceHandle = {
      serviceName: "api",
      type: "process",
      running: true,
      stop: async () => {
        if (removals === 0) state = newer;
      },
    };
    const deps = makeDeps({ readState: mock(async () => state), composeDown });

    await stopWorkspace({ workspaceDir: "/workspace", handles: [handle] }, deps);

    expect(composeDown).toHaveBeenCalledTimes(removals);
    expect(deps.removeState).not.toHaveBeenCalled();
  });

  it("should skip process handles that have already exited", async () => {
    const finished: ServiceHandle = {
      serviceName: "migrate",
      type: "process",
      pid: 777,
      running: false,
      stop: mock(() => Promise.resolve()),
    };
    const events: OrchestratorEvent[] = [];

    await stopWorkspace(
      {
        workspaceDir: "/workspace",
        handles: [finished],
        onEvent: (e) => events.push(e),
      },
      makeDeps({ readState: mock(() => Promise.resolve({ ...sampleState, services: {} })) }),
    );

    expect(finished.stop).not.toHaveBeenCalled();
    expect(events.some((e) => e.kind === "service" && e.service === "migrate")).toBe(false);
  });

  it("should stop container services using containerId from state", async () => {
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    const execCalls = (deps.exec! as ReturnType<typeof mock>).mock.calls;
    const stopCall = execCalls.find(
      (c: unknown[]) => c[0] === "docker" && (c[1] as unknown[])[0] === "stop",
    );
    expect(stopCall).toBeDefined();
    expect(stopCall?.[1]).toContain("abc123");

    const rmCall = execCalls.find(
      (c: unknown[]) => c[0] === "docker" && (c[1] as unknown[])[0] === "rm",
    );
    expect(rmCall).toBeDefined();
    expect(rmCall?.[1]).toContain("abc123");
  });

  it("should kill host process services by pid", async () => {
    const killCalls: [number, string | number][] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      // Signal 0 is the liveness check: report the process gone once signalled.
      if (signal === 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      killCalls.push([pid, signal ?? "SIGTERM"]);
      return true;
    }) as typeof process.kill;

    try {
      const deps = makeDeps();
      await stopWorkspace({ workspaceDir: "/workspace" }, deps);

      const pidCall = killCalls.find((c) => Math.abs(c[0]) === 12345);
      expect(pidCall).toBeDefined();
      expect(pidCall?.[1]).toBe("SIGTERM");
    } finally {
      process.kill = originalKill;
    }
  });

  it("should call composeDown with state options", async () => {
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(deps.composeDown).toHaveBeenCalledTimes(1);
    const callArgs = (deps.composeDown as ReturnType<typeof mock>).mock.calls[0][0];
    expect(callArgs.projectName).toBe("lo1-my-platform");
    expect(callArgs.fileArgs).toEqual([".lo1/docker-compose.yml"]);
  });

  it.each([
    [true, "Removing infrastructure (volumes + orphans)"],
    [false, "Stopping infrastructure"],
  ])("should pass clean: %p to compose down, and say what it removes", async (clean, phase) => {
    const deps = makeDeps();
    const events: OrchestratorEvent[] = [];

    await stopWorkspace(
      { workspaceDir: "/workspace", clean, onEvent: (event) => events.push(event) },
      deps,
    );

    expect(deps.composeDown).toHaveBeenCalledWith(expect.objectContaining({ clean }));
    expect(events).toContainEqual({ kind: "phase", phase });
  });

  it("should run the preStop hook of a process that it holds no handle for", async () => {
    const deps = makeDeps({
      loadConfig: async () => ({
        version: "1" as const,
        name: "my-platform",
        services: {
          web: {
            type: "service",
            path: "./web",
            port: 3000,
            mode: "dev" as const,
            dependsOn: [],
            initTask: false,
            hooks: { preStop: "./drain.sh" },
          },
        },
      }),
      readState: async () => ({
        ...sampleState,
        services: { web: { runner: "process" as const, pid: EXITED_PID } },
      }),
    });

    await stopWorkspace({ workspaceDir: "/workspace", handles: [] }, deps);

    expect(deps.executeHook).toHaveBeenCalledWith("web:preStop", "./drain.sh", expect.anything());
  });

  it("should remove the workspace network after compose down", async () => {
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(deps.removeNetwork).toHaveBeenCalledWith(
      sampleState.projectName,
      `lo1-${sampleState.workspaceName}-network`,
    );
  });

  it("should remove state file after shutdown", async () => {
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace" }, deps);

    expect(deps.removeState).toHaveBeenCalledWith("/workspace");
  });

  it("should use provided in-memory handles instead of hydrating from state", async () => {
    const stopped: string[] = [];
    const handles: ServiceHandle[] = [
      {
        serviceName: "api",
        type: "process",
        pid: 9999,
        running: true,
        stop: mock(async () => { stopped.push("api"); }),
      },
      {
        serviceName: "worker",
        type: "container",
        containerId: "xyz",
        running: true,
        stop: mock(async () => { stopped.push("worker"); }),
      },
    ];
    const deps = makeDeps();

    await stopWorkspace({ workspaceDir: "/workspace", handles }, deps);

    expect(stopped).toEqual(["api", "worker"]);
    // exec should NOT be called — in-memory handles manage their own stop
    expect(deps.exec).not.toHaveBeenCalled();
  });
});

describe("stopHostProcesses", () => {
  /** Records api with `pid`, runs `stop` as api's own stop, and gives what's recorded after. */
  async function recordedAfterStopping(
    pid: number,
    stop: (record: (pid: number) => Promise<void>) => Promise<void>,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "lo1-stop-"));
    const record = (apiPid: number) =>
      writeState(
        { ...sampleState, services: { api: { runner: "process", pid: apiPid } } },
        dir,
      );
    try {
      await record(pid);
      const api: ServiceHandle = {
        serviceName: "api",
        type: "process",
        pid,
        running: true,
        stop: () => stop(record),
      };
      await stopHostProcesses(dir, [api]);
      return (await readState(dir))?.services;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("should forget a process that has stopped", async () => {
    expect(await recordedAfterStopping(EXITED_PID, async () => {})).toEqual({});
  });

  // This test's own process stands in for one that's still running.
  it("should keep the record of a process that it couldn't stop", async () => {
    const services = await recordedAfterStopping(process.pid, async () => {});

    expect(services).toEqual({ api: { runner: "process", pid: process.pid } });
  });

  it("should keep the process that a restart records while the old one stops", async () => {
    const services = await recordedAfterStopping(EXITED_PID, (record) => record(process.pid));

    expect(services).toEqual({ api: { runner: "process", pid: process.pid } });
  });
});

describe("hydrateHandles", () => {
  it("should create handles for each service in state", () => {
    const handles = hydrateHandles(sampleState);

    expect(handles).toHaveLength(3);
    expect(handles.map((h) => h.serviceName).sort()).toEqual(["db", "users-api", "web"]);
  });

  it("should set correct type and identifiers on hydrated handles", () => {
    const handles = hydrateHandles(sampleState);
    const byName = Object.fromEntries(handles.map((h) => [h.serviceName, h]));

    expect(byName["users-api"].type).toBe("container");
    expect(byName["users-api"].containerId).toBe("abc123");
    expect(byName["web"].type).toBe("process");
    expect(byName["web"].pid).toBe(12345);
    expect(byName["db"].type).toBe("compose");
  });

  it("should create working stop() for container handles", async () => {
    const exec = mock(() => Promise.resolve({ stdout: "", stderr: "" }));
    const handles = hydrateHandles(sampleState, exec);
    const container = handles.find((h) => h.serviceName === "users-api")!;

    await container.stop();

    const calls = exec.mock.calls;
    expect(calls.some((c: unknown[]) => c[0] === "docker" && (c[1] as string[])[0] === "stop")).toBe(true);
    expect(calls.some((c: unknown[]) => c[0] === "docker" && (c[1] as string[])[0] === "rm")).toBe(true);
  });

  it("should create working stop() for process handles", async () => {
    const killCalls: [number, string | number][] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      // Signal 0 is the liveness check: report the process gone once signalled.
      if (signal === 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      killCalls.push([pid, signal ?? "SIGTERM"]);
      return true;
    }) as typeof process.kill;

    try {
      const handles = hydrateHandles(sampleState);
      const proc = handles.find((h) => h.serviceName === "web")!;

      await proc.stop();

      expect(killCalls.find((c) => Math.abs(c[0]) === 12345)).toBeDefined();
    } finally {
      process.kill = originalKill;
    }
  });

  describe("with real processes", () => {
    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function startDetached(command: string) {
      const dir = await mkdtemp(join(tmpdir(), "lo1-stop-"));
      const proc = startProcess({
        serviceName: "web",
        command,
        cwd: dir,
        env: {},
        logFile: join(dir, "web.log"),
      });
      await new Promise((r) => setTimeout(r, 200));
      const state: WorkspaceState = {
        ...sampleState,
        services: { web: { runner: "process", pid: proc.pid } },
      };
      return { dir, pid: proc.pid!, handle: hydrateHandles(state)[0] };
    }

    it.skipIf(platform() === "win32")("should wait for the process to exit", async () => {
      const { dir, pid, handle } = await startDetached("sleep 30");

      await handle.stop(2000);

      expect(isAlive(pid)).toBe(false);
      await rm(dir, { recursive: true, force: true });
    });

    /** Waits for the shell to write the child's pid, failing on anything but a missing file. */
    async function readPidFile(path: string, timeoutMs = 3000): Promise<number> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const content = await readFile(path, "utf-8").catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return "";
          throw err;
        });
        const pid = Number.parseInt(content.trim(), 10);
        if (Number.isInteger(pid) && pid > 0) return pid;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`No pid in ${path} after ${timeoutMs}ms`);
    }

    it.skipIf(platform() === "win32")(
      "should kill children that outlive their parent's exit",
      async () => {
        const { dir, handle } = await startDetached(
          "(trap '' TERM; while true; do sleep 0.1; done) & echo $! > child.pid; " +
            "trap 'exit 0' TERM; while true; do sleep 0.1; done",
        );
        try {
          const childPid = await readPidFile(join(dir, "child.pid"));

          await handle.stop(500);

          expect(isAlive(childPid)).toBe(false);
        } finally {
          await handle.stop(500);
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(platform() === "win32")("should kill a process that ignores SIGTERM", async () => {
      const { dir, pid, handle } = await startDetached("trap '' TERM; while true; do sleep 0.1; done");

      // stop() waits for the SIGKILL to take effect, so no extra delay is needed.
      await handle.stop(300);

      expect(isAlive(pid)).toBe(false);
      await rm(dir, { recursive: true, force: true });
    });
  });
});

describe("runServicePreStop", () => {
  it("gives the hook the service's own variables", async () => {
    const executeHook = mock((name: string) => Promise.resolve({ exitCode: 0, hookName: name }));
    const config = {
      version: "1",
      name: "shop",
      services: {
        api: { type: "service", path: "./api", mode: "dev", dependsOn: [], initTask: false,
          env: { QUEUE_URL: "http://localhost:9324" }, hooks: { preStop: "./drain.sh" } },
      },
    } as unknown as WorkspaceConfig;

    await runServicePreStop({
      handle: { serviceName: "api", type: "process", running: true, stop: async () => {} },
      config,
      workspaceDir: "/ws",
      registry: buildEndpointRegistry(config),
      executeHook,
      emit: () => {},
    });

    const [, , opts] = executeHook.mock.calls[0] as unknown as [string, string, { env: Record<string, string> }];
    expect(opts.env.QUEUE_URL).toBe("http://localhost:9324");
  });
});
