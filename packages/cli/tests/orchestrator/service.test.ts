import { afterEach, beforeEach, describe, it, expect, mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  startService,
  ServiceStartError,
  type StartServiceOptions,
  type StartServiceDeps,
} from "../../src/orchestrator/service";
import { ComposeExecError } from "../../src/runner/compose";
import { initLogDir, logDir } from "../../src/logs/writer";
import type { OutputLine, ProcessHandle } from "../../src/runner/process";
import { ReadinessProbeError } from "../../src/readiness/probe";
import type { WorkspaceConfig, ServiceConfig, ServicePlan } from "@lo1/sdk";
import {
  buildEndpointRegistry,
  buildServiceEnv,
  type EndpointRegistry,
} from "../../src/discovery/registry";

function makeConfig(services: Record<string, Partial<ServiceConfig>> = {}): WorkspaceConfig {
  const svcEntries: Record<string, ServiceConfig> = {};
  for (const [name, overrides] of Object.entries(services)) {
    svcEntries[name] = {
      type: "service",
      path: `./${name}`,
      mode: "dev",
      dependsOn: [],
      command: "echo hi",
      port: 3000,
      ...overrides,
    } as ServiceConfig;
  }
  return { version: "1", name: "my-platform", services: svcEntries };
}

function makeRegistry(): EndpointRegistry {
  return buildEndpointRegistry(makeConfig());
}

/** A process that keeps running, unless `overrides` says otherwise. */
function fakeProcess(serviceName: string, overrides: Partial<ProcessHandle> = {}): ProcessHandle {
  return {
    serviceName,
    pid: 12345,
    running: true,
    stop: mock(() => Promise.resolve(0)),
    exitPromise: new Promise(() => {}),
    commandExited: new Promise(() => {}),
    detach: mock(() => {}),
    ...overrides,
  };
}

function makeDeps(overrides: Partial<StartServiceDeps> = {}): StartServiceDeps {
  return {
    startProcess: mock(({ serviceName }) => fakeProcess(serviceName)),
    executeHook: mock((_name, _cmd, _opts) => Promise.resolve({ exitCode: 0, hookName: _name })),
    buildServiceEnv: mock((_name, _svc, _reg, _mode) => ({ PORT: "3000" })),
    waitForReady: mock(() => Promise.resolve()),
    composeUp: mock(() => Promise.resolve()),
    composeWait: mock(() => Promise.resolve()),
    composeLogs: mock(() => ({ kill: mock(() => {}), catchUp: mock(async () => {}), ended: Promise.resolve() })),
    composeStop: mock(() => Promise.resolve()),
    findComposeHelpers: mock(() => Promise.resolve([] as string[])),
    ...overrides,
  };
}

const compose = { projectName: "lo1-my-platform", fileArgs: [".lo1/c.yaml"], cwd: "/workspace" };

function exitingProcess(code: number | null, stop = mock(() => Promise.resolve(code))) {
  return mock(({ serviceName }: { serviceName: string }) =>
    fakeProcess(serviceName, {
      running: false,
      stop,
      exitPromise: Promise.resolve(code),
      commandExited: Promise.resolve(code),
    }),
  );
}

function makeOptions(overrides: Partial<StartServiceOptions> = {}): StartServiceOptions {
  const config = makeConfig({ api: {} });
  return {
    serviceName: "api",
    serviceConfig: config.services.api,
    config,
    registry: makeRegistry(),
    workspaceDir: "/workspace",
    compose,
    ...overrides,
  };
}

/**
 * The error from starting a service, or undefined if it started. `expect().rejects` would ignore
 * the test's timeout, and hang if the service never started or failed.
 */
async function getStartError(options: StartServiceOptions, deps: StartServiceDeps) {
  try {
    await startService(options, deps);
  } catch (err) {
    return (err as Error).message;
  }
}

describe("startService", () => {
  it("should use ProcessRunner for dev-mode builtin with command", async () => {
    const deps = makeDeps();
    const options = makeOptions();

    const handle = await startService(options, deps);

    expect(handle.serviceName).toBe("api");
    expect(handle.type).toBe("process");
    expect(deps.startProcess).toHaveBeenCalledTimes(1);
  });

  it("should use ProcessRunner for frontend type", async () => {
    const config = makeConfig({ web: { type: "app", command: "vite" } });
    const deps = makeDeps();
    const options = makeOptions({
      serviceName: "web",
      serviceConfig: config.services.web,
      config,
    });

    const handle = await startService(options, deps);

    expect(handle.type).toBe("process");
  });

  it("should return compose handle for container-mode with containerImage", async () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "myapp:latest", command: undefined },
    });
    const deps = makeDeps();
    const options = makeOptions({
      serviceConfig: config.services.api,
      config,
    });

    const handle = await startService(options, deps);

    expect(handle.type).toBe("compose");
    expect(handle.running).toBe(true);
    expect(deps.startProcess).not.toHaveBeenCalled();
    const upOpts = (deps.composeUp as ReturnType<typeof mock>).mock.calls[0][0];
    expect(upOpts.services).toEqual(["api"]);
    expect(upOpts.noDeps).toBe(true);
    expect(upOpts.projectName).toBe("lo1-my-platform");
    const waitOpts = (deps.composeWait as ReturnType<typeof mock>).mock.calls[0][0];
    expect(waitOpts.services).toEqual(["api"]);
    expect(waitOpts.waitForExit).toEqual([]);
  });

  it("should recreate only the service, not its helpers, when restarting", async () => {
    const config = makeConfig({
      web: { mode: "container", compose: "compose.yaml" },
    });
    const deps = makeDeps({ findComposeHelpers: mock(() => Promise.resolve(["cache"])) });
    const options = makeOptions({
      serviceName: "web",
      serviceConfig: config.services.web,
      config,
      recreate: true,
    });

    await startService(options, deps);

    const calls = (deps.composeUp as ReturnType<typeof mock>).mock.calls.map((c) => c[0]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ services: ["cache"], noDeps: true });
    expect(calls[0].forceRecreate).toBeUndefined();
    expect(calls[1]).toMatchObject({ services: ["web"], noDeps: true, forceRecreate: true });
  });

  it("should start a compose service's own helpers but wait only on the service", async () => {
    const config = makeConfig({
      web: { mode: "container", compose: "compose.yaml" },
    });
    const deps = makeDeps({ findComposeHelpers: mock(() => Promise.resolve(["cache"])) });
    const options = makeOptions({ serviceName: "web", serviceConfig: config.services.web, config });

    await startService(options, deps);

    const upOpts = (deps.composeUp as ReturnType<typeof mock>).mock.calls[0][0];
    expect(upOpts.services).toEqual(["web", "cache"]);
    expect(upOpts.noDeps).toBe(true);
    const waitOpts = (deps.composeWait as ReturnType<typeof mock>).mock.calls[0][0];
    expect(waitOpts.services).toEqual(["web"]);
  });

  it("should wait for a container-mode init task to exit", async () => {
    const config = makeConfig({
      migrate: { mode: "container", containerImage: "migrate:1", initTask: true },
    });
    const deps = makeDeps();
    const options = makeOptions({
      serviceName: "migrate",
      serviceConfig: config.services.migrate,
      config,
    });

    await startService(options, deps);

    const waitOpts = (deps.composeWait as ReturnType<typeof mock>).mock.calls[0][0];
    expect(waitOpts.waitForExit).toEqual(["migrate"]);
  });

  it("should stop following logs when a compose service fails to become ready", async () => {
    const kill = mock(() => {});
    const config = makeConfig({ api: { mode: "container", containerImage: "api:1" } });
    const deps = makeDeps({
      composeLogs: mock(() => ({ kill, catchUp: async () => {}, ended: Promise.resolve() })),
      composeWait: mock(() => Promise.reject(new Error("unhealthy"))),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow("unhealthy");
    expect(kill).toHaveBeenCalled();
  });

  it("should show the rest of a failed container's logs before reporting the failure", async () => {
    const order: string[] = [];
    const config = makeConfig({ api: { mode: "container", containerImage: "api:1" } });
    const catchUp = async () => {
      await Bun.sleep(5);
      order.push("logs");
    };
    const deps = makeDeps({
      composeLogs: mock(() => ({ kill: () => {}, catchUp, ended: Promise.resolve() })),
      composeWait: mock(() => Promise.reject(new Error("exited with code 1"))),
    });

    try {
      await startService(makeOptions({ serviceConfig: config.services.api, config }), deps);
    } catch (err) {
      order.push((err as Error).message);
    }

    expect(order).toEqual(["logs", "exited with code 1"]);
  });

  it("should show a container's logs when Compose fails to start the service", async () => {
    const catchUp = mock(async () => {});
    const config = makeConfig({ api: { mode: "container", containerImage: "api:1" } });
    const deps = makeDeps({
      composeLogs: mock(() => ({ kill: () => {}, catchUp, ended: Promise.resolve() })),
      composeUp: mock(() => Promise.reject(new Error("dependency failed"))),
    });
    const { signal } = new AbortController();
    const options = makeOptions({ serviceConfig: config.services.api, config, signal });

    await expect(startService(options, deps)).rejects.toThrow("dependency failed");

    expect(catchUp).toHaveBeenCalledWith(signal);
  });

  it("should show the logs of a service's helpers when Compose fails to start it", async () => {
    const config = makeConfig({ api: { mode: "container", compose: "./docker-compose.yml" } });
    const deps = makeDeps({
      findComposeHelpers: mock(async () => ["db"]),
      composeUp: mock(() => Promise.reject(new Error("dependency failed"))),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow("dependency failed");

    const [logged] = (deps.composeLogs as ReturnType<typeof mock>).mock.calls[0];
    expect(logged.services).toEqual(["api", "db"]);
    expect(logged.since).toBeInstanceOf(Date);
  });

  it("should only follow a service's own logs, not its helpers', once it has started", async () => {
    const config = makeConfig({ api: { mode: "container", compose: "./docker-compose.yml" } });
    const deps = makeDeps({ findComposeHelpers: mock(async () => ["db"]) });

    await startService(makeOptions({ serviceConfig: config.services.api, config }), deps);

    const [logged] = (deps.composeLogs as ReturnType<typeof mock>).mock.calls[0];
    expect(logged.services).toEqual(["api"]);
  });

  it("should not wait for logs when Ctrl+C is what stopped a container from starting", async () => {
    const catchUp = mock(async () => {});
    const controller = new AbortController();
    const config = makeConfig({ api: { mode: "container", containerImage: "api:1" } });
    const deps = makeDeps({
      composeLogs: mock(() => ({ kill: () => {}, catchUp, ended: Promise.resolve() })),
      composeWait: mock(async () => {
        controller.abort();
        throw new Error("compose wait aborted");
      }),
    });
    const options = { serviceConfig: config.services.api, config, signal: controller.signal };

    await expect(startService(makeOptions(options), deps)).rejects.toThrow("aborted");

    expect(catchUp).not.toHaveBeenCalled();
  });

  it("should throw when a compose service has no compose project", async () => {
    const config = makeConfig({ api: { mode: "container", containerImage: "api:1" } });
    const options = makeOptions({
      serviceConfig: config.services.api,
      config,
      compose: undefined,
    });

    await expect(startService(options, makeDeps())).rejects.toThrow(ServiceStartError);
  });

  it("should refuse a plugin's service that comes without its plan", async () => {
    const config = makeConfig({ cache: { type: "redis" } });
    const options = makeOptions({
      serviceName: "cache",
      serviceConfig: config.services.cache,
      config,
    });

    await expect(startService(options, makeDeps())).rejects.toThrow(
      '"cache" has type "redis", but no plugin planned what to run',
    );
  });

  it("should wait for a dev-mode init task to exit before returning", async () => {
    const config = makeConfig({ migrate: { initTask: true, readinessProbe: "http://x/health" } });
    const deps = makeDeps({ startProcess: exitingProcess(0) });
    const options = makeOptions({
      serviceName: "migrate",
      serviceConfig: config.services.migrate,
      config,
    });

    const handle = await startService(options, deps);

    expect(handle.running).toBe(false);
    expect(deps.waitForReady).not.toHaveBeenCalled();
  });

  it("should fail when a dev-mode init task exits non-zero", async () => {
    const config = makeConfig({ migrate: { initTask: true } });
    const stop = mock(() => Promise.resolve(3));
    const deps = makeDeps({ startProcess: exitingProcess(3, stop) });
    const options = makeOptions({
      serviceName: "migrate",
      serviceConfig: config.services.migrate,
      config,
    });

    await expect(startService(options, deps)).rejects.toThrow(
      'Init task "migrate" exited with code 3',
    );
    expect(stop).toHaveBeenCalled();
  });

  it("should run postStart only after a dev-mode init task has exited", async () => {
    const config = makeConfig({ migrate: { initTask: true, hooks: { postStart: "echo ok" } } });
    const deps = makeDeps({ startProcess: exitingProcess(1) });
    const options = makeOptions({
      serviceName: "migrate",
      serviceConfig: config.services.migrate,
      config,
    });

    await expect(startService(options, deps)).rejects.toThrow(ServiceStartError);
    expect(deps.executeHook).not.toHaveBeenCalled();
  });

  it("should stop a dev-mode init task when startup is aborted", async () => {
    const stop = mock(() => Promise.resolve(null));
    const config = makeConfig({ migrate: { initTask: true } });
    const deps = makeDeps({
      startProcess: mock(({ serviceName }) => fakeProcess(serviceName, { stop })),
    });
    const controller = new AbortController();
    const options = makeOptions({
      serviceName: "migrate",
      serviceConfig: config.services.migrate,
      config,
      signal: controller.signal,
    });

    const started = startService(options, deps);
    controller.abort();

    await expect(started).rejects.toThrow("Startup aborted");
    expect(stop).toHaveBeenCalled();
  });

  it("should call preStart hook before starting runner", async () => {
    const callOrder: string[] = [];
    const config = makeConfig({
      api: { hooks: { preStart: "echo setup" } },
    });
    const deps = makeDeps({
      executeHook: mock((_name, _cmd, _opts) => {
        callOrder.push("hook");
        return Promise.resolve({ exitCode: 0, hookName: _name });
      }),
      startProcess: mock(({ serviceName }) => {
        callOrder.push("start");
        return fakeProcess(serviceName);
      }),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await startService(options, deps);

    expect(callOrder).toEqual(["hook", "start"]);
  });

  it("should call postStart hook after starting runner", async () => {
    const callOrder: string[] = [];
    const config = makeConfig({
      api: { hooks: { postStart: "echo ready" } },
    });
    const deps = makeDeps({
      executeHook: mock((_name, _cmd, _opts) => {
        callOrder.push("hook");
        return Promise.resolve({ exitCode: 0, hookName: _name });
      }),
      startProcess: mock(({ serviceName }) => {
        callOrder.push("start");
        return fakeProcess(serviceName);
      }),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await startService(options, deps);

    expect(callOrder).toEqual(["start", "hook"]);
  });

  it("should skip hooks when not defined", async () => {
    const deps = makeDeps();
    const options = makeOptions();

    await startService(options, deps);

    expect(deps.executeHook).not.toHaveBeenCalled();
  });

  it("should pass 'host' consumer mode for dev-mode process runner", async () => {
    const deps = makeDeps();
    const options = makeOptions();

    await startService(options, deps);

    const [name, , , mode] = (deps.buildServiceEnv as ReturnType<typeof mock>).mock.calls[0];
    expect(name).toBe("api");
    expect(mode).toBe("host");
  });

  it("should throw on dev-mode service with no command", async () => {
    const config = makeConfig({ api: { command: undefined } });
    const deps = makeDeps();
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow(ServiceStartError);
  });

  it("should call waitForReady when readinessProbe is configured and probe succeeds", async () => {
    const config = makeConfig({
      api: { readinessProbe: "http://localhost:3000/health" },
    });
    const deps = makeDeps();
    const options = makeOptions({ serviceConfig: config.services.api, config });

    const handle = await startService(options, deps);

    expect(handle.serviceName).toBe("api");
    expect(deps.waitForReady).toHaveBeenCalledTimes(1);
    const probeOpts = (deps.waitForReady as ReturnType<typeof mock>).mock.calls[0][0];
    expect(probeOpts.url).toBe("http://localhost:3000/health");
    expect(probeOpts.serviceName).toBe("api");
  });

  it("should name a container's service and give Docker's reason when it can't start", async () => {
    const config = makeConfig({
      api: { mode: "container", containerImage: "myap:latest", command: undefined },
    });
    const stderr = " Image myap:latest Pulling\nError response from daemon: pull access denied\n";
    const deps = makeDeps({
      composeUp: mock(() =>
        Promise.reject(new ComposeExecError("docker compose up failed with exit code 1", stderr)),
      ),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow(
      'Service "api" couldn\'t start: docker compose up failed with exit code 1: ' +
        "Error response from daemon: pull access denied",
    );
  });

  it("should run hooks in the service's folder, with its env, signal and output", async () => {
    const config = makeConfig({
      api: { path: "./services/api", hooks: { preStart: "./setup.sh", postStart: "./check.sh" } },
    });
    const deps = makeDeps();
    const { signal } = new AbortController();
    const onHookOutput = () => {};
    const options = makeOptions({
      serviceConfig: config.services.api,
      config,
      signal,
      onHookOutput,
    });

    await startService(options, deps);

    const settings = {
      cwd: resolve("/workspace/services/api"),
      env: { PORT: "3000" },
      omit: [],
      signal,
      onOutput: onHookOutput,
    };
    expect((deps.executeHook as ReturnType<typeof mock>).mock.calls).toEqual([
      ["api:preStart", "./setup.sh", settings],
      ["api:postStart", "./check.sh", settings],
    ]);
  });

  it("should keep a variable that has no value from coming from the user's shell", async () => {
    const config = makeConfig({
      db: { mode: "skip" },
      api: { env: { DB: "${{ db.url }}", KEEP: "yes" }, hooks: { preStart: "./setup.sh" } },
    });
    const deps = makeDeps({ buildServiceEnv });
    const options = makeOptions({
      serviceConfig: config.services.api,
      config,
      registry: buildEndpointRegistry(config),
    });

    // As when lo1 runs from something that another lo1 started.
    process.env.LO1_SERVICE_DB_URL = "http://elsewhere";
    const handle = await startService(options, deps).finally(() => {
      delete process.env.LO1_SERVICE_DB_URL;
    });

    const [started] = (deps.startProcess as ReturnType<typeof mock>).mock.calls[0];
    const [, , hook] = (deps.executeHook as ReturnType<typeof mock>).mock.calls[0];
    for (const { env, omit } of [started, hook, handle]) {
      expect(env.KEEP).toBe("yes");
      expect(env).not.toHaveProperty("DB");
      expect(omit).toEqual(["DB", "LO1_SERVICE_DB_URL"]);
    }
  });

  it("should keep a dependency's variable with no value from coming from the user's shell", async () => {
    const config = makeConfig({ db: {}, api: { dependsOn: ["db"] } });
    const plan: ServicePlan = {
      run: { kind: "process", command: "serve" },
      dependentEnv: () => ({ DATABASE_URL: undefined }),
    };
    const deps = makeDeps({ buildServiceEnv });
    const options = makeOptions({
      serviceConfig: config.services.api,
      config,
      registry: buildEndpointRegistry(config, {}, new Map([["db", plan]])),
    });

    await startService(options, deps);

    const [started] = (deps.startProcess as ReturnType<typeof mock>).mock.calls[0];
    expect(started.omit).toEqual(["DATABASE_URL"]);
  });

  it.each([
    ["every one of a service's, except those another waits to finish", false, ["db", "db-ui"]],
    ["all but the main one of an init task", true, ["db-ui"]],
  ])("should need a plan's containers to keep running: %s", async (_case, initTask, expected) => {
    const config = makeConfig({ db: { type: "box", command: undefined, initTask } });
    const deps = makeDeps();
    const options = makeOptions({
      serviceName: "db",
      serviceConfig: config.services.db,
      config,
      plugin: {
        run: {
          kind: "containers",
          containers: {
            main: {
              image: "db:1",
              depends_on: {
                setup: { condition: "service_completed_successfully" },
                ui: { condition: "service_started" },
              },
            },
            setup: { image: "setup:1" },
            ui: { image: "ui:1" },
          },
        },
        beforeStart: async () => {},
        prepare: async () => {},
      },
    });

    await startService(options, deps);

    expect(deps.composeWait).toHaveBeenCalledWith(
      expect.objectContaining({
        services: ["db", "db-setup", "db-ui"],
        waitForExit: initTask ? ["db"] : [],
        mustKeepRunning: expected,
      }),
    );
  });

  it("should wait for a started service to be saved before it waits for it to be ready", async () => {
    const calls: string[] = [];
    const config = makeConfig({ api: { readinessProbe: "http://localhost:3000" } });
    const deps = makeDeps({ waitForReady: mock(async () => void calls.push("ready")) });
    const onStarted = async ({ serviceName }: { serviceName: string }) => {
      calls.push(`saving ${serviceName}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      calls.push(`saved ${serviceName}`);
    };
    const options = makeOptions({ serviceConfig: config.services.api, config, onStarted });

    await startService(options, deps);

    expect(calls).toEqual(["saving api", "saved api", "ready"]);
  });

  it("should stop the process when its postStart hook fails", async () => {
    const config = makeConfig({ api: { hooks: { postStart: "exit 3" } } });
    const deps = makeDeps({ executeHook: mock(() => Promise.reject(new Error("exit 3"))) });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow("exit 3");

    const [started] = (deps.startProcess as ReturnType<typeof mock>).mock.results;
    expect(started.value.stop).toHaveBeenCalledTimes(1);
  });

  describe("on a restart", () => {
    const failing = (reason: string) => mock(() => Promise.reject(new Error(reason)));
    const stopOf = (deps: StartServiceDeps) =>
      (deps.startProcess as ReturnType<typeof mock>).mock.results[0].value.stop;

    it.each([
      ["never gets ready", { waitForReady: failing("timed out") }, "timed out"],
      ["has a postStart hook that fails", { executeHook: failing("exit 3") }, "exit 3"],
    ])("should leave a new process running when it %s", async (_case, failure, reason) => {
      const config = makeConfig({
        api: { readinessProbe: "http://localhost:3000", hooks: { postStart: "./warm.sh" } },
      });
      const deps = makeDeps(failure);
      const options = makeOptions({ serviceConfig: config.services.api, config, recreate: true });

      await expect(startService(options, deps)).rejects.toThrow(reason);

      expect(stopOf(deps)).not.toHaveBeenCalled();
    });

    it("should stop a new process that can't be saved, since nothing else could", async () => {
      const deps = makeDeps();
      const options = makeOptions({ recreate: true, onStarted: failing("disk full") });

      await expect(startService(options, deps)).rejects.toThrow("disk full");

      expect(stopOf(deps)).toHaveBeenCalledTimes(1);
    });

    it("should stop an init task on Ctrl+C", async () => {
      const config = makeConfig({ api: { initTask: true } });
      const deps = makeDeps();
      const options = makeOptions({
        serviceConfig: config.services.api,
        config,
        recreate: true,
        signal: AbortSignal.abort(),
      });

      await expect(startService(options, deps)).rejects.toThrow("aborted");

      expect(stopOf(deps)).toHaveBeenCalledTimes(1);
    });

    describe("of a service in a container", () => {
      const failToFinish = async (
        initTask: boolean,
        recreate: boolean,
        step: "composeUp" | "composeWait" = "composeWait",
      ) => {
        const config = makeConfig({
          api: { mode: "container", containerImage: "api:1", initTask },
        });
        const deps = makeDeps({ [step]: failing("interrupted") });
        const options = makeOptions({ serviceConfig: config.services.api, config, compose, recreate });
        await expect(startService(options, deps)).rejects.toThrow("interrupted");
        return deps.composeStop;
      };

      it("should stop an init task's container when it doesn't finish", async () => {
        const composeStop = await failToFinish(true, true);

        expect(composeStop).toHaveBeenCalledWith({ ...compose, services: ["api"] });
      });

      it("should stop what Compose had started of an init task when it's interrupted", async () => {
        const composeStop = await failToFinish(true, true, "composeUp");

        expect(composeStop).toHaveBeenCalledWith({ ...compose, services: ["api"] });
      });

      it("should leave any other container running", async () => {
        expect(await failToFinish(false, true)).not.toHaveBeenCalled();
      });

      it("should leave stopping an init task's container to composeDown in lo1 up", async () => {
        expect(await failToFinish(true, false)).not.toHaveBeenCalled();
      });
    });
  });

  it("should stop process and throw when readinessProbe fails", async () => {
    const config = makeConfig({
      api: { readinessProbe: "http://localhost:3000/health" },
    });
    const stopMock = mock(() => Promise.resolve(0 as number | null));
    const deps = makeDeps({
      startProcess: mock(({ serviceName }) => fakeProcess(serviceName, { stop: stopMock })),
      waitForReady: mock(() =>
        Promise.reject(new ReadinessProbeError("api", "http://localhost:3000/health", "timed out")),
      ),
    });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    await expect(startService(options, deps)).rejects.toThrow(ReadinessProbeError);
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  describe("when the command ends before the readiness probe succeeds", () => {
    const config = makeConfig({ api: { readinessProbe: "http://localhost:3000/health" } });
    const options = makeOptions({ serviceConfig: config.services.api, config });

    it.each([
      ["exited with code 1", 1],
      ["couldn't run or was killed", null],
    ])("should fail at once and stop probing if it %s", async (reason, code) => {
      let probe: AbortSignal | undefined;
      const deps = makeDeps({
        // Something that it started still holds the output open, so `exitPromise` hasn't settled.
        startProcess: mock(({ serviceName }) =>
          fakeProcess(serviceName, { commandExited: Promise.resolve(code) }),
        ),
        waitForReady: mock(({ signal }) => {
          probe = signal;
          return new Promise<void>(() => {});
        }),
      });

      expect(await getStartError(options, deps)).toBe(
        `Service "api" ${reason} before it was ready. Run lo1 logs api to see its output`,
      );
      expect(probe?.aborted).toBe(true);
    });

    it("should keep probing if it exited with code 0, as it can have left a server running", async () => {
      const deps = makeDeps({
        startProcess: exitingProcess(0),
        waitForReady: async () => {
          await Bun.sleep(20);
          throw new Error("the probe's own result");
        },
      });

      expect(await getStartError(options, deps)).toBe("the probe's own result");
    });
  });

  it("should stop probing when startup is aborted", async () => {
    const config = makeConfig({ api: { readinessProbe: "http://localhost:3000/health" } });
    const controller = new AbortController();
    const deps = makeDeps({
      waitForReady: mock(
        ({ signal }) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("probe aborted")));
          }),
      ),
    });
    const { signal } = controller;
    const options = makeOptions({ serviceConfig: config.services.api, config, signal });

    setTimeout(() => controller.abort(), 20);

    expect(await getStartError(options, deps)).toBe("probe aborted");
  });

  describe("when a process fails to start", () => {
    let workspaceDir: string;
    beforeEach(async () => {
      workspaceDir = await mkdtemp(join(tmpdir(), "lo1-service-test-"));
      await initLogDir(workspaceDir);
      await appendFile(join(logDir(workspaceDir), "api.log"), "from an earlier run\n");
    });
    afterEach(() => rm(workspaceDir, { recursive: true, force: true }));

    /** Starts a service whose command writes to its log and then fails. */
    async function failToStart(
      service: Partial<ServiceConfig>,
      { lineCount = 25, ...overrides }: Partial<StartServiceOptions> & { lineCount?: number } = {},
    ) {
      const config = makeConfig({ api: service });
      const shown: OutputLine[] = [];
      const startProcess = mock(({ serviceName }: { serviceName: string }) => {
        const lines = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}\n`);
        appendFileSync(join(logDir(workspaceDir), "api.log"), lines.join(""));
        const exited = Promise.resolve(1);
        return fakeProcess(serviceName, { exitPromise: exited, commandExited: exited });
      });
      const waitForReady = () => new Promise<void>(() => {});
      const options = makeOptions({
        serviceConfig: config.services.api,
        config,
        workspaceDir,
        detached: true,
        onOutput: (line) => shown.push(line),
        ...overrides,
      });
      const error = await getStartError(options, makeDeps({ startProcess, waitForReady }));
      return { error, shown };
    }

    it.each([
      ["an init task", { initTask: true }],
      ["a service that isn't ready yet", { readinessProbe: "http://localhost:3000/health" }],
    ])("should show the last 20 lines of its log when detached: %s", async (_case, service) => {
      const { error, shown } = await failToStart(service);

      expect(error).toContain("exited with code 1");
      expect(error).toEndWith("Run lo1 logs api to see its output");
      expect(shown).toHaveLength(20);
      expect(shown[0]).toMatchObject({ service: "api", text: "line 6", isLogged: true });
      expect(shown[19].text).toBe("line 25");
    });

    it("should leave out what an earlier run wrote to its log", async () => {
      const { shown } = await failToStart({ initTask: true }, { lineCount: 2 });

      expect(shown.map(({ text }) => text)).toEqual(["line 1", "line 2"]);
    });

    it("should not show its output again when not detached", async () => {
      const { shown } = await failToStart({ initTask: true }, { detached: false });

      expect(shown).toEqual([]);
    });

    it("should not show its output after Ctrl+C", async () => {
      const { error, shown } = await failToStart(
        { initTask: true },
        { signal: AbortSignal.abort() },
      );

      expect(error).toBe("Startup aborted");
      expect(shown).toEqual([]);
    });

    it("should still say why it failed when its log can't be read", async () => {
      const { error } = await failToStart(
        { initTask: true },
        { workspaceDir: "/no/such/workspace" },
      );

      expect(error).toStartWith('Init task "api" exited with code 1.');
    });
  });

  it("should not call waitForReady when readinessProbe is not configured", async () => {
    const deps = makeDeps();
    const options = makeOptions();

    await startService(options, deps);

    expect(deps.waitForReady).not.toHaveBeenCalled();
  });
});
