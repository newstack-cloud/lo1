import { describe, it, expect, mock } from "bun:test";
import { resolve } from "node:path";
import type { Plugin, ServiceConfig, WatchSignal, WorkspaceConfig } from "@lo1/sdk";
import {
  defaultRestartDeps,
  prepareService,
  restartService,
  type RestartContext,
} from "../../src/orchestrator/restart";
import { buildEndpointRegistry } from "../../src/discovery/registry";
import { watchPluginServices } from "../../src/orchestrator/watch";
import type { ServiceHandle, StartServiceOptions } from "../../src/orchestrator/service";
import type { OrchestratorEvent } from "../../src/orchestrator/types";
import { validateRestartTargets } from "../../src/cli/commands/restart";

function service(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    type: "service",
    path: "./svc",
    mode: "dev",
    command: "run",
    dependsOn: [],
    initTask: false,
    ...overrides,
  } as ServiceConfig;
}

const config: WorkspaceConfig = {
  version: "1",
  name: "shop",
  services: {
    api: service({ port: 3000, hooks: { preStop: "./drain.sh" } }),
    seed: service({ initTask: true }),
    orders: service({ type: "custom", command: undefined }),
    off: service({ mode: "skip" }),
  },
};

function makeHandle(name: string, overrides: Partial<ServiceHandle> = {}): ServiceHandle {
  return {
    serviceName: name,
    type: "process",
    pid: 1,
    running: true,
    stop: mock(() => Promise.resolve()),
    ...overrides,
  };
}

/** Stands in for starting a service: calls back as `startService` does, and gives a handle. */
async function start(options: StartServiceOptions, handle: Partial<ServiceHandle>) {
  await options.beforeStarting?.();
  const started = makeHandle(options.serviceName, handle);
  await options.onStarted?.(started);
  return started;
}

type ContextOverrides = Partial<Omit<RestartContext, "deps">> & {
  deps?: Partial<RestartContext["deps"]>;
};

function makeContext({ deps, ...overrides }: ContextOverrides = {}) {
  const events: OrchestratorEvent[] = [];
  const ctx: RestartContext = {
    config,
    workspaceDir: "/ws",
    registry: buildEndpointRegistry(config),
    plugins: new Map(),
    plannedServices: { orders: { kind: "process" } },
    compose: { projectName: "lo1-shop", fileArgs: [], cwd: "/ws" },
    detached: true,
    emit: (e) => events.push(e),
    deps: {
      ...defaultRestartDeps,
      startService: mock((opts) => start(opts, { pid: 2 })),
      executeHook: mock((name) => Promise.resolve({ exitCode: 0, hookName: name })),
      ...deps,
    },
    ...overrides,
  };
  return { ctx, events };
}

const statuses = (events: OrchestratorEvent[]) =>
  events.filter((e) => e.kind === "service").map((e) => (e.kind === "service" ? e.status : ""));

describe("restartService", () => {
  it("should run preStop, stop the service, then start it again detached and recreated", async () => {
    const { ctx, events } = makeContext();
    const current = makeHandle("api");

    const handle = await restartService("api", current, ctx);

    expect(statuses(events)).toEqual(["stopping", "stopped", "starting", "started"]);
    expect(ctx.deps.executeHook).toHaveBeenCalledTimes(1);
    expect(current.stop).toHaveBeenCalled();
    const opts = (ctx.deps.startService as ReturnType<typeof mock>).mock.calls[0][0];
    expect(opts).toMatchObject({ detached: true, recreate: true });
    expect(handle.pid).toBe(2);
  });

  it("should stop following the old instance's logs", async () => {
    const releaseLogs = mock(() => {});

    await restartService("api", makeHandle("api", { releaseLogs }), makeContext().ctx);

    expect(releaseLogs).toHaveBeenCalledTimes(1);
  });

  it("should remove an exited container before starting its replacement", async () => {
    const calls: string[] = [];
    const withPreStop: WorkspaceConfig = {
      ...config,
      services: {
        ...config.services,
        orders: service({ mode: "container", containerImage: "orders:1", hooks: { preStop: "./drain.sh" } }),
      },
    };
    const { ctx, events } = makeContext({
      config: withPreStop,
      plannedServices: {},
      deps: {
        startService: mock((opts) => {
          calls.push("start");
          return Promise.resolve(makeHandle(opts.serviceName, { type: "container", pid: undefined }));
        }),
        executeHook: mock((name) => {
          calls.push(`hook:${name}`);
          return Promise.resolve({ exitCode: 0, hookName: name });
        }),
      },
    });
    const exited = makeHandle("orders", {
      type: "container",
      running: false,
      stop: mock(async () => {
        calls.push("stop");
      }),
    });

    await restartService("orders", exited, ctx);

    // The container an older lo1 left is removed first, and gets no preStop hook
    // because it has already exited.
    expect(calls).toEqual(["stop", "start"]);
    expect(statuses(events)).toEqual(["starting", "started"]);
  });

  it("should leave a service running when lo1.yaml no longer declares its plugin", async () => {
    const { ctx } = makeContext({
      config: { ...config, services: { orders: service({ type: "custom" }) } },
    });
    const running = makeHandle("orders", { type: "container" });

    await expect(restartService("orders", running, ctx)).rejects.toThrow(
      /no matching plugin is declared/,
    );

    expect(running.stop).not.toHaveBeenCalled();
  });

  it("should leave a service running when its command has been removed", async () => {
    const { ctx } = makeContext({
      config: { ...config, services: { api: service({ command: undefined }) } },
    });
    const running = makeHandle("api");

    await expect(restartService("api", running, ctx)).rejects.toThrow(/has no command/);

    expect(running.stop).not.toHaveBeenCalled();
  });

  it("should rerun an init task without stopping anything and report it completed", async () => {
    const { ctx, events } = makeContext();

    await restartService("seed", makeHandle("seed", { type: "compose" }), ctx);

    expect(statuses(events)).toEqual(["starting", "completed"]);
  });

  it("should stop a process that lo1.yaml has since made an init task", async () => {
    const { ctx } = makeContext();
    const running = makeHandle("seed");

    await restartService("seed", running, ctx);

    expect(running.stop).toHaveBeenCalledTimes(1);
  });

  it("should keep the old instance when Ctrl+C interrupts its preStop hook", async () => {
    const controller = new AbortController();
    const executeHook = mock(async () => {
      controller.abort();
      throw new Error("hook was aborted");
    });
    const { ctx, events } = makeContext({ signal: controller.signal, deps: { executeHook } });
    const running = makeHandle("api");

    await expect(restartService("api", running, ctx)).rejects.toThrow("Restart interrupted");

    expect(running.stop).not.toHaveBeenCalled();
    expect(ctx.deps.startService).not.toHaveBeenCalled();
    expect(events.filter(({ kind }) => kind === "error")).toEqual([]);
  });

  describe("when a plugin runs the service", () => {
    const contextFor = (plan: Plugin["plan"], overrides: ContextOverrides = {}) =>
      makeContext({ plugins: new Map([["custom", { api: 1, plan }]]), ...overrides }).ctx;

    it.each([
      ["restart", (ctx: RestartContext) => restartService("orders", undefined, ctx)],
      ["prepare", (ctx: RestartContext) => prepareService("orders", ctx)],
    ])("should not wait on Ctrl+C for a plan that never finishes, on %s", async (_action, act) => {
      const controller = new AbortController();
      const plan = () => {
        queueMicrotask(() => controller.abort());
        return new Promise<never>(() => {});
      };

      await expect(act(contextFor(plan, { signal: controller.signal }))).rejects.toThrow(
        "Restart interrupted",
      );
    });

    it("should give the old instance's preStop hook what the plugin plans now", async () => {
      const orders = service({ type: "custom", command: undefined, hooks: { preStop: "./drain.sh" } });
      const run = { kind: "process" as const, command: "run", env: { QUEUE: "orders" } };
      const ctx = contextFor(() => ({ run }), { config: { ...config, services: { orders } } });

      await restartService("orders", makeHandle("orders"), ctx);

      expect(ctx.deps.executeHook).toHaveBeenCalledWith(
        "orders:preStop",
        "./drain.sh",
        expect.objectContaining({ env: expect.objectContaining({ QUEUE: "orders" }) }),
      );
    });

    it("should refuse when the process's port in lo1.yaml has changed", async () => {
      const ctx = contextFor(() => ({ run: { kind: "process", command: "run" } }), {
        config: { ...config, services: { orders: service({ type: "custom", port: 4001, command: undefined }) } },
        plannedServices: { orders: { kind: "process", port: 4000 } },
      });
      const running = makeHandle("orders");

      await expect(restartService("orders", running, ctx)).rejects.toThrow(
        'Service "orders" needs lo1 up to run again, because its ports, or the scheme of its URL, have changed',
      );

      expect(running.stop).not.toHaveBeenCalled();
    });

    it("should refuse when the plugin plans a different scheme", async () => {
      const run = { kind: "process" as const, command: "run" };
      const ctx = contextFor(() => ({ run, scheme: "redis" }), {
        config: { ...config, services: { orders: service({ type: "custom", port: 4000, command: undefined }) } },
        plannedServices: { orders: { kind: "process", port: 4000 } },
      });

      await expect(restartService("orders", makeHandle("orders"), ctx)).rejects.toThrow(
        "the scheme of its URL, have changed",
      );
    });
  });

  it("should propagate a failed start", async () => {
    const { ctx } = makeContext({
      deps: {
        startService: mock(() => Promise.reject(new Error('Init task "seed" exited with code 1'))),
        executeHook: mock((name) => Promise.resolve({ exitCode: 0, hookName: name })),
      },
    });

    await expect(restartService("seed", undefined, ctx)).rejects.toThrow("exited with code 1");
  });
});

function watchingPlugin(watch: Plugin["watch"]): Plugin {
  return {
    api: 1,
    plan: () => ({ run: { kind: "process", command: "run" } }),
    watch,
  };
}

function signalChannel() {
  const queue: WatchSignal[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const iterable: AsyncIterable<WatchSignal> = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        while (queue.length === 0 && !closed) await new Promise<void>((r) => (wake = r));
        if (queue.length > 0) return { done: false, value: queue.shift()! };
        return { done: true, value: undefined };
      },
      async return() {
        closed = true;
        wake?.();
        return { done: true, value: undefined };
      },
    }),
  };
  return {
    iterable,
    send(signal: WatchSignal) {
      queue.push(signal);
      wake?.();
    },
  };
}

describe("watchPluginServices", () => {
  it("should tell the plugin which service to watch, with absolute paths and its settings", () => {
    const watch = mock((_context: unknown) => signalChannel().iterable);
    const { ctx } = makeContext({
      config: {
        ...config,
        services: { orders: service({ type: "custom", plugin: { runtime: "node" } }) },
      },
      plugins: new Map([["custom", watchingPlugin(watch)]]),
    });

    void watchPluginServices([], ctx).stop();

    expect(watch.mock.calls[0][0]).toMatchObject({
      name: "orders",
      path: resolve("/ws/svc"),
      config: { runtime: "node" },
      workspace: { name: "shop", dir: resolve("/ws") },
    });
  });

  it("should restart a service when its plugin signals a change and keep the new handle", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx, events } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const handles = [makeHandle("orders", { type: "container" })];

    const watcher = watchPluginServices(handles, ctx);
    channel.send({ action: "restart", reason: "source changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(events).toContainEqual({ kind: "phase", phase: "Restarting orders: source changed" });
    expect(handles[0].pid).toBe(2);
  });

  it("should report a failed restart and keep watching", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const startService = mock()
      .mockImplementationOnce(() => Promise.reject(new Error("boom")))
      .mockImplementation((opts) => start(opts, { pid: 3 }));
    const { ctx, events } = makeContext({
      plugins: new Map([["custom", plugin]]),
      deps: { startService, executeHook: mock((n) => Promise.resolve({ exitCode: 0, hookName: n })) },
    });
    const handles = [makeHandle("orders", { type: "container" })];

    const watcher = watchPluginServices(handles, ctx);
    channel.send({ action: "restart", reason: "first" });
    await new Promise((r) => setTimeout(r, 20));
    channel.send({ action: "restart", reason: "second" });
    await new Promise((r) => setTimeout(r, 20));
    watcher.stop();

    expect(events).toContainEqual({ kind: "error", message: 'Restarting "orders" failed: boom' });
    expect(handles[0].pid).toBe(3);
  });

  it("should let a restart under way finish before stop() resolves", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    let finishStart: () => void = () => {};
    const startService = mock(
      (opts: StartServiceOptions) =>
        new Promise<ServiceHandle>((r) => (finishStart = () => r(start(opts, { pid: 4 })))),
    );
    const { ctx } = makeContext({
      plugins: new Map([["custom", plugin]]),
      deps: { startService, executeHook: mock((n) => Promise.resolve({ exitCode: 0, hookName: n })) },
    });
    const handles = [makeHandle("orders", { type: "container" })];

    const watcher = watchPluginServices(handles, ctx);
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    const stopped = watcher.stop();
    finishStart();
    await stopped;

    expect(handles[0].pid).toBe(4);
  });

  it("should run each restart exclusively and report the replacement", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const order: string[] = [];
    const runExclusive = async <T>(fn: () => Promise<T>) => {
      order.push("lock");
      const result = await fn();
      order.push("unlock");
      return result;
    };
    const onReplaced = mock(async (handle: ServiceHandle) => {
      order.push(`recorded ${handle.serviceName}:${handle.pid}`);
    });

    const watcher = watchPluginServices([makeHandle("orders", { type: "container" })], ctx, {
      runExclusive,
      onReplaced,
    });
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(order).toEqual(["lock", "recorded orders:2", "unlock"]);
  });

  it("should restart from the recorded process when lo1 restart replaced it", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const held = makeHandle("orders", { pid: 10 });
    const recorded = makeHandle("orders", { pid: 20 });

    const watcher = watchPluginServices([held], ctx, {
      recordedHandle: async () => recorded,
    });
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(recorded.stop).toHaveBeenCalled();
    expect(held.stop).not.toHaveBeenCalled();
  });

  it("should keep its own handle when the state file records the same process", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const held = makeHandle("orders", { pid: 10 });
    const recorded = makeHandle("orders", { pid: 10 });

    const watcher = watchPluginServices([held], ctx, { recordedHandle: async () => recorded });
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(held.stop).toHaveBeenCalled();
    expect(recorded.stop).not.toHaveBeenCalled();
  });

  it("should restart with the config as it is now", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const latest = { ...config, services: { orders: service({ type: "custom", command: undefined, env: { MODE: "new" } }) } };

    const watcher = watchPluginServices([makeHandle("orders")], ctx, {
      reload: async () => ({ config: latest, registry: ctx.registry }),
    });
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    const [options] = (ctx.deps.startService as ReturnType<typeof mock>).mock.calls[0];
    expect(options.serviceConfig.env).toEqual({ MODE: "new" });
  });

  it("should leave the service running when the config can't be read", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const { ctx, events } = makeContext({ plugins: new Map([["custom", plugin]]) });
    const held = makeHandle("orders");

    const watcher = watchPluginServices([held], ctx, {
      reload: () => Promise.reject(new Error("bad indentation")),
    });
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(events).toContainEqual({
      kind: "error",
      message: 'Restarting "orders" failed: bad indentation',
    });
    expect(held.stop).not.toHaveBeenCalled();
  });

  it("should not report a restart that Ctrl+C interrupts as a failure", async () => {
    const channel = signalChannel();
    const plugin = watchingPlugin(() => channel.iterable);
    const controller = new AbortController();
    const startService = mock(async () => {
      controller.abort();
      throw new Error("Startup aborted");
    });
    const { ctx, events } = makeContext({
      plugins: new Map([["custom", plugin]]),
      signal: controller.signal,
      deps: { startService },
    });

    const watcher = watchPluginServices([makeHandle("orders")], ctx);
    channel.send({ action: "restart", reason: "changed" });
    await new Promise((r) => setTimeout(r, 20));
    await watcher.stop();

    expect(startService).toHaveBeenCalled();
    expect(events.filter(({ kind }) => kind === "error")).toEqual([]);
  });

  it("should stop the watchers it started when a later plugin fails to set up", () => {
    const signals: AbortSignal[] = [];
    const returned = mock(() => Promise.resolve({ done: true as const, value: undefined }));
    const started: AsyncIterable<WatchSignal> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: returned }),
    };
    const configWithTwo: WorkspaceConfig = {
      ...config,
      services: {
        orders: service({ type: "custom", mode: "container" }),
        billing: service({ type: "broken", mode: "container" }),
      },
    };
    const { ctx } = makeContext({
      config: configWithTwo,
      plugins: new Map<string, Plugin>([
        [
          "custom",
          watchingPlugin(({ signal }) => {
            signals.push(signal);
            return started;
          }),
        ],
        [
          "broken",
          watchingPlugin(({ signal }) => {
            signals.push(signal);
            throw new Error("no watcher");
          }),
        ],
      ]),
    });

    expect(() => watchPluginServices([], ctx)).toThrow("no watcher");
    expect(returned).toHaveBeenCalled();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });

  it("should let a waiting generator clean up when watching stops", async () => {
    let cleanedUp = false;
    async function* watch({ signal }: { signal: AbortSignal }): AsyncGenerator<WatchSignal> {
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      if (!signal.aborted) yield { action: "restart", reason: "changed" };
      cleanedUp = true;
    }
    const { ctx } = makeContext({
      plugins: new Map<string, Plugin>([
        ["custom", { api: 1, plan: () => ({ run: { kind: "process", command: "run" } }), watch }],
      ]),
    });

    await watchPluginServices([], ctx).stop();
    await new Promise((r) => setTimeout(r, 0));

    expect(cleanedUp).toBe(true);
  });

  it("should stop quietly when a watcher rejects because it was aborted", async () => {
    let rejected = false;
    async function* watch({ signal }: { signal: AbortSignal }): AsyncGenerator<WatchSignal> {
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ).finally(() => (rejected = true));
      yield { action: "restart", reason: "never" };
    }
    const { ctx, events } = makeContext({ plugins: new Map([["custom", watchingPlugin(watch)]]) });

    await watchPluginServices([], ctx).stop();
    await new Promise((r) => setTimeout(r, 0));

    expect(rejected).toBe(true);
    expect(events).toEqual([]);
  });

  it.each([
    ["throws instead of rejecting", () => { throw new Error("disk gone"); }, "disk gone"],
    ["yields something that isn't a signal", async () => ({ done: false, value: undefined }), "TypeError"],
  ])("should report a watcher that %s", async (_case, next, reason) => {
    const iterable = { [Symbol.asyncIterator]: () => ({ next }) } as AsyncIterable<never>;
    const { ctx, events } = makeContext({
      plugins: new Map([["custom", watchingPlugin(() => iterable)]]),
    });

    const watcher = watchPluginServices([], ctx);
    await new Promise((r) => setTimeout(r, 0));
    await watcher.stop();

    expect(events).toEqual([{ kind: "error", message: expect.stringContaining(reason) }]);
  });

  it("should still close the other watchers when one fails to close", async () => {
    const closed = mock(() => Promise.resolve({ done: true as const, value: undefined }));
    const iterables = [
      () => {
        throw new Error("stuck");
      },
      () => Promise.reject(new Error("stuck")),
      closed,
    ].map((close) => ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: close }),
    }));
    const orders = config.services.orders;
    const { ctx } = makeContext({
      config: { ...config, services: { a: orders, b: orders, c: orders } },
      plugins: new Map([["custom", watchingPlugin(() => iterables.shift()!)]]),
    });

    await watchPluginServices([], ctx).stop();
    await new Promise((r) => setTimeout(r, 0));

    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("should release a watcher that fails, and report it", async () => {
    let watched: AbortSignal | undefined;
    const failing = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("disk gone")) }),
    };
    const plugin = watchingPlugin((context) => {
      watched = context.signal;
      return failing;
    });
    const { ctx, events } = makeContext({ plugins: new Map([["custom", plugin]]) });

    const watcher = watchPluginServices([], ctx);
    await new Promise((r) => setTimeout(r, 0));

    expect(watched?.aborted).toBe(true);
    expect(events).toEqual([
      { kind: "error", message: 'Watching "orders" failed: Error: disk gone' },
    ]);
    await watcher.stop();
  });

  it("should ignore a plugin that has nothing to watch", () => {
    const { ctx, events } = makeContext({
      plugins: new Map<string, Plugin>([
        ["custom", { api: 1, plan: () => ({ run: { kind: "process", command: "run" } }) }],
      ]),
    });

    void watchPluginServices([], ctx).stop();

    expect(events).toEqual([]);
  });

  it("should not watch services that are switched off, or init tasks", () => {
    const watch = mock(() => signalChannel().iterable);
    const services = {
      off: service({ type: "custom", mode: "skip" }),
      seed: service({ type: "custom", initTask: true }),
    };
    const { ctx } = makeContext({
      config: { ...config, services },
      plugins: new Map([["custom", watchingPlugin(watch)]]),
    });

    void watchPluginServices([], ctx).stop();

    expect(watch).not.toHaveBeenCalled();
  });

  it("should ignore a signal that a plugin gives after watching has stopped", async () => {
    const hasStopped = Promise.withResolvers<void>();
    async function* watch(): AsyncGenerator<WatchSignal> {
      await hasStopped.promise;
      yield { action: "restart", reason: "too late" };
    }
    const { ctx, events } = makeContext({
      plugins: new Map([["custom", watchingPlugin(watch)]]),
    });

    const stopped = watchPluginServices([makeHandle("orders")], ctx).stop();
    hasStopped.resolve();
    await stopped;
    await new Promise((r) => setTimeout(r, 0));

    expect(events).toEqual([]);
    expect(ctx.deps.startService).not.toHaveBeenCalled();
  });

  it("should call onFinished after a restart that fails too", async () => {
    const channel = signalChannel();
    const { ctx } = makeContext({
      plugins: new Map([["custom", watchingPlugin(() => channel.iterable)]]),
      deps: { startService: () => Promise.reject(new Error("boom")) },
    });
    const finished = Promise.withResolvers<string>();
    const onFinished = async (name: string) => finished.resolve(name);

    const watcher = watchPluginServices([makeHandle("orders")], ctx, { onFinished });
    channel.send({ action: "restart", reason: "changed" });

    expect(await finished.promise).toBe("orders");
    await watcher.stop();
  });

  it("should not watch services of a type no plugin provides", () => {
    const watch = mock(() => signalChannel().iterable);
    const { ctx } = makeContext({ plugins: new Map([["other", watchingPlugin(watch)]]) });

    void watchPluginServices([], ctx).stop();

    expect(watch).not.toHaveBeenCalled();
  });
});

describe("validateRestartTargets", () => {
  it("should reject unknown and skip-mode services", () => {
    expect(() => validateRestartTargets(["nope"], config)).toThrow(
      'Unknown service "nope". Check the services in lo1.yaml.',
    );
    expect(() => validateRestartTargets(["off"], config)).toThrow(
      'Service "off" has mode: skip, so lo1 does not run it.',
    );
    expect(() => validateRestartTargets(["api", "seed"], config)).not.toThrow();
  });
});
