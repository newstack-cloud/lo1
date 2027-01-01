import { describe, it, expect, jest, mock, beforeEach, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeUp,
  removeComposeNetwork,
  removeComposeVolumes,
  composeWait,
  composeLogs,
  startWithLogs,
  checkComposeYaml,
  composeDown,
  composeStop,
  composePs,
  ComposeExecError,
  type ExecFn,
  type ComposeExecOptions,
  type ComposeSpawnFn,
  type ComposeLogLine,
  type ComposeLogsOptions,
} from "../../src/runner/compose";

const defaultOptions: ComposeExecOptions = {
  projectName: "lo1-my-platform",
  fileArgs: [".lo1/compose.generated.yaml", "services/api/compose.yaml"],
  cwd: "/workspace",
};

const execMock = mock<ExecFn>((_cmd, _args, _opts?) =>
  Promise.resolve({ stdout: "", stderr: "" }),
);

function createMockChild(exitCode = 0) {
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: mock(() => { }),
  });
  // Emit close on next tick so callers can attach listeners
  queueMicrotask(() => child.emit("close", exitCode));
  return child;
}

beforeEach(() => {
  execMock.mockClear();
  execMock.mockImplementation(() => Promise.resolve({ stdout: "", stderr: "" }));
});

describe("composeUp", () => {
  it("should spawn docker compose with correct project and file args", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp(defaultOptions, spawnMock);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe("docker");
    expect(args).toContain("compose");
    expect(args).toContain("-p");
    expect(args).toContain("lo1-my-platform");
    expect(args).toContain("-f");
    expect(args).toContain(".lo1/compose.generated.yaml");
    expect(args).toContain("services/api/compose.yaml");
    expect(opts?.cwd).toBe("/workspace");
  });

  it("should pass --no-deps when asked to", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp({ ...defaultOptions, services: ["api"], noDeps: true }, spawnMock);

    const args = spawnMock.mock.calls[0][1];
    expect(args).toContain("--no-deps");
    expect(args.indexOf("--no-deps")).toBeLessThan(args.indexOf("api"));
  });

  it("should include up -d --build without --wait", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp(defaultOptions, spawnMock);

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain("up");
    expect(args).toContain("-d");
    expect(args).toContain("--build");
    expect(args).not.toContain("--wait");
  });

  it("should add --force-recreate only when asked", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp(defaultOptions, spawnMock);
    await composeUp({ ...defaultOptions, forceRecreate: true }, spawnMock);

    expect(spawnMock.mock.calls[0][1]).not.toContain("--force-recreate");
    expect(spawnMock.mock.calls[1][1]).toContain("--force-recreate");
  });

  it("should stream output via onOutput callback", async () => {
    const child = createMockChild();
    // Prevent auto-close so we can emit data first
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const lines: { stream: string; text: string }[] = [];

    const promise = composeUp(
      { ...defaultOptions, onOutput: (line) => lines.push(line) },
      spawnMock,
    );

    child.stdout.emit("data", Buffer.from("Building api\n"));
    child.stderr.emit("data", Buffer.from("Warning: slow\n"));
    child.emit("close", 0);

    await promise;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ stream: "stdout", text: "Building api\n" });
    expect(lines[1]).toEqual({ stream: "stderr", text: "Warning: slow\n" });
  });

  it("should throw ComposeExecError on non-zero exit", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild(1));

    await expect(composeUp(defaultOptions, spawnMock)).rejects.toThrow(ComposeExecError);
    await expect(composeUp(defaultOptions, spawnMock)).rejects.toThrow(/exit code 1/);
  });

  it("should kill child on abort signal", async () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const ac = new AbortController();

    const promise = composeUp({ ...defaultOptions, signal: ac.signal }, spawnMock);
    ac.abort();
    child.emit("close", null);

    await expect(promise).rejects.toThrow(/aborted/);
    expect(child.kill).toHaveBeenCalled();
  });

  it("should append service names when services option is provided", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp({ ...defaultOptions, services: ["postgres", "redis"] }, spawnMock);

    const args = spawnMock.mock.calls[0][1] as string[];
    const buildIdx = args.indexOf("--build");
    expect(args[buildIdx + 1]).toBe("postgres");
    expect(args[buildIdx + 2]).toBe("redis");
  });

  it("should not append service names when services is empty", async () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());
    await composeUp({ ...defaultOptions, services: [] }, spawnMock);

    const args = spawnMock.mock.calls[0][1] as string[];
    const lastArg = args[args.length - 1];
    expect(lastArg).toBe("--build");
  });
});

describe("composeStop", () => {
  it("should stop only the services it's given", async () => {
    await composeStop({ ...defaultOptions, services: ["seed", "seed-ui"] }, execMock);

    const [command, args, options] = execMock.mock.calls[0];
    expect(command).toBe("docker");
    expect(args.slice(-3)).toEqual(["stop", "seed", "seed-ui"]);
    expect(options?.cwd).toBe("/workspace");
  });

  it("should not stop the whole project when it's given no services", async () => {
    await composeStop({ ...defaultOptions, services: [] }, execMock);

    expect(execMock).not.toHaveBeenCalled();
  });
});

describe("composeDown", () => {
  it("should call docker compose down with correct args", async () => {
    await composeDown(defaultOptions, execMock);

    const args = execMock.mock.calls[0][1] as string[];
    expect(args).toContain("compose");
    expect(args).toContain("-p");
    expect(args).toContain("lo1-my-platform");
    expect(args).toContain("down");
  });

  it("should throw ComposeExecError on failure", async () => {
    execMock.mockImplementation(() => Promise.reject(new Error("compose failed")));

    await expect(composeDown(defaultOptions, execMock)).rejects.toThrow(ComposeExecError);
    await expect(composeDown(defaultOptions, execMock)).rejects.toThrow(/docker compose down failed/);
  });
});

describe("checkComposeYaml", () => {
  let workspaceDir: string;
  const previousFile = () => join(workspaceDir, ".lo1", "compose.generated.yaml");

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), "lo1-compose-"));
    await mkdir(join(workspaceDir, ".lo1"));
    await writeFile(previousFile(), "previous run");
  });

  /** Only the previous run's file is there, as it was. */
  const expectNothingChanged = async () => {
    expect(await readdir(join(workspaceDir, ".lo1"))).toEqual(["compose.generated.yaml"]);
    expect(await readFile(previousFile(), "utf-8")).toBe("previous run");
  };

  afterEach(() => rm(workspaceDir, { recursive: true, force: true }));

  const check = (exec: ExecFn) =>
    checkComposeYaml("services: {}", { projectName: "lo1-shop", workspaceDir }, exec);

  it("should have Compose read the file from the workspace, then remove it", async () => {
    let content = "";
    const exec = mock<ExecFn>(async (_cmd, args, options) => {
      content = await readFile(join(options?.cwd ?? "", args[args.indexOf("-f") + 1]), "utf-8");
      return { stdout: "", stderr: "" };
    });

    await check(exec);

    const [cmd, args, options] = exec.mock.calls[0];
    expect(cmd).toBe("docker");
    expect(args.slice(-2)).toEqual(["config", "-q"]);
    expect(args[args.indexOf("-p") + 1]).toBe("lo1-shop");
    expect(options?.cwd).toBe(workspaceDir);
    expect(content).toBe("services: {}");
    await expectNothingChanged();
  });

  it("should give Compose's reason when it can't read the file, and still remove it", async () => {
    const failure = Object.assign(new Error("Command failed: docker compose"), {
      stderr:
        'time="2026-12-26T10:00:00Z" level=warning msg="The \\"KEY\\" variable is not set."\n' +
        'time: missing unit in duration "5"\n',
    });

    const error: Error = await check(() => Promise.reject(failure)).then(
      () => expect.unreachable(),
      (err) => err,
    );

    expect(error).toBeInstanceOf(ComposeExecError);
    expect(error.message).toBe(
      'docker compose config failed: time: missing unit in duration "5"',
    );
    await expectNothingChanged();
  });

  it("should say so when docker isn't there", async () => {
    const missing = Object.assign(new Error("spawn docker ENOENT"), { stderr: "" });

    await expect(check(() => Promise.reject(missing))).rejects.toThrow("spawn docker ENOENT");
  });
});

describe("composeLogs", () => {
  it("should follow the services' logs from the start, so that nothing printed early is missed", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);

    composeLogs({ ...defaultOptions, services: ["db"] }, () => { }, spawnMock);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe("docker");
    expect(args).toContain("compose");
    expect(args).toContain("-p");
    expect(args).toContain("lo1-my-platform");
    // `-f` before `logs` names a Compose file.
    expect(args.slice(args.indexOf("logs"))).toEqual(["logs", "--no-color", "-f", "db"]);
    expect(opts?.cwd).toBe("/workspace");
  });

  it("should start from the latest lines, with their times, when asked to", () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());

    composeLogs({ ...defaultOptions, tail: 50, timestamps: true }, () => { }, spawnMock);

    const args = spawnMock.mock.calls[0][1].join(" ");
    expect(args).toEndWith("logs --no-color -f --tail 50 --timestamps");
  });

  it("should parse docker compose log lines with service names", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const lines: ComposeLogLine[] = [];

    composeLogs(defaultOptions, (line) => lines.push(line), spawnMock);

    child.stdout.emit("data", Buffer.from("postgres-1  | database system is ready\n"));
    child.stdout.emit("data", Buffer.from("localstack-1  | Ready.\n"));

    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ service: "postgres", stream: "stdout", text: "database system is ready" });
    expect(lines[1]).toEqual({ service: "localstack", stream: "stdout", text: "Ready." });
  });

  it("should handle stderr output", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const lines: ComposeLogLine[] = [];

    composeLogs(defaultOptions, (line) => lines.push(line), spawnMock);

    child.stderr.emit("data", Buffer.from("api_migrator-1  | Running migrations...\n"));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ service: "api_migrator", stream: "stderr", text: "Running migrations..." });
  });

  it("should handle partial lines across chunks", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const lines: ComposeLogLine[] = [];

    composeLogs(defaultOptions, (line) => lines.push(line), spawnMock);

    child.stdout.emit("data", Buffer.from("postgres-1  | partial "));
    expect(lines).toHaveLength(0);

    child.stdout.emit("data", Buffer.from("line content\n"));
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe("partial line content");
  });

  it("should return a handle that kills the child process", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);

    const handle = composeLogs(defaultOptions, () => { }, spawnMock);
    handle.kill();

    expect(child.kill).toHaveBeenCalled();
  });

  it("should leave out what was printed before a given time", () => {
    const spawnMock = mock<ComposeSpawnFn>(() => createMockChild());

    composeLogs({ ...defaultOptions, since: new Date(0) }, () => { }, spawnMock);

    expect(spawnMock.mock.calls[0][1].join(" ")).toEndWith("--since 1970-01-01T00:00:00.000Z");
  });

  it.each(["close", "error"])("should say that following has ended on the child's %s event", async (event) => {
    const child = createMockChild();
    // The mock closes by itself, which has to happen before anything listens.
    await Bun.sleep(0);

    const { ended } = composeLogs(defaultOptions, () => { }, () => child);
    child.emit(event, new Error("ENOENT"));

    expect(await ended).toBeUndefined();
  });

  it.each(["close", "error"])("should leave a child alone on Ctrl+C after its %s event", (event) => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const controller = new AbortController();

    composeLogs({ ...defaultOptions, signal: controller.signal }, () => { }, () => child);
    child.emit(event, new Error("ENOENT"));
    controller.abort();

    expect(child.kill).not.toHaveBeenCalled();
  });

  it("should kill the child at once when the signal is already aborted", () => {
    const child = createMockChild();

    composeLogs({ ...defaultOptions, signal: AbortSignal.abort() }, () => { }, () => child);

    expect(child.kill).toHaveBeenCalled();
  });

  it("should kill child on abort signal", () => {
    const child = createMockChild();
    child.removeAllListeners("close");
    const spawnMock = mock<ComposeSpawnFn>(() => child);
    const ac = new AbortController();

    composeLogs({ ...defaultOptions, signal: ac.signal }, () => { }, spawnMock);
    ac.abort();

    expect(child.kill).toHaveBeenCalled();
  });
});

describe("composeLogs' catchUp", () => {
  /** Starts following, and gives the follower and what a catch-up spawns. */
  function follow(options: Partial<ComposeLogsOptions> = {}) {
    const children: ReturnType<typeof createSilentChild>[] = [];
    const spawnMock = mock<ComposeSpawnFn>(() => {
      children.push(createSilentChild());
      return children.at(-1)!;
    });
    const lines: string[] = [];
    const logs = composeLogs(
      { ...defaultOptions, ...options },
      ({ service, text }) => lines.push(`${service}: ${text}`),
      spawnMock,
    );
    return { logs, lines, spawnMock, children };
  }

  function createSilentChild() {
    const child = createMockChild();
    child.removeAllListeners("close");
    return child;
  }

  it("should pass on the lines that following missed, once each and before it resolves", async () => {
    const { logs, lines, children } = follow();
    children[0].stdout.emit("data", "db-1  | one\napi-1  | hello\n");

    const caughtUp = logs.catchUp();
    children[1].stdout.emit("data", "db-1  | one\ndb-1  | two\ndb-1  | two\napi-1  | hello\n");
    children[1].emit("close", 0);
    await caughtUp;
    // Following gets there in the end too, and carries on.
    children[0].stdout.emit("data", "db-1  | two\ndb-1  | two\ndb-1  | three\n");

    expect(lines).toEqual(["db: one", "api: hello", "db: two", "db: two", "db: three"]);
  });

  it("should pass on a last line that has no newline", async () => {
    const { logs, lines, children } = follow();

    const caughtUp = logs.catchUp();
    children[1].stdout.emit("data", "db-1  | the reason");
    children[1].stdout.emit("end");
    children[1].emit("close", 0);
    await caughtUp;

    expect(lines).toEqual(["db: the reason"]);
  });

  it("should read what there is without following it", () => {
    const { logs, spawnMock } = follow({ services: ["db"] });

    void logs.catchUp();

    const [, args] = spawnMock.mock.calls[1];
    expect(args.slice(args.indexOf("logs"))).toEqual(["logs", "--no-color", "db"]);
  });

  it("should resolve if docker can't be run", async () => {
    const { logs, children } = follow();

    const caughtUp = logs.catchUp();
    children[1].emit("error", new Error("ENOENT"));

    expect(await caughtUp).toBeUndefined();
  });

  it("should stop at once when Ctrl+C is pressed while it's reading", async () => {
    const { logs, children } = follow();
    const controller = new AbortController();

    const caughtUp = logs.catchUp(controller.signal);
    children[1].kill.mockImplementation(() => void children[1].emit("close", null));
    controller.abort();
    await caughtUp;

    expect(children[1].kill).toHaveBeenCalled();
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it("should give up on a docker that doesn't answer", async () => {
    jest.useFakeTimers();
    try {
      const { logs, children } = follow();

      const caughtUp = logs.catchUp();
      children[1].kill.mockImplementation(() => void children[1].emit("close", null));
      jest.advanceTimersByTime(5000);
      await caughtUp;

      expect(children[1].kill).toHaveBeenCalled();
      expect(children[0].kill).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("startWithLogs", () => {
  function fakeLogs(order: string[]) {
    const catchUp = mock(async (_signal?: AbortSignal) => {
      await Bun.sleep(5);
      order.push("logs");
    });
    const kill = mock(() => {});
    const follow = mock((_since?: Date) => ({ kill, catchUp, ended: Promise.resolve() }));
    return { follow, catchUp, kill };
  }

  it("should follow from the start once the containers have started", async () => {
    const order: string[] = [];
    const { follow, catchUp } = fakeLogs(order);

    await startWithLogs(async () => void order.push("started"), follow);

    expect(order).toEqual(["started"]);
    expect(follow.mock.calls).toEqual([[]]);
    expect(catchUp).not.toHaveBeenCalled();
  });

  it("should show only what was printed since the start before reporting that it failed", async () => {
    const order: string[] = [];
    const { follow, kill } = fakeLogs(order);
    const before = Date.now();

    const starting = startWithLogs(() => Promise.reject(new Error("dep exited")), follow);
    await starting.catch((err: Error) => order.push(err.message));

    expect(order).toEqual(["logs", "dep exited"]);
    expect(follow.mock.calls[0][0]!.getTime()).toBeWithin(before, before + 1000);
    expect(kill).toHaveBeenCalled();
  });

  it("should not read logs when Ctrl+C is what stopped it", async () => {
    const { follow } = fakeLogs([]);

    const starting = startWithLogs(() => Promise.reject(new Error("aborted")), follow, AbortSignal.abort());

    await expect(starting).rejects.toThrow("aborted");
    expect(follow).not.toHaveBeenCalled();
  });
});

describe("composePs", () => {
  it("should call docker compose ps -a --format json", async () => {
    await composePs(defaultOptions, execMock);

    const args = execMock.mock.calls[0][1] as string[];
    expect(args).toContain("ps");
    expect(args).toContain("-a");
    expect(args).toContain("--format");
    expect(args).toContain("json");
  });

  it("should parse NDJSON output", async () => {
    execMock.mockImplementation(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-proxy","Service":"proxy","State":"running","Health":"healthy","ExitCode":0}\n' +
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    const result = await composePs(defaultOptions, execMock);

    expect(result).toHaveLength(2);
    expect(result[0].Name).toBe("lo1-proxy");
    expect(result[0].State).toBe("running");
    expect(result[1].Service).toBe("db");
  });

  it("should return empty array for empty output", async () => {
    execMock.mockImplementation(() => Promise.resolve({ stdout: "", stderr: "" }));

    const result = await composePs(defaultOptions, execMock);

    expect(result).toEqual([]);
  });

  it("should pass cwd to exec", async () => {
    await composePs(defaultOptions, execMock);

    const opts = execMock.mock.calls[0][2];
    expect(opts?.cwd).toBe("/workspace");
  });

  it("should throw ComposeExecError on failure", async () => {
    execMock.mockImplementation(() => Promise.reject(new Error("compose failed")));

    await expect(composePs(defaultOptions, execMock)).rejects.toThrow(ComposeExecError);
  });
});

describe("composeWait", () => {
  it("should resolve when all services are running", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-proxy","Service":"proxy","State":"running","Health":"healthy","ExitCode":0}\n' +
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    await composeWait(
      { ...defaultOptions, services: ["proxy", "db"], pollInterval: 10 },
      waitExec,
    );

    expect(waitExec).toHaveBeenCalled();
  });

  it("should not count a container as ready when it's running but already has an exit code", async () => {
    const outputs = [
      '{"Name":"lo1-db","Service":"db","State":"running","Health":"","ExitCode":1}\n',
      '{"Name":"lo1-db","Service":"db","State":"exited","Health":"","ExitCode":1}\n',
    ];
    const waitExec = mock<ExecFn>(async () => ({ stdout: outputs.shift() ?? "", stderr: "" }));

    const waiting = composeWait({ ...defaultOptions, services: ["db"], pollInterval: 1 }, waitExec);

    await expect(waiting).rejects.toThrow('Service "db" exited with code 1');
  });

  it("should resolve when one-off container exits with code 0", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"healthy","ExitCode":0}\n' +
          '{"Name":"lo1-migrator","Service":"migrator","State":"exited","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    await composeWait(
      { ...defaultOptions, services: ["db", "migrator"], pollInterval: 10 },
      waitExec,
    );

    expect(waitExec).toHaveBeenCalled();
  });

  it("should throw when a service that has to keep running exits with code 0", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"exited","Health":"","ExitCode":0}\n' +
          '{"Name":"lo1-cache","Service":"db-cache","State":"exited","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    const waiting = composeWait(
      {
        ...defaultOptions,
        services: ["db", "db-cache"],
        waitForExit: ["db"],
        mustKeepRunning: ["db-cache"],
      },
      waitExec,
    );

    await expect(waiting).rejects.toThrow('Service "db-cache" exited, but it has to keep running');
  });

  it("should throw when a service exits with non-zero code", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-migrator","Service":"migrator","State":"exited","Health":"","ExitCode":1}\n',
        stderr: "",
      }),
    );

    await expect(
      composeWait(
        { ...defaultOptions, services: ["migrator"], pollInterval: 10 },
        waitExec,
      ),
    ).rejects.toThrow(/exited with code 1/);
  });

  it("should throw when a service is unhealthy", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"unhealthy","ExitCode":0}\n',
        stderr: "",
      }),
    );

    await expect(
      composeWait(
        { ...defaultOptions, services: ["db"], pollInterval: 10 },
        waitExec,
      ),
    ).rejects.toThrow(/unhealthy/);
  });

  it("should poll until services appear and become ready", async () => {
    let callCount = 0;
    const waitExec = mock<ExecFn>(() => {
      callCount++;
      if (callCount < 3) {
        return Promise.resolve({ stdout: "", stderr: "" });
      }
      return Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"healthy","ExitCode":0}\n',
        stderr: "",
      });
    });

    await composeWait(
      { ...defaultOptions, services: ["db"], pollInterval: 10 },
      waitExec,
    );

    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it("should timeout when services never become ready", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({ stdout: "", stderr: "" }),
    );

    await expect(
      composeWait(
        { ...defaultOptions, services: ["db"], pollInterval: 10, timeout: 50 },
        waitExec,
      ),
    ).rejects.toThrow("Timed out waiting for services: db (not found)");
  });

  it("should resolve immediately when services list is empty", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({ stdout: "", stderr: "" }),
    );

    await composeWait(
      { ...defaultOptions, services: [], pollInterval: 10 },
      waitExec,
    );

    expect(waitExec).not.toHaveBeenCalled();
  });

  it("should throw on abort signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({ stdout: "", stderr: "" }),
    );

    await expect(
      composeWait(
        { ...defaultOptions, services: ["db"], signal: ac.signal, pollInterval: 10 },
        waitExec,
      ),
    ).rejects.toThrow(/aborted/);
  });

  it("should keep polling when health is starting", async () => {
    let callCount = 0;
    const waitExec = mock<ExecFn>(() => {
      callCount++;
      const health = callCount < 3 ? "starting" : "healthy";
      return Promise.resolve({
        stdout: `{"Name":"lo1-db","Service":"db","State":"running","Health":"${health}","ExitCode":0}\n`,
        stderr: "",
      });
    });

    await composeWait(
      { ...defaultOptions, services: ["db"], pollInterval: 10 },
      waitExec,
    );

    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it("should keep polling waitForExit services until they exit", async () => {
    let callCount = 0;
    const waitExec = mock<ExecFn>(() => {
      callCount++;
      const migratorState = callCount < 3 ? "running" : "exited";
      return Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"healthy","ExitCode":0}\n' +
          `{"Name":"lo1-migrator","Service":"migrator","State":"${migratorState}","Health":"","ExitCode":0}\n`,
        stderr: "",
      });
    });

    await composeWait(
      {
        ...defaultOptions,
        services: ["db", "migrator"],
        waitForExit: ["migrator"],
        pollInterval: 10,
      },
      waitExec,
    );

    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it("should treat running waitForExit service as not ready", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"healthy","ExitCode":0}\n' +
          '{"Name":"lo1-migrator","Service":"migrator","State":"running","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    await expect(
      composeWait(
        {
          ...defaultOptions,
          services: ["db", "migrator"],
          waitForExit: ["migrator"],
          pollInterval: 10,
          timeout: 50,
        },
        waitExec,
      ),
    ).rejects.toThrow("Timed out waiting for services: migrator (waiting to exit)");
  });

  it("should throw when waitForExit service exits with non-zero code", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-migrator","Service":"migrator","State":"exited","Health":"","ExitCode":1}\n',
        stderr: "",
      }),
    );

    await expect(
      composeWait(
        {
          ...defaultOptions,
          services: ["migrator"],
          waitForExit: ["migrator"],
          pollInterval: 10,
        },
        waitExec,
      ),
    ).rejects.toThrow(/exited with code 1/);
  });

  it("should not require exit for services not in waitForExit", async () => {
    const waitExec = mock<ExecFn>(() =>
      Promise.resolve({
        stdout:
          '{"Name":"lo1-db","Service":"db","State":"running","Health":"","ExitCode":0}\n' +
          '{"Name":"lo1-migrator","Service":"migrator","State":"exited","Health":"","ExitCode":0}\n',
        stderr: "",
      }),
    );

    await composeWait(
      {
        ...defaultOptions,
        services: ["db", "migrator"],
        waitForExit: ["migrator"],
        pollInterval: 10,
      },
      waitExec,
    );

    expect(waitExec).toHaveBeenCalled();
  });
});

describe("removeComposeNetwork", () => {
  it("removes the network, and doesn't mind when it's already gone", async () => {
    const exec = mock<ExecFn>(() => Promise.reject(new Error("network not found")));

    await removeComposeNetwork("lo1-shop", "lo1-shop-network", exec);

    expect(exec.mock.calls[0][1]).toEqual(["network", "rm", "lo1-shop_lo1-shop-network"]);
  });
});

describe("removeComposeVolumes", () => {
  it("should remove only the volumes labelled with the project, and return their names", async () => {
    execMock.mockImplementationOnce(() =>
      Promise.resolve({ stdout: "lo1-shop_db.data\nlo1-shop_cache\n", stderr: "" }),
    );

    const removed = await removeComposeVolumes("lo1-shop", execMock);

    expect(removed).toEqual(["lo1-shop_db.data", "lo1-shop_cache"]);
    const label = "label=com.docker.compose.project=lo1-shop";
    expect(execMock.mock.calls.map(([, args]) => args)).toEqual([
      ["volume", "ls", "-q", "--filter", label],
      ["volume", "rm", "lo1-shop_db.data", "lo1-shop_cache"],
    ]);
  });

  it("should not ask Docker to remove anything when the project has no volumes", async () => {
    expect(await removeComposeVolumes("lo1-shop", execMock)).toEqual([]);

    expect(execMock).toHaveBeenCalledTimes(1);
  });

  it("should fail with Docker's reason, such as a volume still in use", async () => {
    execMock.mockImplementation((_cmd, args) =>
      args.includes("rm")
        ? Promise.reject(new Error("volume is in use"))
        : Promise.resolve({ stdout: "lo1-shop_db.data\n", stderr: "" }),
    );

    await expect(removeComposeVolumes("lo1-shop", execMock)).rejects.toThrow(
      "Removing the workspace's volumes failed: volume is in use",
    );
  });
});
