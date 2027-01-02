import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCanRestart, createServiceRecord, restartServices } from "../../src/cli/commands/restart";
import { initLogDir } from "../../src/logs/writer";
import { readState, removeState, writeState } from "../../src/orchestrator/state";
import { defaultRestartDeps } from "../../src/orchestrator/restart";
import type { ServiceHandle, StartServiceOptions } from "../../src/orchestrator/service";
import { stopHostProcesses } from "../../src/orchestrator/stop";
import type { ServiceState, WorkspaceState } from "../../src/orchestrator/types";
import { isTreeAlive } from "../../src/runner/process-tree";

describe("assertCanRestart", () => {
  const { signal } = new AbortController();
  let dir: string;
  let state: WorkspaceState;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-restart-"));
    state = {
      workspaceName: "shop",
      projectName: "lo1-restart-test",
      fileArgs: [],
      workspaceDir: dir,
      services: { api: { runner: "process", pid: 100 } },
    };
    await writeState(state, dir);
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("should accept a run that hasn't changed", async () => {
    await expect(assertCanRestart(["api"], state, dir, signal)).resolves.toBeUndefined();
  });

  it("should refuse when lo1 up has replaced the run", async () => {
    await writeState({ ...state, services: { api: { runner: "process", pid: 200 } } }, dir);

    await expect(assertCanRestart(["api"], state, dir, signal)).rejects.toThrow(
      "Another lo1 command changed this workspace",
    );
  });

  it("should refuse when a newer run's record looks the same", async () => {
    await writeState({ ...state, runId: "newer-run" }, dir);

    await expect(assertCanRestart(["api"], state, dir, signal)).rejects.toThrow(
      "Another lo1 command changed this workspace",
    );
  });

  it("should accept another service having started, as when a hook of lo1 up runs it", async () => {
    const web = { runner: "process" as const, pid: 300 };
    await writeState({ ...state, services: { ...state.services, web } }, dir);

    await expect(assertCanRestart(["api"], state, dir, signal)).resolves.toBeUndefined();
  });

  it("should refuse when lo1 down has stopped the run", async () => {
    await removeState(dir);

    await expect(assertCanRestart(["api"], state, dir, signal)).rejects.toThrow("No running workspace");
  });

  it("should refuse once interrupted", async () => {
    await expect(assertCanRestart(["api"], state, dir, AbortSignal.abort())).rejects.toThrow(
      "Restart interrupted",
    );
  });
});

describe("createServiceRecord", () => {
  const previous = { runner: "process" as const, pid: 100 };
  const handle: ServiceHandle = {
    serviceName: "api",
    type: "process",
    pid: 300,
    running: true,
    stop: async () => {},
  };
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-restart-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const stateWith = (services: WorkspaceState["services"], runId = "this-run"): WorkspaceState => ({
    runId,
    workspaceName: "shop",
    projectName: "lo1-shop",
    fileArgs: [],
    workspaceDir: dir,
    services,
  });
  const writeServices = (services: WorkspaceState["services"], runId?: string) =>
    writeState(stateWith(services, runId), dir);

  it("should save the new process and leave the other services as they are now", async () => {
    await writeServices({ api: previous, web: { runner: "process", pid: 200 } });

    expect(await createServiceRecord(dir, "api", stateWith({ api: previous })).save(handle)).toBe(true);

    expect((await readState(dir))?.services).toEqual({
      api: { runner: "process", pid: 300 },
      web: { runner: "process", pid: 200 },
    });
  });

  it("should keep every process when several restarts save theirs at once", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `service-${i}`);
    const services = Object.fromEntries(names.map((name) => [name, previous]));
    await writeServices(services);

    const saved = await Promise.all(
      names.map((name) =>
        createServiceRecord(dir, name, stateWith(services)).save({ ...handle, serviceName: name }),
      ),
    );

    expect(saved).toEqual(names.map(() => true));
    const pids = Object.values((await readState(dir))?.services ?? {}).map(({ pid }) => pid);
    expect(pids).toEqual(names.map(() => 300));
  });

  it("should save nothing once lo1 down has removed the state", async () => {
    expect(await createServiceRecord(dir, "api", stateWith({ api: previous })).save(handle)).toBe(false);

    expect(await readState(dir)).toBeNull();
  });

  it("should save nothing over what another lo1 up has started", async () => {
    const services = { api: { runner: "process" as const, pid: 999 } };
    await writeServices(services);

    expect(await createServiceRecord(dir, "api", stateWith({ api: previous })).save(handle)).toBe(false);

    expect((await readState(dir))?.services).toEqual(services);
  });

  it("should save nothing in a newer run whose record looks the same, as containers' do", async () => {
    const services = { api: { runner: "compose" as const } };
    await writeServices(services, "newer-run");

    expect(await createServiceRecord(dir, "api", stateWith(services)).save(handle)).toBe(false);

    expect((await readState(dir))?.services).toEqual(services);
  });

  it("should take out an init task that finished while it was being saved", async () => {
    await writeServices({});
    let checks = 0;
    const finishing: ServiceHandle = {
      ...handle,
      get running() {
        return checks++ === 0;
      },
    };
    const record = createServiceRecord(dir, "api", stateWith({}));

    await record.save(finishing);
    expect(await record.save(finishing)).toBe(true);

    expect((await readState(dir))?.services).toEqual({});
  });

  it.each([
    ["take out a process that has ended", 99_999_999, false],
    ["keep a process that's still running", process.pid, true],
  ])("should %s", async (_case, pid, isKept) => {
    const running: ServiceState = { runner: "process", pid };
    await writeServices({ api: running, web: previous });

    await createServiceRecord(dir, "api", stateWith({ api: running })).forgetEnded();

    const expected: WorkspaceState["services"] = isKept ? { api: running, web: previous } : { web: previous };
    expect((await readState(dir))?.services).toEqual(expected);
  });
});

describe("restartServices", () => {
  it("should use the addresses that plugins planned when the workspace started", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-restart-")));
    try {
      const command = `node -e "fs.writeFileSync('url', process.env.LO1_SERVICE_DB_URL)"`;
      const services = {
        db: { type: "box", path: "." },
        migrate: { type: "service", path: ".", command, initTask: true },
      };
      const plugins = { box: "./box.mjs" };
      await writeFile(
        join(dir, "lo1.yaml"),
        JSON.stringify({ version: "1", name: "shop", plugins, services }),
      );
      const state: WorkspaceState = {
        workspaceName: "shop",
        projectName: "lo1-shop",
        fileArgs: [],
        workspaceDir: dir,
        services: {},
        plannedServices: {
          db: { kind: "containers", containers: ["db"], ports: { main: { container: "db", port: 5432, hostPort: 15432 } } },
        },
      };
      await writeState(state, dir);
      await initLogDir(dir);

      await restartServices(["migrate"], dir, new AbortController().signal);

      expect(await readFile(join(dir, "url"), "utf-8")).toBe("http://localhost:15432");
      const latest = await readState(dir);
      expect(latest?.plannedServices).toEqual(state.plannedServices);
      // It has finished, so its pid could be something else's by now.
      expect(latest?.services).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("with services that a plugin plans", () => {
    const PLUGIN = `
      export default () => ({
        api: 1,
        plan: ({ config }) => ({
          run: { kind: "process", command: config.command, env: { KEY: "k" } },
        }),
        prepare: async ({ config }) => {
          if (config.fails) throw new Error("bad seed");
        },
      });`;
    const sleeper = (settings = {}) => ({
      type: "box",
      path: ".",
      plugin: { command: "sleep 30", ...settings },
    });

    let dir: string;
    beforeEach(async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-restart-")));
      await writeFile(join(dir, "box.mjs"), PLUGIN);
      await initLogDir(dir);
    });
    afterEach(async () => {
      await stopHostProcesses(dir);
      await rm(dir, { recursive: true, force: true });
    });

    async function writeWorkspace(
      services: Record<string, object>,
      state: Pick<WorkspaceState, "services" | "plannedServices" | "leftOut">,
    ) {
      const plugins = { box: "./box.mjs" };
      const lo1Yaml = { version: "1", name: "shop", proxy: { enabled: false }, plugins, services };
      await writeFile(join(dir, "lo1.yaml"), JSON.stringify(lo1Yaml));
      await writeState(
        { workspaceName: "shop", projectName: "lo1-shop", fileArgs: [], workspaceDir: dir, ...state },
        dir,
      );
    }
    const restart = (...names: string[]) =>
      restartServices(names, dir, new AbortController().signal);
    const recordedPid = async (name: string) => (await readState(dir))?.services[name]?.pid;
    const isRecordedAlive = async (name: string) => {
      const pid = await recordedPid(name);
      return pid !== undefined && isTreeAlive(pid);
    };

    it("should run what the plugin plans now, and record the new process", async () => {
      const command = `node -e "fs.writeFileSync('out', process.env.KEY); setTimeout(() => {}, 30000)"`;
      await writeWorkspace(
        { search: sleeper({ command }) },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );

      await restart("search");

      expect(await isRecordedAlive("search")).toBe(true);
      const readOutput = () => readFile(join(dir, "out"), "utf-8").catch(() => "");
      for (let i = 0; i < 200 && !(await readOutput()); i++) await Bun.sleep(10);
      expect(await readOutput()).toBe("k");
    });

    it("should leave the new process running and recorded when prepare fails", async () => {
      await writeWorkspace(
        { search: sleeper({ fails: true }) },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );

      await expect(restart("search")).rejects.toThrow(
        /bad seed\nlo1 has left the new instance of "search" as it is/,
      );

      expect(await isRecordedAlive("search")).toBe(true);
    });

    it("should not say that the new process was left as it is when it has ended", async () => {
      const probe = { readinessProbe: "http://127.0.0.1:1/health" };
      await writeWorkspace(
        { search: { ...sleeper({ command: "echo bad edit; exit 7" }), ...probe } },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );

      const error = await restart("search").catch((err: Error) => err.message);

      expect(error).toBe(
        'Service "search" exited with code 7 before it was ready. ' +
          "Run lo1 logs search to see its output",
      );
    });

    it("should forget the old process when the new one can't start", async () => {
      await writeWorkspace(
        { search: sleeper() },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );
      await restart("search");
      const oldPid = await recordedPid("search");
      await rm(join(dir, ".lo1", "logs"), { recursive: true });

      await expect(restart("search")).rejects.toThrow("ENOENT");

      expect(isTreeAlive(oldPid!)).toBe(false);
      expect((await readState(dir))?.services).toEqual({});
    });

    it("should not restart the next service after Ctrl+C", async () => {
      const controller = new AbortController();
      const process = { kind: "process" as const };
      await writeWorkspace(
        { search: sleeper(), queue: sleeper() },
        { services: {}, plannedServices: { search: process, queue: process } },
      );
      const started: string[] = [];
      const startService = async ({ serviceName }: StartServiceOptions): Promise<ServiceHandle> => {
        started.push(serviceName);
        controller.abort();
        return { serviceName, type: "process", running: true, stop: async () => {} };
      };

      await expect(
        restartServices(["search", "queue"], dir, controller.signal, {
          ...defaultRestartDeps,
          startService,
        }),
      ).rejects.toThrow('interrupted before "queue"');

      expect(started).toEqual(["search"]);
    });

    it("should stop the new process when lo1 down has run during the restart", async () => {
      await writeWorkspace(
        { search: { ...sleeper(), hooks: { postStart: "echo > warmed" } } },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );
      let pid: number | undefined;
      const startService: typeof defaultRestartDeps.startService = (options) =>
        defaultRestartDeps.startService({
          ...options,
          onStarted: async (handle) => {
            pid = handle.pid;
            await removeState(dir);
            await options.onStarted?.(handle);
          },
        });

      await expect(
        restartServices(["search"], dir, new AbortController().signal, {
          ...defaultRestartDeps,
          startService,
        }),
      ).rejects.toThrow("so its new instance has been stopped");

      expect(pid).toBeNumber();
      expect(isTreeAlive(pid!)).toBe(false);
      expect(await readdir(dir)).not.toContain("warmed");
      expect(await readState(dir)).toBeNull();
    });

    it("should stop the new process when lo1 down removes its record later in the restart", async () => {
      await writeWorkspace(
        { search: sleeper() },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );
      let started: ServiceHandle | undefined;
      const startService: typeof defaultRestartDeps.startService = async (options) => {
        started = await defaultRestartDeps.startService(options);
        await removeState(dir);
        return started;
      };

      await expect(
        restartServices(["search"], dir, new AbortController().signal, {
          ...defaultRestartDeps,
          startService,
        }),
      ).rejects.toThrow("so its new instance has been stopped");

      expect(isTreeAlive(started!.pid!)).toBe(false);
    });

    describe("and services that refer to them", () => {
      const planned = { search: { kind: "process" as const, port: 7700 } };
      const writes = (file: string) =>
        `node -e "fs.writeFileSync('${file}', process.env.KEY)"`;
      const task = (file: string) => ({
        type: "service",
        path: ".",
        command: writes(file),
        initTask: true,
        env: { KEY: "${{ search.key }}" },
      });
      const outputsPlugin = `
        export default () => ({
          api: 1,
          plan: ({ config }) => ({
            run: { kind: "process", command: "sleep 30" },
            outputs: () => {
              if (!config.key) throw new Error("no key");
              return { key: config.key };
            },
          }),
        });`;
      const search = (key?: string) => ({ type: "box", path: ".", port: 7700, plugin: { key } });

      beforeEach(() => writeFile(join(dir, "box.mjs"), outputsPlugin));

      it("should ask the plugin again for its outputs", async () => {
        await writeWorkspace(
          { search: search("k"), index: task("out") },
          { services: {}, plannedServices: planned },
        );

        await restart("index");

        expect(await readFile(join(dir, "out"), "utf-8")).toBe("k");
      });

      it.each([
        ["index", "search"],
        ["search", "index"],
      ])("should work when %s restarts and then %s", async (...names) => {
        await writeWorkspace(
          { search: search("k"), index: task("out") },
          { services: {}, plannedServices: planned },
        );

        await restart(...names);

        expect(await readFile(join(dir, "out"), "utf-8")).toBe("k");
      });

      it("should find a reference that only the plugin's own code makes", async () => {
        await writeFile(
          join(dir, "box.mjs"),
          `export default () => ({
            api: 1,
            plan: ({ config }) => ({
              run: {
                kind: "process",
                command: config.of
                  ? \`node -e "fs.writeFileSync('out', process.env.KEY)"\`
                  : "sleep 30",
                env: config.of ? { KEY: "\${{ " + config.of + ".key }}" } : {},
              },
              outputs: () => ({ key: "k" }),
            }),
          });`,
        );
        const index = { type: "box", path: ".", initTask: true, plugin: { of: "search" } };
        await writeWorkspace(
          { search: search("k"), index },
          { services: {}, plannedServices: { ...planned, index: { kind: "process" } } },
        );

        await restart("index");

        expect(await readFile(join(dir, "out"), "utf-8")).toBe("k");
      });

      it("should say why a plugin that is needed couldn't be asked", async () => {
        await writeFile(join(dir, "box.mjs"), `throw new Error("no such file");`);
        await writeWorkspace(
          { search: search("k"), index: task("out") },
          { services: {}, plannedServices: planned },
        );

        await expect(restart("index")).rejects.toThrow(/"search".*no such file/s);
      });

      it("should refuse a reference to a plugin's service added since `lo1 up`", async () => {
        await writeWorkspace({ search: search("k"), index: task("out") }, { services: {} });

        await expect(restart("index")).rejects.toThrow('hasn\'t started "search"');

        expect(await readdir(dir)).not.toContain("out");
      });

      describe("when lo1 up --services left one out", () => {
        const cache = { type: "service", path: ".", port: 6379, command: "serve" };
        const index = {
          ...task("out"),
          command: `node -e "fs.writeFileSync('out', String(process.env.CACHE))"`,
          env: { CACHE: "${{ cache.port }}" },
        };

        // An object has a `constructor` of its own accord, so it needs care in the state file.
        it.each(["cache", "constructor"])("should also leave out what refers to %s", async (name) => {
          const env = { CACHE: `\${{ ${name}.port }}` };
          await writeWorkspace(
            { [name]: cache, index: { ...index, env } },
            { services: {}, leftOut: [name] },
          );

          await restart("index");

          expect(await readFile(join(dir, "out"), "utf-8")).toBe("undefined");
        });

        it("should refuse a reference to one that lo1.yaml no longer has", async () => {
          await writeWorkspace({ index }, { services: {}, leftOut: ["cache"] });

          await expect(restart("index")).rejects.toThrow('no service called "cache"');
        });

        it("should use one that has been started since", async () => {
          await writeWorkspace(
            { cache, index },
            { services: { cache: { runner: "process", pid: 99_999_999 } }, leftOut: ["cache"] },
          );

          await restart("index");

          expect(await readFile(join(dir, "out"), "utf-8")).toBe("6379");
        });

        it("should start that one itself when asked", async () => {
          await writeWorkspace(
            { cache, index: { ...index, env: { CACHE: "own" } } },
            { services: {}, leftOut: ["index"] },
          );

          await restart("index");

          expect(await readFile(join(dir, "out"), "utf-8")).toBe("own");
        });
      });

      it("should not mind two other services whose names clash", async () => {
        const other = { type: "service", path: ".", port: 4000, command: "serve" };
        const index = { ...task("out"), env: { KEY: "k" } };
        await writeWorkspace(
          { index, "my-db": other, my_db: { ...other, port: 4001 } },
          { services: {} },
        );

        await restart("index");

        expect(await readFile(join(dir, "out"), "utf-8")).toBe("k");
      });

      it("should not mind a plugin that fails for a service nothing needs", async () => {
        const index = { ...task("out"), env: { KEY: "k" } };
        await writeWorkspace(
          { search: search(), index },
          { services: {}, plannedServices: planned },
        );

        await restart("index");

        expect(await readFile(join(dir, "out"), "utf-8")).toBe("k");
      });

      it("should restart nothing when one of them can't be worked out", async () => {
        const bad = { ...task("bad"), env: { KEY: "${{ search.nope }}" } };
        await writeWorkspace(
          { search: search("k"), index: task("out"), bad },
          { services: {}, plannedServices: planned },
        );

        await expect(restart("index", "bad")).rejects.toThrow("search.nope");

        expect(await readdir(dir)).not.toContain("out");
      });
    });

    it("should restart nothing when one of the services can't be", async () => {
      await writeWorkspace(
        { search: sleeper(), queue: sleeper() },
        { services: {}, plannedServices: { search: { kind: "process" } } },
      );

      await expect(restart("search", "queue")).rejects.toThrow(/"queue" needs lo1 up to run again/);

      expect(await recordedPid("search")).toBeUndefined();
    });
  });
});
