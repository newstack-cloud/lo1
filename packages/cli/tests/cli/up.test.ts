import { describe, it, expect, mock } from "bun:test";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type { Plugin, ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import {
  buildReadyJson,
  formatReadySummary,
  isHidden,
  recordedHandle,
  shutDownOnSignals,
  startWatching,
  sudoReasons,
} from "../../src/cli/commands/up";
import { teardown } from "../../src/cli/teardown";
import type { PlannedServices } from "../../src/discovery/ports";
import { startProcess } from "../../src/runner/process";
import type { ServiceHandle } from "../../src/orchestrator/service";
import type { OrchestratorEvent } from "../../src/orchestrator/types";
import { readState, removeState, writeState } from "../../src/orchestrator/state";

const config: WorkspaceConfig = {
  version: "1",
  name: "shop",
  proxy: { enabled: true, port: 80, tld: "local", tls: { enabled: true, port: 443, mode: "internal" } },
  services: {
    api: { type: "service", path: "./api", port: 3000, mode: "dev", dependsOn: [], initTask: false },
    migrate: { type: "service", path: "./api", mode: "dev", dependsOn: [], initTask: true },
    web: {
      type: "app",
      path: "./web",
      port: 5173,
      mode: "dev",
      dependsOn: ["api"],
      initTask: false,
      proxy: { domain: ["shop.example.test", "www.shop.example.test"] },
    },
  },
};

const result = {
  config,
  plannedServices: {},
  timings: {
    totalMs: 11_430,
    phases: [
      { name: "infrastructure", ms: 4_210 },
      { name: "services", ms: 6_080 },
    ],
  },
};

describe("formatReadySummary", () => {
  it("should show the total time, the phase breakdown and each service URL", () => {
    const text = formatReadySummary(result, "/ws", true);

    expect(text).toBe(
      [
        "",
        "  Workspace shop is ready in 11.4s",
        "    infrastructure 4.2s · services 6.1s",
        "",
        "  Services:",
        "    api  https://api.shop.local",
        "    web  https://shop.example.test",
        "",
        `  Logs:  ${join("/ws", ".lo1", "logs")}`,
        "         Run lo1 logs [service] to tail, lo1 logs --list to see available",
        "",
        "  Run lo1 down to stop",
        "",
      ].join("\n"),
    );
  });

  it("should show the URL of a service whose port only its plugin knows", () => {
    const db = { ...config.services.api, type: "postgres", port: undefined };
    const planned: PlannedServices = {
      db: { kind: "containers", containers: ["db"], ports: { main: { container: "db", port: 5432, hostPort: 5432 } } },
    };
    const started = {
      ...result,
      config: { ...config, services: { db } },
      plannedServices: planned,
    };

    expect(formatReadySummary(started, "/ws", false)).toContain("https://db.shop.local");
  });

  it("should tell a foreground run how to stop", () => {
    expect(formatReadySummary(result, "/ws", false)).toContain("  Press Ctrl+C to stop\n");
  });
});

describe("isHidden", () => {
  const output = (service: string, isLogged = false): OrchestratorEvent => ({
    kind: "output",
    line: { service, stream: "stdout", text: "hi", timestamp: new Date(), isLogged },
  });

  it("should show services' output only until the workspace is ready", () => {
    expect(isHidden(output("api"), false)).toBe(false);
    expect(isHidden(output("api"), true)).toBe(true);
  });

  it("should hide the proxy's output, but not what a service that failed wrote to its log", () => {
    expect(isHidden(output("lo1-shop-proxy"), false)).toBe(true);
    expect(isHidden(output("auth-proxy", true), false)).toBe(false);
  });

  it("should never hide other events", () => {
    expect(isHidden({ kind: "phase", phase: "Ready" }, true)).toBe(false);
  });
});

describe("sudoReasons", () => {
  const plannedConfig: WorkspaceConfig = {
    version: "1",
    name: "shop",
    services: { db: { type: "postgres", path: ".", mode: "dev", dependsOn: [], initTask: false } },
  };
  const plannedServices: PlannedServices = {
    db: { kind: "containers", containers: ["db"], ports: { main: { container: "db", port: 5432, hostPort: 5432 } } },
  };

  it("should need the hosts file for a port that only a plugin's plan has", () => {
    expect(sudoReasons({ config: plannedConfig, plannedServices }, "darwin")).toEqual(["update /etc/hosts"]);
    expect(sudoReasons({ config: plannedConfig, plannedServices: {} }, "darwin")).toEqual([]);
  });

  it("should need sudo to trust certificates on Linux only, and never on Windows", () => {
    const tls = { enabled: true, port: 443 };
    const loaded = {
      config: { ...plannedConfig, proxy: { enabled: true, port: 80, tld: "local", tls } } as WorkspaceConfig,
      plannedServices,
    };

    expect(sudoReasons(loaded, "linux")).toEqual(["update /etc/hosts", "trust TLS certificates"]);
    expect(sudoReasons(loaded, "darwin")).toEqual(["update /etc/hosts"]);
    expect(sudoReasons(loaded, "win32")).toEqual([]);
  });
});

describe("buildReadyJson", () => {
  it("should describe the ready workspace for scripts and agents", () => {
    expect(buildReadyJson(result, "/ws", true)).toEqual({
      workspace: "shop",
      ready: true,
      detached: true,
      durationMs: 11_430,
      phases: result.timings.phases,
      services: [
        { name: "api", url: "https://api.shop.local" },
        { name: "web", url: "https://shop.example.test" },
      ],
      logs: join("/ws", ".lo1", "logs"),
    });
  });
});

describe("recordedHandle", () => {
  it("returns the service's handle from the state file, or undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-up-"));
    await writeState(
      {
        workspaceName: "shop",
        projectName: "lo1-shop",
        fileArgs: [],
        workspaceDir: dir,
        services: { api: { runner: "process", pid: 300 } },
      },
      dir,
    );

    const handle = await recordedHandle(dir, "api");

    expect(handle).toMatchObject({ serviceName: "api", type: "process", pid: 300 });
    expect(await recordedHandle(dir, "web")).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("teardown", () => {
  it("should leave the previous run alone when the new config never loaded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-up-"));
    const previous = {
      workspaceName: "shop",
      projectName: "lo1-teardown-test",
      fileArgs: [],
      workspaceDir: dir,
      services: {},
    };
    await writeState(previous, dir);
    const events: OrchestratorEvent[] = [];

    await teardown({
      workspaceDir: dir,
      runId: "this-run",
      lost: new AbortController(),
      loaded: false,
      skipTeardown: false,
      clean: false,
      onEvent: (e) => events.push(e),
    });

    expect(await readState(dir)).toEqual(previous);
    expect(events).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it("should say so when shutting down fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-teardown-"));
    const events: OrchestratorEvent[] = [];
    try {
      const failing: ServiceHandle = {
        serviceName: "api",
        type: "process",
        running: true,
        stop: () => Promise.reject(new Error("not permitted")),
      };
      await writeState(
        {
          runId: "this-run",
          workspaceName: "shop",
          projectName: "lo1-shop",
          fileArgs: [],
          workspaceDir: dir,
          services: {},
        },
        dir,
      );

      await teardown({
        workspaceDir: dir,
        runId: "this-run",
        lost: new AbortController(),
        loaded: true,
        handles: [failing],
        skipTeardown: false,
        clean: false,
        onEvent: (event) => events.push(event),
      });

      expect(events).toContainEqual({
        kind: "error",
        message: "Shutting down failed: not permitted. Run lo1 down to clean up",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should stop only host processes with --skip-teardown, and take them out of the state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-teardown-"));
    const stopped: string[] = [];
    const handle = (serviceName: string, type: ServiceHandle["type"]): ServiceHandle => ({
      serviceName,
      type,
      running: true,
      stop: async () => void stopped.push(serviceName),
    });
    const state = {
      runId: "this-run",
      workspaceName: "shop",
      projectName: "lo1-shop",
      fileArgs: [],
      workspaceDir: dir,
      services: { db: { runner: "compose" as const } },
    };
    // `lo1 restart` started this one from another terminal, so only the state file has it.
    const restarted = startProcess({ serviceName: "web", command: "sleep 30", cwd: dir, env: {} });
    try {
      const processes = {
        api: { runner: "process" as const, pid: 99_999_999 },
        web: { runner: "process" as const, pid: restarted.pid },
      };
      await writeState({ ...state, services: { ...state.services, ...processes } }, dir);

      await teardown({
        workspaceDir: dir,
        runId: "this-run",
        lost: new AbortController(),
        loaded: true,
        handles: [handle("api", "process"), handle("db", "compose")],
        skipTeardown: true,
        clean: false,
        onEvent: () => {},
      });

      expect(stopped).toEqual(["api"]);
      expect(restarted.running).toBe(false);
      expect(await readState(dir)).toEqual(state);
    } finally {
      await restarted.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("startWatching", () => {
  it("reports a watcher that fails to start and keeps the workspace running", () => {
    const events: OrchestratorEvent[] = [];
    const result = {
      handles: [],
      config: {
        version: "1",
        name: "shop",
        services: {
          orders: { type: "broken", path: "./orders", mode: "container", dependsOn: [], initTask: false },
        },
      },
      registry: { endpoints: new Map() },
      plugins: new Map([
        [
          "broken",
          {
            watch: () => {
              throw new Error("no watcher");
            },
          },
        ],
      ]),
      compose: { projectName: "lo1-shop", fileArgs: [], cwd: "/ws" },
    } as unknown as Parameters<typeof startWatching>[0];

    const watcher = startWatching(result, {
      workspaceDir: "/ws",
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    });

    expect(watcher).toBeUndefined();
    expect(events).toContainEqual({
      kind: "error",
      message: "Watching for changes failed to start: no watcher",
    });
  });

  type WatchedRun = {
    /** What the plugin's watcher asks for. */
    action: "restart" | "prepare";
    times?: number;
    plugin?: Partial<Plugin>;
    /** What has changed for `db` in lo1.yaml since lo1 up started. */
    changes?: Partial<ServiceConfig>;
    /** Whether the workspace is still running when the watcher asks. */
    isRunning?: boolean;
    /** The run that the state file belongs to when the watcher asks. */
    runId?: string;
    /** The services that lo1 up --services left out. */
    leftOut?: string[];
  };

  /** Watches `db`, a plugin's process, until lo1 has dealt with every signal. */
  async function watchOnce({
    action,
    times = 1,
    plugin: overrides,
    changes,
    isRunning = true,
    runId = "this-run",
    leftOut,
  }: WatchedRun) {
    const dir = await mkdtemp(join(tmpdir(), "lo1-watch-"));
    const signalled = Promise.withResolvers<void>();
    const plugin: Plugin = {
      api: 1,
      plan: () => ({ run: { kind: "process", command: "sleep 30" } }),
      ...overrides,
      watch: async function* () {
        for (let i = 0; i < times; i++) yield { action, reason: "seed changed" };
        // Asked for the next one only once lo1 has dealt with that.
        signalled.resolve();
      },
    };
    const service = { type: "box", path: ".", mode: "dev" as const, dependsOn: [], initTask: false };
    const started = {
      handles: [],
      config: { version: "1", name: "shop", services: { db: { ...service, plugin: { size: 1 } } } },
      registry: { endpoints: new Map() },
      plugins: new Map([["box", plugin]]),
      plannedServices: { db: { kind: "process" } },
      compose: { projectName: "lo1-shop", fileArgs: [], cwd: dir },
    } as unknown as Parameters<typeof startWatching>[0];
    try {
      const db = { type: "box", path: ".", plugin: { size: 2 }, ...changes };
      const cache = { type: "service", path: ".", port: 6379, command: "serve" };
      const lo1Yaml = { version: "1", name: "shop", services: { db, cache } };
      await writeFile(join(dir, "lo1.yaml"), JSON.stringify(lo1Yaml));
      const { compose, plannedServices } = started;
      const state = { ...compose, runId, workspaceName: "shop", workspaceDir: dir, plannedServices };
      const services = { web: { runner: "process" as const, pid: 99_999_999 } };
      if (isRunning) await writeState({ ...state, services, leftOut }, dir);

      const events: OrchestratorEvent[] = [];
      const watcher = startWatching(started, {
        workspaceDir: dir,
        runId: "this-run",
        signal: new AbortController().signal,
        onEvent: (e) => events.push(e),
      });
      await signalled.promise;
      await watcher?.stop();
      const [handle] = started.handles;
      return { events, handle, wasRunning: handle?.running, state: await readState(dir) };
    } finally {
      await Promise.all(started.handles.map((handle) => handle.stop()));
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("should read lo1.yaml again before it acts on a watcher's signal", async () => {
    let settings: unknown;

    const { events } = await watchOnce({
      action: "prepare",
      plugin: { prepare: async (context) => void (settings = context.config) },
    });

    expect(settings).toEqual({ size: 2 });
    expect(events).toEqual([{ kind: "phase", phase: "Preparing db: seed changed" }]);
  });

  it.each([
    ["a service that runs", undefined, "http://localhost:6379"],
    ["one that --services left out", ["cache"], undefined],
  ])("should resolve a reference to %s", async (_case, leftOut, expected) => {
    const resolved: unknown[] = [];

    await watchOnce({
      action: "prepare",
      plugin: { prepare: async ({ resolve }) => void resolved.push(resolve("${{ cache.url }}")) },
      leftOut,
    });

    expect(resolved).toEqual([expected]);
  });

  it("should leave services alone once lo1 down has run in another terminal", async () => {
    const prepare = mock(async () => {});

    const { events } = await watchOnce({
      action: "prepare",
      plugin: { prepare },
      isRunning: false,
    });

    expect(prepare).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      kind: "error",
      message: expect.stringContaining("No running workspace found"),
    });
  });

  it("should leave the services of a newer lo1 up alone", async () => {
    const plan = mock(() => ({ run: { kind: "process" as const, command: "sleep 30" } }));

    const { events, handle } = await watchOnce({
      action: "restart",
      plugin: { plan },
      runId: "newer-run",
    });

    expect(plan).not.toHaveBeenCalled();
    expect(handle).toBeUndefined();
    expect(events).toContainEqual({
      kind: "error",
      message: 'Restarting "db" failed: Another lo1 up has replaced this run',
    });
  });

  it("should record the new process after a restart", async () => {
    const { handle, wasRunning, state } = await watchOnce({ action: "restart" });

    expect(wasRunning).toBe(true);
    expect(state?.services).toEqual({
      web: { runner: "process", pid: 99_999_999 },
      db: { runner: "process", pid: handle.pid },
    });
  });

  it("should not leave the process id of a service that has become an init task", async () => {
    const { events, state } = await watchOnce({
      action: "restart",
      plugin: { plan: () => ({ run: { kind: "process", command: "true" } }) },
      changes: { initTask: true },
    });

    expect(events).toContainEqual({ kind: "service", service: "db", status: "completed" });
    expect(Object.keys(state?.services ?? {})).toEqual(["web"]);
  });

  it("should stop the new process when lo1 down has run during the restart", async () => {
    const { events, wasRunning, state } = await watchOnce({
      action: "restart",
      plugin: { beforeStart: ({ workspace }) => removeState(workspace.dir) },
    });

    expect(wasRunning).toBe(false);
    expect(state).toBeNull();
    expect(events).toContainEqual({
      kind: "error",
      message: expect.stringContaining("so its new instance has been stopped"),
    });
  });

  it("should record each restart in turn", async () => {
    const { events, handle, state } = await watchOnce({ action: "restart", times: 2 });

    expect(events.filter(({ kind }) => kind === "error")).toEqual([]);
    expect(state?.services.db).toEqual({ runner: "process", pid: handle.pid });
  });
});

describe("lo1 up", () => {
  // The plugin can't plan, so lo1 stops before it reaches Docker, sudo or the hosts file.
  it("should exit when it's finished, though a plugin left a timer running", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-up-"));
    try {
      const plugin = `export default () => {
        setInterval(() => {}, 60_000);
        return { api: 1, plan: () => { throw new Error("no databases listed"); } };
      };`;
      const lo1Yaml = {
        version: "1",
        name: "shop",
        proxy: { enabled: false },
        plugins: { box: "./box.mjs" },
        services: { db: { type: "box", path: "." } },
      };
      await writeFile(join(dir, "box.mjs"), plugin);
      await writeFile(join(dir, "lo1.yaml"), JSON.stringify(lo1Yaml));

      const cli = resolve(import.meta.dir, "../../src/cli/index.ts");
      const running = promisify(execFile)(process.execPath, [cli, "up"], {
        cwd: dir,
        timeout: 4000,
      });

      // `killed` would mean that it hung until the timeout.
      await expect(running).rejects.toMatchObject({
        code: 1,
        killed: false,
        stderr: expect.stringContaining("no databases listed"),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("shutDownOnSignals", () => {
  function listen() {
    const controller = new AbortController();
    const signals = new EventEmitter();
    const output = new EventEmitter();
    shutDownOnSignals(controller, signals as NodeJS.Process, [output as NodeJS.WriteStream]);
    return { controller, signals, output };
  }

  it.each(["SIGINT", "SIGTERM", "SIGQUIT", "SIGHUP"])("should shut down on %s", (name) => {
    const { controller, signals } = listen();

    signals.emit(name);

    expect(controller.signal.aborted).toBe(true);
  });

  it("should shut down when what its output is piped to has closed", () => {
    const { controller, output } = listen();

    // Without a listener, this throws.
    output.emit("error", new Error("EPIPE"));

    expect(controller.signal.aborted).toBe(true);
  });
});
