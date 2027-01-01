import { describe, it, expect, mock } from "bun:test";
import { resolve } from "node:path";
import { createLogger, OrchestratorError } from "../../src/orchestrator/load";
import { startWorkspace } from "../../src/orchestrator/start";
import { buildEndpointRegistry } from "../../src/discovery/registry";
import type { ServiceHandle } from "../../src/orchestrator/service";
import type { OrchestratorDeps, OrchestratorEvent, WorkspaceState } from "../../src/orchestrator/types";
import type { WorkspaceConfig, Plugin, ServiceConfig } from "@lo1/sdk";

function makeConfig(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    version: "1",
    name: "my-platform",
    services: {
      api: {
        type: "service",
        path: "./services/api",
        port: 3000,
        mode: "dev",
        command: "npm start",
        dependsOn: [],
        initTask: false,
      },
      web: {
        type: "app",
        path: "./services/web",
        port: 4000,
        mode: "dev",
        command: "vite",
        dependsOn: ["api"],
        initTask: false,
      },
    },
    ...overrides,
  };
}

/** Keeps what's written in memory, starting from the state of a previous run if there is one. */
function fakeStateFile(state: WorkspaceState | null = null) {
  return {
    readState: mock(async () => state),
    writeState: mock(async (next: WorkspaceState) => void (state = next)),
    removeState: mock(async () => void (state = null)),
  };
}

function makeDeps(overrides: Partial<OrchestratorDeps> = {}): OrchestratorDeps {
  const config = makeConfig();
  return {
    loadConfig: mock(() => Promise.resolve(config)),
    loadPlugins: mock(() => Promise.resolve(new Map<string, Plugin>())),
    buildDag: mock(() => ({
      layers: [["api"], ["web"]],
      order: ["api", "web"],
      serviceCount: 2,
    })),
    buildEndpointRegistry: mock(buildEndpointRegistry),
    generateCompose: mock(() => ({
      yaml: "version: '3'",
      projectName: "lo1-my-platform",
      fileArgs: [".lo1/docker-compose.yml"],
      infraServices: ["lo1-my-platform-proxy"],
      appServices: [],
    })),
    writeComposeFile: mock(() => Promise.resolve(".lo1/docker-compose.yml")),
    writeProxyDockerfile: mock(() => Promise.resolve(".lo1/Dockerfile.proxy")),
    generateCaddyfile: mock(() => ({
      content: "caddy config",
      domains: ["api.my-platform.local"],
      internalDomains: ["api.my-platform.local"],
    })),
    writeCaddyfile: mock(() => Promise.resolve(".lo1/Caddyfile")),
    generateHostsBlock: mock(() => "127.0.0.1 api.my-platform.local"),
    applyHosts: mock(() => Promise.resolve()),
    removeHosts: mock(() => Promise.resolve()),
    checkComposeYaml: mock(() => Promise.resolve()),
    composeUp: mock(() => Promise.resolve()),
    composeWait: mock(() => Promise.resolve()),
    composeLogs: mock(() => ({ kill: mock(() => {}), catchUp: mock(async () => {}), ended: Promise.resolve() })),
    discoverExtraComposeServices: mock(() => Promise.resolve([])),
    composeDown: mock(() => Promise.resolve()),
    composePs: mock(() => Promise.resolve([])),
    execInContainer: mock(() => Promise.resolve({ stdout: "", stderr: "" })),
    startService: mock((opts) =>
      Promise.resolve({
        serviceName: opts.serviceName,
        type: "process" as const,
        running: true,
        stop: mock(() => Promise.resolve()),
      }),
    ),
    executeHook: mock((_name, _cmd, _opts) =>
      Promise.resolve({ exitCode: 0, hookName: _name }),
    ),
    trustCaddyCa: mock(() => Promise.resolve()),
    ...fakeStateFile(),
    withStateLock: (_dir, change) => change(),
    findPortConflicts: mock(() => Promise.resolve([])),
    initLogDir: mock(() => Promise.resolve()),
    ...overrides,
  };
}

describe("startWorkspace", () => {
  it("should time infrastructure and services, leaving out setup when there is none", async () => {
    const result = await startWorkspace({}, makeDeps());

    expect(result.timings.phases.map((p) => p.name)).toEqual(["infrastructure", "services"]);
    expect(result.timings.totalMs).toBeGreaterThanOrEqual(0);
  });

  it("should leave out the time beforeChanges takes, as the user may be typing a password", async () => {
    const beforeChanges = () => new Promise<void>((done) => setTimeout(done, 200));

    const { timings } = await startWorkspace({ beforeChanges }, makeDeps());

    expect(timings.totalMs).toBeLessThan(200);
    expect(timings.phases[0].ms).toBeLessThan(200);
  });

  it("should time setup when a postInfrastructure hook runs", async () => {
    const config = makeConfig({ hooks: { postInfrastructure: "./migrate.sh" } });
    const deps = makeDeps({ loadConfig: mock(() => Promise.resolve(config)) });

    const result = await startWorkspace({}, deps);

    expect(result.timings.phases.map((p) => p.name)).toEqual([
      "infrastructure",
      "setup",
      "services",
    ]);
  });

  it("should fail before starting anything when a port it needs is in use", async () => {
    const deps = makeDeps({
      findPortConflicts: mock(() =>
        Promise.resolve([{ port: 3000, owner: 'service "api"', setting: "services.api.port" }]),
      ),
    });

    await expect(startWorkspace({}, deps)).rejects.toThrow(
      'Port 3000 is already in use, but service "api" needs it',
    );
    expect(deps.composeUp).not.toHaveBeenCalled();
    expect(deps.startService).not.toHaveBeenCalled();
  });

  it("should load config from provided path", async () => {
    const deps = makeDeps();

    await startWorkspace({ configPath: "/my/config.yml" }, deps);

    expect(deps.loadConfig).toHaveBeenCalledWith("/my/config.yml");
  });

  it("should build DAG from config", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.buildDag).toHaveBeenCalledTimes(1);
  });

  it("should load plugins from config declarations", async () => {
    const config = makeConfig({ plugins: { custom: "@acme/lo1-plugin-custom" } });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
    });

    await startWorkspace({}, deps);

    const [declarations] = (deps.loadPlugins as ReturnType<typeof mock>).mock.calls[0];
    expect(declarations).toEqual({ custom: "@acme/lo1-plugin-custom" });
  });

  it("should throw on undeclared plugin type", async () => {
    const config = makeConfig({
      services: {
        api: {
          type: "custom",
          path: "./api",
          mode: "dev",
          dependsOn: [],
          initTask: false,
        },
      },
    });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
    });

    await expect(startWorkspace({}, deps)).rejects.toThrow(OrchestratorError);
    await expect(startWorkspace({}, deps)).rejects.toThrow("no matching plugin");
  });

  it("should generate and write compose file", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.generateCompose).toHaveBeenCalledTimes(1);
    expect(deps.writeComposeFile).toHaveBeenCalledTimes(1);
  });

  it("should generate and write Caddyfile", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.generateCaddyfile).toHaveBeenCalledTimes(1);
    expect(deps.writeCaddyfile).toHaveBeenCalledTimes(1);
  });

  it("should apply hosts entries", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.generateHostsBlock).toHaveBeenCalledTimes(1);
    expect(deps.applyHosts).toHaveBeenCalledTimes(1);
  });

  it("should call composeUp and composeWait with infra services", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    const upCalls = (deps.composeUp as ReturnType<typeof mock>).mock.calls;
    expect(upCalls).toHaveLength(1);
    expect(upCalls[0][0].services).toEqual(["lo1-my-platform-proxy"]);

    const waitCalls = (deps.composeWait as ReturnType<typeof mock>).mock.calls;
    expect(waitCalls).toHaveLength(1);
    expect(waitCalls[0][0].services).toEqual(["lo1-my-platform-proxy"]);
    expect(waitCalls[0][0].waitForExit).toEqual([]);
  });

  it("should start only infrastructure in the compose phase, not compose-run services", async () => {
    const deps = makeDeps({
      generateCompose: mock(() => ({
        yaml: "version: '3'",
        projectName: "lo1-my-platform",
        fileArgs: [".lo1/docker-compose.yml"],
        infraServices: ["postgres", "lo1-my-platform-proxy"],
        appServices: ["api"],
      })),
    });

    await startWorkspace({}, deps);

    const upCalls = (deps.composeUp as ReturnType<typeof mock>).mock.calls;
    expect(upCalls).toHaveLength(1);
    expect(upCalls[0][0].services).toEqual(["postgres", "lo1-my-platform-proxy"]);

    const waitCalls = (deps.composeWait as ReturnType<typeof mock>).mock.calls;
    expect(waitCalls).toHaveLength(1);
    expect(waitCalls[0][0].services).toEqual(["postgres", "lo1-my-platform-proxy"]);
  });

  it("should pass the compose project to each service it starts", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    const startCalls = (deps.startService as ReturnType<typeof mock>).mock.calls;
    expect(startCalls[0][0].compose).toEqual({
      projectName: "lo1-my-platform",
      fileArgs: [".lo1/docker-compose.yml"],
      cwd: ".",
    });
  });

  it("should release service log followers when the logs handle is killed", async () => {
    const releaseLogs = mock(() => {});
    const deps = makeDeps({
      startService: mock((opts) =>
        Promise.resolve({
          serviceName: opts.serviceName,
          type: "compose" as const,
          running: true,
          stop: mock(() => Promise.resolve()),
          releaseLogs,
        }),
      ),
    });

    const result = await startWorkspace({}, deps);
    result.logsHandle.kill();

    expect(releaseLogs).toHaveBeenCalledTimes(2);
  });

  it("should stop following the infrastructure's logs when the logs handle is killed", async () => {
    const kill = mock(() => {});

    const result = await startWorkspace({}, makeDeps({ composeLogs: () => ({ kill, catchUp: async () => {}, ended: Promise.resolve() }) }));
    expect(kill).not.toHaveBeenCalled();
    result.logsHandle.kill();

    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("should show the rest of the infrastructure's logs and stop following them when it fails", async () => {
    const kill = mock(() => {});
    const catchUp = mock(async () => {});
    const composeWait = () => Promise.reject(new Error("postgres is unhealthy"));
    const deps = makeDeps({ composeLogs: () => ({ kill, catchUp, ended: Promise.resolve() }), composeWait });

    await expect(startWorkspace({}, deps)).rejects.toThrow("postgres is unhealthy");

    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("should show the infrastructure's logs when Compose fails to start it", async () => {
    const catchUp = mock(async () => {});
    const composeUp = () => Promise.reject(new Error("dependency failed"));
    const composeLogs = () => ({ kill: () => {}, catchUp, ended: Promise.resolve() });

    await expect(startWorkspace({}, makeDeps({ composeLogs, composeUp }))).rejects.toThrow(
      "dependency failed",
    );

    expect(catchUp).toHaveBeenCalledTimes(1);
  });

  it("should show what Compose prints while starting the infrastructure, by stream", async () => {
    const composeUp: OrchestratorDeps["composeUp"] = async ({ onOutput }) => {
      onOutput?.({ stream: "stdout", text: "pulling postgres\n" });
      onOutput?.({ stream: "stderr", text: "slow network\n" });
    };
    const events: OrchestratorEvent[] = [];

    await startWorkspace({ onEvent: (event) => events.push(event) }, makeDeps({ composeUp }));

    const lines = events.flatMap((event) => (event.kind === "output" ? [event.line] : []));
    expect(lines).toMatchObject([
      { service: "infrastructure", stream: "stdout", text: "pulling postgres" },
      { service: "infrastructure", stream: "stderr", text: "slow network" },
    ]);
  });

  it("should start services detached, and save the mode override, when asked to", async () => {
    const deps = makeDeps();

    await startWorkspace({ detached: true, modeOverride: "dev" }, deps);

    expect(deps.startService).toHaveBeenCalledWith(expect.objectContaining({ detached: true }));
    expect(await deps.readState(".")).toMatchObject({ modeOverride: "dev" });
  });

  it("should pass initTaskServices as waitForExit from extraCompose config", async () => {
    const config = makeConfig({
      extraCompose: {
        file: "./infrastructure.compose.yaml",
        initTaskServices: ["api_migrator", "localstack_init"],
      },
    });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      discoverExtraComposeServices: mock(() =>
        Promise.resolve(["postgres", "api_migrator", "localstack_init"]),
      ),
      generateCompose: mock(() => ({
        yaml: "version: '3'",
        projectName: "lo1-my-platform",
        fileArgs: [".lo1/docker-compose.yml", "./infrastructure.compose.yaml"],
        infraServices: ["lo1-my-platform-proxy"],
        appServices: [],
      })),
    });

    await startWorkspace({}, deps);

    const waitCalls = (deps.composeWait as ReturnType<typeof mock>).mock.calls;
    expect(waitCalls).toHaveLength(1);
    expect(waitCalls[0][0].waitForExit).toEqual(["api_migrator", "localstack_init"]);
  });

  it("should leave service-level init tasks to their layer and report them completed", async () => {
    const config = makeConfig({
      services: {
        api: {
          type: "service",
          path: "./services/api",
          port: 3000,
          mode: "dev",
          command: "npm start",
          dependsOn: [],
          initTask: false,
        },
        migrator: {
          type: "service",
          path: "./services/migrator",
          mode: "container",
          containerImage: "migrator:latest",
          dependsOn: [],
          initTask: true,
        },
      },
    });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      buildDag: mock(() => ({
        layers: [["api", "migrator"]],
        order: ["api", "migrator"],
        serviceCount: 2,
      })),
      generateCompose: mock(() => ({
        yaml: "version: '3'",
        projectName: "lo1-my-platform",
        fileArgs: [".lo1/docker-compose.yml"],
        infraServices: ["lo1-my-platform-proxy"],
        appServices: ["migrator"],
      })),
    });

    const events: OrchestratorEvent[] = [];
    await startWorkspace({ onEvent: (e) => events.push(e) }, deps);

    const waitCalls = (deps.composeWait as ReturnType<typeof mock>).mock.calls;
    expect(waitCalls).toHaveLength(1);
    expect(waitCalls[0][0].waitForExit).toEqual([]);
    expect(events).toContainEqual({ kind: "service", service: "migrator", status: "completed" });
    expect(events).toContainEqual({ kind: "service", service: "api", status: "started" });
  });

  it("should skip composeUp and composeWait when no infra or app services", async () => {
    const deps = makeDeps({
      generateCompose: mock(() => ({
        yaml: "version: '3'",
        projectName: "lo1-my-platform",
        fileArgs: [".lo1/docker-compose.yml"],
        infraServices: [],
        appServices: [],
      })),
    });

    await startWorkspace({}, deps);

    expect(deps.composeUp).not.toHaveBeenCalled();
    expect(deps.composeWait).not.toHaveBeenCalled();
  });

  it("should write initial state after infra and update after services", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.writeState).toHaveBeenCalledTimes(2);

    const initialState = (deps.writeState as ReturnType<typeof mock>).mock.calls[0][0];
    expect(initialState.workspaceName).toBe("my-platform");
    expect(initialState.projectName).toBe("lo1-my-platform");
    expect(initialState.services).toEqual({});

    const finalState = (deps.writeState as ReturnType<typeof mock>).mock.calls[1][0];
    expect(finalState.workspaceName).toBe("my-platform");
    expect(finalState.services).toHaveProperty("api");
    expect(finalState.services).toHaveProperty("web");
    expect(finalState.services.api.runner).toBe("process");
    expect(finalState.services.web.runner).toBe("process");
  });

  it("should call postInfrastructure hook when defined", async () => {
    const config = makeConfig({ hooks: { postInfrastructure: "echo infra-ready" } });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
    });

    await startWorkspace({}, deps);

    const hookCalls = (deps.executeHook as ReturnType<typeof mock>).mock.calls;
    const infraHook = hookCalls.find(
      (c: unknown[]) => c[0] === "workspace:postInfrastructure",
    );
    expect(infraHook).toBeDefined();
  });

  it("should start services in DAG layer order", async () => {
    const startOrder: string[] = [];
    const deps = makeDeps({
      startService: mock((opts) => {
        startOrder.push(opts.serviceName);
        return Promise.resolve({
          serviceName: opts.serviceName,
          type: "process" as const,
          running: true,
          stop: mock(() => Promise.resolve()),
        });
      }),
    });

    const result = await startWorkspace({}, deps);

    expect(startOrder).toEqual(["api", "web"]);
    expect(result.handles).toHaveLength(2);
  });

  it("should call postSetup hook after all services started", async () => {
    const callOrder: string[] = [];
    const config = makeConfig({ hooks: { postSetup: "echo done" } });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      startService: mock((opts) => {
        callOrder.push("start");
        return Promise.resolve({
          serviceName: opts.serviceName,
          type: "process" as const,
          running: true,
          stop: mock(() => Promise.resolve()),
        });
      }),
      executeHook: mock((_name, _cmd, _opts) => {
        callOrder.push(`hook:${_name}`);
        return Promise.resolve({ exitCode: 0, hookName: _name });
      }),
    });

    await startWorkspace({}, deps);

    const setupIndex = callOrder.indexOf("hook:workspace:postSetup");
    const lastStart = callOrder.lastIndexOf("start");
    expect(setupIndex).toBeGreaterThan(lastStart);
  });

  it("should apply mode override to all services", async () => {
    const config = makeConfig();
    for (const service of Object.values(config.services)) service.containerImage = "app:1";
    const deps = makeDeps({ loadConfig: mock(() => Promise.resolve(config)) });

    await startWorkspace({ modeOverride: "container" }, deps);

    const buildDagCall = (deps.buildDag as ReturnType<typeof mock>).mock.calls[0][0];
    for (const svc of Object.values(buildDagCall.services) as ServiceConfig[]) {
      expect(svc.mode).toBe("container");
    }
  });

  it("should emit phase events for each step", async () => {
    const deps = makeDeps();
    const events: OrchestratorEvent[] = [];

    await startWorkspace({ onEvent: (e) => events.push(e) }, deps);

    const phases = events
      .filter((e): e is Extract<OrchestratorEvent, { kind: "phase" }> => e.kind === "phase")
      .map((e) => e.phase);

    expect(phases).toContain("Loading config");
    expect(phases).toContain("Starting infrastructure"); // default mock has infraServices
    expect(phases).toContain("Starting services");
    expect(phases).toContain("Ready");
  });

  it("should trust Caddy CA when TLS is enabled", async () => {
    const config = makeConfig({
      proxy: {
        tld: "local",
        port: 443,
        enabled: true,
        tls: {
          port: 443,
          enabled: true,
          mode: "internal",
          }
      }
    });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
    });

    await startWorkspace({}, deps);

    expect(deps.trustCaddyCa).toHaveBeenCalledTimes(1);
    expect(deps.trustCaddyCa).toHaveBeenCalledWith("lo1-my-platform-proxy", ".");
  });

  it("should report a partial CA trust as an error event", async () => {
    const config = makeConfig({
      proxy: {
        tld: "local",
        port: 443,
        enabled: true,
        tls: { port: 443, enabled: true, mode: "internal" },
      },
    });
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      trustCaddyCa: mock(() => Promise.resolve({ warning: "certutil is missing" })),
    });
    const events: OrchestratorEvent[] = [];

    await startWorkspace({ onEvent: (e) => events.push(e) }, deps);

    expect(events).toContainEqual({ kind: "error", message: "certutil is missing" });
  });

  it("should skip TLS trust when TLS is not enabled", async () => {
    const deps = makeDeps();

    await startWorkspace({}, deps);

    expect(deps.trustCaddyCa).not.toHaveBeenCalled();
  });

  it("should skip TLS trust when the proxy issues no certificates itself", async () => {
    const tls = { port: 443, enabled: true, mode: "internal" as const };
    const config = makeConfig({ proxy: { tld: "local", port: 80, enabled: true, tls } });
    const deps = makeDeps({
      loadConfig: async () => config,
      generateCaddyfile: () => ({ content: "", domains: [], internalDomains: [] }),
    });

    await startWorkspace({}, deps);

    expect(deps.trustCaddyCa).not.toHaveBeenCalled();
  });

  it("should skip hosts application when block is empty", async () => {
    const deps = makeDeps({
      generateHostsBlock: mock(() => ""),
    });

    await startWorkspace({}, deps);

    expect(deps.applyHosts).not.toHaveBeenCalled();
  });

  it("should not ask Compose to check the file when no plugin planned a container", async () => {
    const config = makeConfig();
    config.services.api = { ...config.services.api, type: "box", command: undefined };
    const box: Plugin = { api: 1, plan: () => ({ run: { kind: "process", command: "serve" } }) };
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      loadPlugins: mock(() => Promise.resolve(new Map([["box", box]]))),
    });

    await startWorkspace({}, deps);

    expect(deps.checkComposeYaml).not.toHaveBeenCalled();
    expect(deps.composeUp).toHaveBeenCalled();
  });

  it("should clean up stale workspace before starting", async () => {
    const staleState: WorkspaceState = {
      workspaceName: "old-platform",
      projectName: "lo1-old-platform",
      fileArgs: [".lo1/docker-compose.yml"],
      workspaceDir: ".",
      services: {
        api: { runner: "process", pid: 99999 },
      },
    };
    const deps = makeDeps({
      ...fakeStateFile(staleState),
    });

    await startWorkspace({}, deps);

    // composeDown called at least once for cleanup (and possibly once more for normal flow)
    const composeDownCalls = (deps.composeDown as ReturnType<typeof mock>).mock.calls;
    expect(composeDownCalls.length).toBeGreaterThanOrEqual(1);
    expect(composeDownCalls[0][0].projectName).toBe("lo1-old-platform");

    // removeState called for cleanup before normal flow writes new state
    expect(deps.removeState).toHaveBeenCalledTimes(1);
  });

  describe("when a previous run is still up", () => {
    const previous: WorkspaceState = {
      workspaceName: "my-platform",
      projectName: "lo1-my-platform",
      fileArgs: [".lo1/docker-compose.yml"],
      workspaceDir: ".",
      services: {},
    };

    it("should leave it running when a service's plugin settings are wrong", async () => {
      const config = makeConfig({ plugins: { box: "./box.mjs" } });
      config.services.api = { ...config.services.api, type: "box" };
      const box: Plugin = {
        api: 1,
        plan: () => ({ run: { kind: "process", command: "run" } }),
        config: {
          "~standard": {
            version: 1,
            vendor: "test",
            validate: () => ({ issues: [{ message: "Expected a number" }] }),
          },
        },
      };
      const onLoaded = mock(() => {});
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        loadPlugins: mock(() => Promise.resolve(new Map([["box", box]]))),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({ onLoaded }, deps)).rejects.toThrow("Expected a number");

      expect(onLoaded).not.toHaveBeenCalled();
      expect(deps.composeDown).not.toHaveBeenCalled();
      expect(deps.removeState).not.toHaveBeenCalled();
      expect(deps.writeComposeFile).not.toHaveBeenCalled();
      expect(deps.initLogDir).not.toHaveBeenCalled();
    });

    it.each([
      ["dev mode has no command", { mode: "dev", command: undefined }, "no command"],
      ["container mode has nothing to run", { mode: "container" }, "containerImage"],
    ] as const)("should leave it running when a service in %s", async (_case, api, problem) => {
      const config = makeConfig();
      config.services.api = { ...config.services.api, ...api };
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow(problem);

      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when the extraCompose file can't be read", async () => {
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(makeConfig({ extraCompose: "./missing.yaml" }))),
        discoverExtraComposeServices: mock(() => Promise.reject(new Error("no such file"))),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("no such file");

      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when a service's own Compose file can't be read", async () => {
      const config = makeConfig();
      config.services.api = { ...config.services.api, mode: "container", compose: "missing.yaml" };
      const readServices = mock(() => Promise.reject(new Error("no such file")));
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        discoverExtraComposeServices: readServices,
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({ workspaceDir: "/shop" }, deps)).rejects.toThrow("no such file");

      expect(readServices).toHaveBeenCalledWith(
        resolve("/shop", "services", "api", "missing.yaml"),
        "/shop",
      );
      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should accept a Compose file given by its absolute path", async () => {
      const compose = resolve("/elsewhere/compose.yaml");
      const config = makeConfig();
      config.services.api = { ...config.services.api, mode: "container", compose };
      const readServices = mock(() => Promise.reject(new Error("stop here")));
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        discoverExtraComposeServices: readServices,
      });

      await expect(startWorkspace({ workspaceDir: "/shop" }, deps)).rejects.toThrow("stop here");

      expect(readServices).toHaveBeenCalledWith(compose, "/shop");
    });

    it("should leave it running when a planned service is in the extraCompose file too", async () => {
      const config = makeConfig({ extraCompose: "./infra.yaml" });
      config.services.api = { ...config.services.api, type: "box" };
      const box: Plugin = {
        api: 1,
        plan: () => ({ run: { kind: "containers", containers: { main: { image: "api:1" } } } }),
      };
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        loadPlugins: mock(() => Promise.resolve(new Map([["box", box]]))),
        discoverExtraComposeServices: mock(() => Promise.resolve(["api"])),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("one in the extraCompose file");

      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when a service's Compose file has a planned service too", async () => {
      const config = makeConfig();
      config.services.api = { ...config.services.api, type: "box" };
      config.services.web = { ...config.services.web, mode: "container", compose: "web.yaml" };
      const box: Plugin = {
        api: 1,
        plan: () => ({ run: { kind: "containers", containers: { main: { image: "api:1" } } } }),
      };
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        loadPlugins: mock(() => Promise.resolve(new Map([["box", box]]))),
        discoverExtraComposeServices: mock(() => Promise.resolve(["web", "api"])),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow('the Compose file of service "web"');

      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when Compose can't read what a plugin planned", async () => {
      const config = makeConfig();
      config.services.api = { ...config.services.api, type: "box", command: undefined };
      const healthcheck = { test: ["CMD", "ready"], interval: "5" };
      const box: Plugin = {
        api: 1,
        plan: () => ({
          run: { kind: "containers", containers: { main: { image: "api:1", healthcheck } } },
        }),
      };
      const onLoaded = mock(() => {});
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        loadPlugins: mock(() => Promise.resolve(new Map([["box", box]]))),
        checkComposeYaml: mock(() => Promise.reject(new Error('missing unit in duration "5"'))),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({ workspaceDir: "/shop", onLoaded }, deps)).rejects.toThrow(
        'planned for "api": missing unit in duration "5"',
      );

      expect(deps.checkComposeYaml).toHaveBeenCalledWith("version: '3'", {
        projectName: "lo1-my-platform",
        workspaceDir: "/shop",
      });
      expect(onLoaded).not.toHaveBeenCalled();
      expect(deps.composeDown).not.toHaveBeenCalled();
      expect(deps.writeComposeFile).not.toHaveBeenCalled();
    });

    it("should leave it running when interrupted while loading", async () => {
      const controller = new AbortController();
      const deps = makeDeps({
        loadPlugins: mock(() => {
          controller.abort();
          return Promise.resolve(new Map<string, Plugin>());
        }),
        readState: mock(() => Promise.resolve(previous)),
      });

      const onLoaded = mock(() => {});

      await expect(
        startWorkspace({ signal: controller.signal, onLoaded }, deps),
      ).rejects.toThrow("Startup aborted");

      expect(onLoaded).not.toHaveBeenCalled();
      expect(deps.composeDown).not.toHaveBeenCalled();
      expect(deps.removeState).not.toHaveBeenCalled();
    });

    it("should leave it running when a DNS credential is missing", async () => {
      const config = makeConfig({
        proxy: {
          enabled: true,
          port: 80,
          tld: "local",
          tls: {
            enabled: true,
            port: 443,
            mode: "acme",
            acme: { provider: "cloudflare", tokenEnv: "LO1_TEST_UNSET", domains: [], env: [] },
          },
        },
      } as unknown as Partial<WorkspaceConfig>);
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        readState: mock(() => Promise.resolve(previous)),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("LO1_TEST_UNSET");

      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when beforeChanges fails, as when sudo is refused", async () => {
      const onLoaded = mock(() => {});
      const deps = makeDeps({ readState: mock(() => Promise.resolve(previous)) });
      const beforeChanges = mock(() => Promise.reject(new Error("sudo authentication failed")));

      await expect(startWorkspace({ beforeChanges, onLoaded }, deps)).rejects.toThrow("sudo");

      expect(beforeChanges).toHaveBeenCalledWith({ config: makeConfig(), plannedServices: {} });
      expect(onLoaded).not.toHaveBeenCalled();
      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should leave it running when interrupted during beforeChanges", async () => {
      const controller = new AbortController();
      const onLoaded = mock(() => {});
      const deps = makeDeps({ readState: mock(() => Promise.resolve(previous)) });
      const beforeChanges = async () => controller.abort();

      await expect(
        startWorkspace({ signal: controller.signal, beforeChanges, onLoaded }, deps),
      ).rejects.toThrow("Startup aborted");

      expect(onLoaded).not.toHaveBeenCalled();
      expect(deps.composeDown).not.toHaveBeenCalled();
    });

    it("should call onLoaded, stop the previous run, clear its logs, then check ports", async () => {
      const calls: string[] = [];
      const record = (name: string) =>
        mock(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          calls.push(name);
        });
      const file = fakeStateFile(previous);
      const deps = makeDeps({
        ...file,
        composeDown: record("composeDown"),
        removeState: mock(async () => {
          await file.removeState();
          calls.push("removeState");
        }),
        initLogDir: record("initLogDir"),
        findPortConflicts: mock(async () => {
          calls.push("findPortConflicts");
          return [];
        }),
      });

      await startWorkspace({ onLoaded: () => calls.push("onLoaded") }, deps);

      expect(calls).toEqual([
        "onLoaded",
        "composeDown",
        "removeState",
        "initLogDir",
        "findPortConflicts",
      ]);
    });

    it("should keep its state and logs when stopping it fails", async () => {
      const onLoaded = mock(() => {});
      const deps = makeDeps({
        ...fakeStateFile(previous),
        composeDown: mock(() => Promise.reject(new Error("docker is not running"))),
      });

      await expect(startWorkspace({ onLoaded }, deps)).rejects.toThrow("docker is not running");

      // lo1 up tears down what's recorded once this is called, which finishes the stop.
      expect(onLoaded).toHaveBeenCalledTimes(1);
      expect(deps.removeState).not.toHaveBeenCalled();
      expect(deps.initLogDir).not.toHaveBeenCalled();
    });
  });

  it("should not have the previous run's processes stopped again if cleaning up fails", async () => {
    const api = { runner: "process" as const, pid: 99_999_999 };
    const file = fakeStateFile({
      workspaceName: "my-platform",
      projectName: "lo1-my-platform",
      fileArgs: [],
      workspaceDir: ".",
      services: { api },
    });
    const deps = makeDeps({
      ...file,
      composeDown: mock(() => Promise.reject(new Error("docker is not running"))),
    });

    await expect(startWorkspace({}, deps)).rejects.toThrow("docker is not running");

    expect((await file.readState())?.services).toEqual({});
  });

  it("should leave a newer run's containers alone if it took over during the cleanup", async () => {
    const newer = { workspaceName: "my-platform", projectName: "lo1-my-platform", fileArgs: [], workspaceDir: ".", services: {} };
    const file = fakeStateFile({ ...newer, runId: "previous-run" });
    const deps = makeDeps({
      ...file,
      // Suspended just after making the previous run its own, while another lo1 up started.
      writeState: mock(() => file.writeState({ ...newer, runId: "newer-run" })),
    });

    await expect(startWorkspace({ runId: "this-run" }, deps)).rejects.toThrow("Another lo1 up");

    expect(deps.composeDown).not.toHaveBeenCalled();
    expect((await file.readState())?.runId).toBe("newer-run");
  });

  it("should make a previous run its own before stopping it", async () => {
    const file = fakeStateFile({
      runId: "previous-run",
      workspaceName: "my-platform",
      projectName: "lo1-my-platform",
      fileArgs: [],
      workspaceDir: ".",
      services: {},
    });
    let runId: string | undefined;
    const deps = makeDeps({
      ...file,
      composeDown: mock(async () => void (runId = (await file.readState())?.runId)),
    });

    await startWorkspace({ runId: "this-run" }, deps);

    expect(runId).toBe("this-run");
  });

  it("should skip cleanup when no stale state exists", async () => {
    const deps = makeDeps(); // readState returns null by default
    const events: OrchestratorEvent[] = [];

    await startWorkspace({ onEvent: (e) => events.push(e) }, deps);

    const phases = events
      .filter((e): e is Extract<OrchestratorEvent, { kind: "phase" }> => e.kind === "phase")
      .map((e) => e.phase);

    expect(phases).not.toContain("Cleaning up previous workspace run");
    expect(deps.composeDown).not.toHaveBeenCalled();
  });

  describe("while it's starting", () => {
    const previousRun: WorkspaceState = {
      workspaceName: "my-platform",
      projectName: "lo1-my-platform",
      fileArgs: [],
      workspaceDir: ".",
      services: {},
    };
    const states = (deps: OrchestratorDeps) =>
      (deps.writeState as ReturnType<typeof mock>).mock.calls.map(
        ([state]: WorkspaceState[]) => [state.ready, state.services] as const,
      );

    /** A process that `stop` ends, as `startService` reports it. */
    function fakeProcess(serviceName: string, pid: number): ServiceHandle {
      const handle: ServiceHandle = {
        serviceName,
        type: "process",
        pid,
        running: true,
        stop: async () => void (handle.running = false),
      };
      return handle;
    }

    it("should save each process as soon as it's running, so it's not lost if lo1 is killed", async () => {
      const deps = makeDeps({
        buildDag: mock(() => ({ layers: [["api", "web"]], order: ["api", "web"], serviceCount: 2 })),
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, serviceName === "api" ? 101 : 102);
          await onStarted?.(handle);
          return handle;
        }),
      });

      await startWorkspace({}, deps);

      const api = { runner: "process" as const, pid: 101 };
      const web = { runner: "process" as const, pid: 102 };
      expect(states(deps)).toEqual([
        [false, {}],
        [false, { api, web }],
        [false, { api, web }],
        [true, { api, web }],
      ]);
    });

    it("should leave a process that failed out of the saved state", async () => {
      const deps = makeDeps({
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, serviceName === "api" ? 101 : 102);
          await onStarted?.(handle);
          if (serviceName === "api") return handle;
          await handle.stop();
          throw new Error("no port");
        }),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("no port");

      expect(states(deps)).toEqual([
        [false, {}],
        [false, { api: { runner: "process" as const, pid: 101 } }],
        [false, { api: { runner: "process" as const, pid: 101 }, web: { runner: "process" as const, pid: 102 } }],
        [false, { api: { runner: "process" as const, pid: 101 } }],
      ]);
    });

    it("should drop an init task from the saved state once it has finished", async () => {
      const config = makeConfig();
      config.services.api.initTask = true;
      const deps = makeDeps({
        loadConfig: mock(() => Promise.resolve(config)),
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, 101);
          if (serviceName === "web") return { ...handle, type: "compose" as const };
          await onStarted?.(handle);
          await handle.stop();
          return handle;
        }),
      });

      await startWorkspace({}, deps);

      expect(states(deps).slice(0, 3)).toEqual([
        [false, {}],
        [false, { api: { runner: "process" as const, pid: 101 } }],
        [false, {}],
      ]);
    });

    it("should still save what's running after an earlier write failed", async () => {
      let writes = 0;
      const file = fakeStateFile();
      const deps = makeDeps({
        ...file,
        writeState: mock(async (state: WorkspaceState) => {
          writes += 1;
          if (writes === 2) throw new Error("disk full");
          await file.writeState(state);
        }),
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, 101);
          await onStarted?.(handle).catch(async (err: unknown) => {
            await handle.stop();
            throw err;
          });
          return handle;
        }),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("disk full");

      expect(states(deps).at(-1)).toEqual([false, {}]);
      expect(writes).toBe(3);
    });

    it("should not keep a finished init task that it failed to remove at first", async () => {
      const config = makeConfig();
      config.services.api.initTask = true;
      const file = fakeStateFile();
      let writes = 0;
      const deps = makeDeps({
        ...file,
        loadConfig: mock(async () => config),
        writeState: mock(async (state: WorkspaceState) => {
          writes += 1;
          if (writes === 3) throw new Error("disk full");
          await file.writeState(state);
        }),
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, 101);
          await onStarted?.(handle);
          await handle.stop();
          return handle;
        }),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("disk full");

      expect(writes).toBe(4);
      expect((await file.readState())?.services).toEqual({});
    });

    it("should keep the process of a restart that a hook ran", async () => {
      const file = fakeStateFile();
      const restarted = { runner: "process" as const, pid: 201 };
      const deps = makeDeps({
        ...file,
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = fakeProcess(serviceName, serviceName === "api" ? 101 : 102);
          if (serviceName === "web") {
            const state = (await file.readState())!;
            await file.writeState({ ...state, services: { ...state.services, api: restarted } });
          }
          await onStarted?.(handle);
          return handle;
        }),
      });

      await startWorkspace({}, deps);

      const web = { runner: "process" as const, pid: 102 };
      expect((await file.readState())?.services).toEqual({ api: restarted, web });
    });

    it.each([
      ["a newer run's state", { ...previousRun, runId: "newer-run" }],
      ["no state, as lo1 down leaves it", null],
    ])("should leave %s alone when it went ahead without this", async (_case, state) => {
      const file = fakeStateFile();
      const deps = makeDeps({
        ...file,
        startService: mock(async ({ serviceName, onStarted }) => {
          if (state) await file.writeState(state);
          else await file.removeState();
          const handle = fakeProcess(serviceName, 101);
          await onStarted?.(handle);
          return handle;
        }),
      });

      await startWorkspace({}, deps);

      expect(await file.readState()).toEqual(state);
    });

    it("should stop following the logs of what it leaves for its caller to stop", async () => {
      const releaseLogs = mock(() => {});
      const deps = makeDeps({
        startService: mock(async ({ serviceName }) => {
          if (serviceName === "web") throw new Error("no port");
          return { ...fakeProcess(serviceName, 101), releaseLogs };
        }),
      });

      await expect(startWorkspace({}, deps)).rejects.toThrow("no port");

      expect(releaseLogs).toHaveBeenCalledTimes(1);
    });

    it("should not save containers, which Compose keeps track of", async () => {
      const deps = makeDeps({
        startService: mock(async ({ serviceName, onStarted }) => {
          const handle = { ...fakeProcess(serviceName, 0), type: "compose" as const, pid: undefined };
          await onStarted?.(handle);
          return handle;
        }),
      });

      await startWorkspace({}, deps);

      expect(states(deps).map(([ready]) => ready)).toEqual([false, true]);
    });
  });

  it("should not report an interrupt as a failure while another service is still stopping", async () => {
    const controller = new AbortController();
    const events: OrchestratorEvent[] = [];
    const deps = makeDeps({
      buildDag: mock(() => ({ layers: [["api", "web"]], order: ["api", "web"], serviceCount: 2 })),
      startService: mock(async ({ serviceName }) => {
        controller.abort();
        if (serviceName === "web") await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("Startup aborted");
      }),
    });

    await expect(
      startWorkspace({ signal: controller.signal, onEvent: (event) => events.push(event) }, deps),
    ).rejects.toThrow("Startup aborted");

    expect(deps.startService).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.kind === "error")).toEqual([]);
  });

  it("should not start infrastructure when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const deps = makeDeps();

    await expect(
      startWorkspace({ signal: controller.signal }, deps),
    ).rejects.toThrow(OrchestratorError);

    expect(deps.composeUp).not.toHaveBeenCalled();
  });

  it("should hand over the services that were ready when aborted between layers", async () => {
    const controller = new AbortController();
    const stopMock = mock(() => Promise.resolve());
    const deps = makeDeps({
      startService: mock((opts) => {
        if (opts.serviceName === "api") controller.abort();
        return Promise.resolve({
          serviceName: opts.serviceName,
          type: "process" as const,
          running: true,
          stop: stopMock,
        });
      }),
    });

    const ready: string[] = [];
    const onServiceReady = ({ serviceName }: ServiceHandle) => void ready.push(serviceName);
    await expect(
      startWorkspace({ signal: controller.signal, onServiceReady }, deps),
    ).rejects.toThrow(OrchestratorError);

    expect(deps.startService).toHaveBeenCalledTimes(1);
    // Its caller stops them, with their preStop hooks.
    expect(ready).toEqual(["api"]);
    expect(stopMock).not.toHaveBeenCalled();
  });

  it("should hand over the services that were ready when another in their layer fails", async () => {
    const config = makeConfig({
      services: {
        svcA: {
          type: "service",
          path: "./a",
          port: 3000,
          mode: "dev",
          command: "start",
          dependsOn: [],
          initTask: false,
        },
        svcB: {
          type: "service",
          path: "./b",
          port: 3001,
          mode: "dev",
          command: "start",
          dependsOn: [],
          initTask: false,
        },
      },
    });
    const stopMock = mock(() => Promise.resolve());
    const deps = makeDeps({
      loadConfig: mock(() => Promise.resolve(config)),
      buildDag: mock(() => ({
        layers: [["svcA", "svcB"]],
        order: ["svcA", "svcB"],
        serviceCount: 2,
      })),
      startService: mock((opts) => {
        if (opts.serviceName === "svcB") {
          return Promise.reject(new Error("svcB failed"));
        }
        return Promise.resolve({
          serviceName: opts.serviceName,
          type: "process" as const,
          running: true,
          stop: stopMock,
        });
      }),
    });

    const ready: string[] = [];
    const onServiceReady = ({ serviceName }: ServiceHandle) => void ready.push(serviceName);
    await expect(startWorkspace({ onServiceReady }, deps)).rejects.toThrow("svcB failed");
    expect(ready).toEqual(["svcA"]);
    expect(stopMock).not.toHaveBeenCalled();
  });
});

describe("createLogger", () => {
  it("should put a message's arguments in the event", () => {
    const events: OrchestratorEvent[] = [];
    const logger = createLogger((event) => events.push(event));

    logger.info("loaded %d files from", 2, "seed");
    logger.warn("100% full");
    logger.error("failed:", new Error("offline").message);

    expect(events).toEqual([
      { kind: "phase", phase: "loaded 2 files from seed" },
      { kind: "error", message: "100% full" },
      { kind: "error", message: "failed: offline" },
    ]);
  });
});
