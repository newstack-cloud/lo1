import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { unlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopEverything } from "../../src/cli/commands/down";
import { teardown } from "../../src/cli/teardown";
import { lockPath } from "../../src/orchestrator/lock";
import type { ServiceHandle } from "../../src/orchestrator/service";
import { readState, removeState, writeState } from "../../src/orchestrator/state";
import type { OrchestratorEvent, WorkspaceState } from "../../src/orchestrator/types";
import { installFakeDocker } from "./fake-docker";

describe.skipIf(process.platform === "win32")("teardown of a run that has ended", () => {
  const path = process.env.PATH;
  let dir: string;
  let stopped: string[];
  let events: OrchestratorEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-ended-"));
    stopped = [];
    events = [];
    process.env.PATH = await installFakeDocker(dir);
    await mkdir(join(dir, ".lo1"));
    // lo1 leaves this in place when it stops a workspace.
    await writeFile(join(dir, ".lo1", "compose.generated.yaml"), "services: {}");
  });
  afterEach(async () => {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  });

  const state = (runId: string): WorkspaceState => ({
    runId,
    workspaceName: "shop",
    projectName: "lo1-shop",
    fileArgs: [],
    workspaceDir: dir,
    services: { db: { runner: "compose" } },
  });
  const handle = (serviceName: string, type: ServiceHandle["type"]): ServiceHandle => ({
    serviceName,
    type,
    running: true,
    stop: async () => void stopped.push(serviceName),
  });
  const tearDown = (options: Partial<Parameters<typeof teardown>[0]> = {}) =>
    teardown({
      workspaceDir: dir,
      runId: "this-run",
      loaded: true,
      saved: state("this-run"),
      handles: [handle("api", "process"), handle("db", "compose")],
      lost: new AbortController(),
      skipTeardown: false,
      clean: false,
      onEvent: (event) => events.push(event),
      ...options,
    });
  const abortedController = () => {
    const controller = new AbortController();
    controller.abort();
    return controller;
  };
  const dockerLog = () => readFile(join(dir, "docker.log"), "utf-8").catch(() => "");

  it.each([false, true])(
    "should leave a newer run alone, stopping only its own processes (lost its lock: %p)",
    async (lostLock) => {
      await writeState(state("newer-run"), dir);

      await tearDown({ lost: lostLock ? abortedController() : new AbortController() });

      expect(await readState(dir)).toEqual(state("newer-run"));
      expect(stopped).toEqual(["api"]);
      expect(await dockerLog()).toBe("");
      expect(events).toEqual([{ kind: "phase", phase: "Another lo1 up has replaced this run" }]);
    },
  );

  it("should not stop everything again after lo1 down has", async () => {
    await tearDown();

    expect(await dockerLog()).toBe("");
    expect(events).toEqual([
      { kind: "phase", phase: "Another lo1 command has stopped this workspace" },
    ]);
  });

  it("should remove what it started after lo1 down went ahead without it", async () => {
    await writeFile(lockPath(dir), `${process.pid}\ndown another-token\n`);
    const finished = tearDown({ lost: abortedController(), clean: true });
    await new Promise((r) => setTimeout(r, 300));
    // `lo1 down` still has the lock.
    expect(await dockerLog()).toBe("");
    await rm(lockPath(dir));
    await finished;

    expect(stopped).toEqual(["api"]);
    expect(await dockerLog()).toMatch(/-p lo1-shop down .*-v/);
    expect(await dockerLog()).toContain("network rm lo1-shop_");
  });

  it.each([
    ["before it has noticed", 0],
    ["while it stops its processes", 1],
  ])("should wait for the lock when lo1 down took it %s", async (_case, stops) => {
    let isHeld = stops > 0;
    const lock = { isHeld: async () => isHeld, release: async () => {} };
    await writeFile(lockPath(dir), `${process.pid}\ndown another-token\n`);
    const api = handle("api", "process");
    const stop = async () => {
      isHeld = false;
      await api.stop();
    };
    // Already told that it lost an earlier lock, if it notices only later that this one has gone.
    const lost = stops > 0 ? abortedController() : new AbortController();

    const finished = tearDown({ lock, lost, handles: [{ ...api, stop }] });
    await new Promise((r) => setTimeout(r, 300));
    const whileLocked = await dockerLog();
    await rm(lockPath(dir));
    await finished;

    expect(whileLocked).toBe("");
    expect(await dockerLog()).toContain("-p lo1-shop down");
  });

  it("should say what may be left when something else has deleted .lo1", async () => {
    await rm(join(dir, ".lo1"), { recursive: true });

    await tearDown();

    expect(stopped).toEqual(["api", "db"]);
    expect(events).toContainEqual({
      kind: "error",
      message: "The state file is missing, so shared infrastructure may be left running",
    });
  });

  it("should not wait for the lock when it has already been replaced", async () => {
    await writeState(state("newer-run"), dir);
    await writeFile(lockPath(dir), `${process.pid}\nup another-token\n`);

    await tearDown();

    expect(events).toEqual([{ kind: "phase", phase: "Another lo1 up has replaced this run" }]);
  });

  it("should say nothing when it was interrupted before it had started anything", async () => {
    await tearDown({ saved: undefined, handles: [] });

    expect(events).toEqual([]);
  });

  it("should find out that it was replaced while it waited for the lock", async () => {
    await writeState(state("this-run"), dir);
    await writeFile(lockPath(dir), `${process.pid}\nup another-token\n`);
    setTimeout(async () => {
      // The newer run keeps the lock for as long as it's starting.
      await writeState(state("newer-run"), dir);
    }, 150);

    await tearDown();

    expect(await readState(dir)).toEqual(state("newer-run"));
    expect(await dockerLog()).toBe("");
    expect(events.at(-1)).toEqual({ kind: "phase", phase: "Another lo1 up has replaced this run" });
  });

  it("should remove volumes when an earlier lo1 down finishes just before this has the lock", async () => {
    await writeState(state("this-run"), dir);
    const earlierDown = 4242;
    await writeFile(lockPath(dir), `${earlierDown}\ndown another-token\n`);
    // Finding that its process has ended is the last step before this takes the lock.
    const kill = spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === earlierDown) unlinkSync(join(dir, ".lo1", "state.json"));
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    try {
      await stopEverything({ workspaceDir: dir, clean: true, onEvent: (e) => events.push(e) });
    } finally {
      kill.mockRestore();
    }

    expect(await dockerLog()).toMatch(/-p lo1-shop down .*-v/);
    expect(events.at(-1)).toEqual({ kind: "phase", phase: "Stopped" });
  });

  it("should remove the volumes of what lo1 down --clean waited for, though it's stopped", async () => {
    await writeFile(lockPath(dir), `${process.pid}\ndown another-token\n`);
    const finished = stopEverything({ workspaceDir: dir, clean: true, onEvent: () => {} });
    await new Promise((r) => setTimeout(r, 50));
    await writeState(state("this-run"), dir);
    await new Promise((r) => setTimeout(r, 300));
    await removeState(dir);
    await rm(lockPath(dir));
    await finished;

    expect(await dockerLog()).toMatch(/-p lo1-shop down .*-v/);
  });
});
