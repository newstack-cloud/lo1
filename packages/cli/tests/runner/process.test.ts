import { describe, it, expect, mock } from "bun:test";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { platform, tmpdir } from "node:os";
import { startProcess, type SpawnFn, type OutputLine } from "../../src/runner/process";

function makeSpawnFn(
  exitCode: number | null = 0,
  stdoutData?: string,
  delay = 10,
) {
  return mock<SpawnFn>((_cmd, _args, _opts) => {
    const emitter = new EventEmitter();
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });

    const child = Object.assign(emitter, {
      stdout,
      stderr,
      stdin: null,
      stdio: [null, stdout, stderr] as const,
      // Above any real pid, since lo1 checks what's running and signals it.
      pid: 99_999_999,
      connected: false,
      exitCode: null,
      signalCode: null,
      spawnargs: [] as string[],
      spawnfile: "",
      killed: false,
      kill: mock((_signal?: string) => {
        setTimeout(() => emitter.emit("close", exitCode), 2);
        return true;
      }),
      send: mock(() => true),
      disconnect: mock(() => {}),
      unref: mock(() => child),
      ref: mock(() => child),
      [Symbol.dispose]: mock(() => {}),
      serialization: "json" as const,
    }) as unknown as ReturnType<SpawnFn>;

    setTimeout(() => {
      if (stdoutData) stdout.push(Buffer.from(stdoutData));
      stdout.push(null);
      stderr.push(null);
      emitter.emit("close", exitCode);
    }, delay).unref();

    return child;
  });
}

describe("startProcess", () => {
  it("should spawn shell with command", () => {
    const spawnFn = makeSpawnFn(0, undefined, 50);

    startProcess(
      {
        serviceName: "web",
        command: "npm run dev",
        cwd: "/app",
        env: { PORT: "3000" },
      },
      spawnFn,
    );

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [cmd, args] = (spawnFn as ReturnType<typeof mock>).mock.calls[0];
    expect(cmd).toBe("sh");
    expect(args).toEqual(["-c", "npm run dev"]);
  });

  it("should return handle with running=true initially", () => {
    const spawnFn = makeSpawnFn(0, undefined, 100);

    const handle = startProcess(
      { serviceName: "web", command: "echo hi", cwd: "/app", env: {} },
      spawnFn,
    );

    expect(handle.serviceName).toBe("web");
    expect(handle.running).toBe(true);
  });

  it("should set running=false after exit", async () => {
    const spawnFn = makeSpawnFn(0, undefined, 5);

    const handle = startProcess(
      { serviceName: "web", command: "echo hi", cwd: "/app", env: {} },
      spawnFn,
    );

    await handle.exitPromise;
    expect(handle.running).toBe(false);
  });

  it("should pass on what a command writes to stderr as well as to stdout", async () => {
    const outputs: OutputLine[] = [];
    const handle = startProcess({
      serviceName: "web",
      command: "echo listening && echo deprecated >&2",
      cwd: tmpdir(),
      env: {},
      onOutput: (line) => outputs.push(line),
    });

    await handle.exitPromise;

    // The two streams can arrive in either order.
    const received = outputs.map(({ stream, text }) => `${stream}: ${text.trim()}`).toSorted();
    expect(received).toEqual(["stderr: deprecated", "stdout: listening"]);
  });

  it("should call onOutput with OutputLine including service name and timestamp", async () => {
    const spawnFn = makeSpawnFn(0, "hello world", 5);
    const outputs: OutputLine[] = [];

    const handle = startProcess(
      {
        serviceName: "api",
        command: "echo hello",
        cwd: "/app",
        env: {},
        onOutput: (line) => outputs.push(line),
      },
      spawnFn,
    );

    await handle.exitPromise;

    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs[0].service).toBe("api");
    expect(outputs[0].stream).toBe("stdout");
    expect(outputs[0].text).toBe("hello world");
    expect(outputs[0].timestamp).toBeInstanceOf(Date);
  });

  describe.skipIf(platform() === "win32")("stopping a real process", () => {
    /** Starts a command that prints the pid of something it started, and waits for that. */
    async function startPrintingPid(command: string) {
      const printed = Promise.withResolvers<number>();
      const handle = startProcess({
        serviceName: "api",
        command,
        cwd: tmpdir(),
        env: {},
        onOutput: ({ text }) => printed.resolve(Number.parseInt(text, 10)),
      });
      return { handle, childPid: await printed.promise };
    }

    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("should stop what a compound command started, not only its shell", async () => {
      const { handle, childPid } = await startPrintingPid(
        "true && sh -c 'echo $$; exec sleep 30'; echo end",
      );
      expect(childPid).not.toBe(handle.pid);
      expect(isAlive(childPid)).toBe(true);

      await handle.stop(2000);

      expect(isAlive(childPid)).toBe(false);
      expect(handle.running).toBe(false);
    });

    it("should say that a command failed while something it started holds the output open", async () => {
      const lines: string[] = [];
      const handle = startProcess({
        serviceName: "api",
        command: "sleep 30 & echo the reason; exit 3",
        cwd: tmpdir(),
        env: {},
        onOutput: (line) => lines.push(line.text),
      });

      expect(await handle.commandExited).toBe(3);

      expect(lines).toEqual(["the reason"]);
      expect(handle.running).toBe(true);
      await handle.stop(2000);
    });

    it("should wait a moment for output that arrives after a command has failed", async () => {
      const lines: string[] = [];
      const handle = startProcess({
        serviceName: "api",
        command: "(sleep 0.1; echo the reason) & exit 3",
        cwd: tmpdir(),
        env: {},
        onOutput: (line) => lines.push(line.text),
      });

      expect(await handle.commandExited).toBe(3);

      expect(lines).toEqual(["the reason"]);
    });

    it("should say that a command has ended when it couldn't run", async () => {
      const cwd = join(tmpdir(), "no-such-folder");
      const handle = startProcess({ serviceName: "api", command: "true", cwd, env: {} });

      expect(await handle.commandExited).toBeNull();
    });

    it("should stop what a command leaves running after it exits", async () => {
      const { handle, childPid } = await startPrintingPid("sleep 30 >/dev/null 2>&1 & echo $!");
      await handle.exitPromise;
      expect(handle.running).toBe(true);

      await handle.stop(2000);

      expect(isAlive(childPid)).toBe(false);
      expect(handle.running).toBe(false);
    });

    it("should not wait for something that left the group and holds the output open", async () => {
      const escape =
        "const { spawn } = require('node:child_process');" +
        "const child = spawn('sleep', ['30'], { detached: true, stdio: 'inherit' });" +
        "console.log(child.pid); setInterval(() => {}, 1000);";
      const { handle, childPid } = await startPrintingPid(`"${process.execPath}" -e "${escape}"`);
      try {
        await handle.stop(2000);

        expect(isAlive(childPid)).toBe(true);
        expect(handle.running).toBe(false);
      } finally {
        process.kill(childPid, "SIGKILL");
      }
    });
  });

  it("should not wait forever for a process that it can't stop", async () => {
    const spawnFn = makeSpawnFn(0, undefined, 60_000);
    const handle = startProcess(
      { serviceName: "web", command: "sudo serve", cwd: "/app", env: {} },
      spawnFn,
    );

    expect(await handle.stop(100)).toBeNull();
  });

  it("should resolve exitPromise with exit code", async () => {
    const spawnFn = makeSpawnFn(42, undefined, 5);

    const handle = startProcess(
      { serviceName: "web", command: "exit 42", cwd: "/app", env: {} },
      spawnFn,
    );

    const code = await handle.exitPromise;
    expect(code).toBe(42);
  });

  it("should merge env with process.env", () => {
    const spawnFn = makeSpawnFn(0, undefined, 50);

    startProcess(
      { serviceName: "web", command: "echo", cwd: "/app", env: { MY_VAR: "val" } },
      spawnFn,
    );

    const [, , opts] = (spawnFn as ReturnType<typeof mock>).mock.calls[0];
    expect(opts.env["MY_VAR"]).toBe("val");
    expect(opts.env["PATH"]).toBeDefined();
  });

  it("should leave out a variable in omit that lo1's own environment has", () => {
    const spawnFn = makeSpawnFn(0);
    const options = { serviceName: "web", command: "echo", cwd: "/app", env: {} };
    process.env.LO1_TEST_OMITTED = "from the shell";
    try {
      startProcess({ ...options, omit: ["LO1_TEST_OMITTED"] }, spawnFn);
    } finally {
      delete process.env.LO1_TEST_OMITTED;
    }

    const [, , { env }] = (spawnFn as ReturnType<typeof mock>).mock.calls[0];
    expect(env.PATH).toBeDefined();
    expect(env).not.toHaveProperty("LO1_TEST_OMITTED");
  });

  describe("with a log file (detached)", () => {
    it("should spawn in its own process group with output going to the file", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lo1-proc-"));
      const spawnFn = makeSpawnFn(0);

      startProcess(
        { serviceName: "api", command: "npm start", cwd: "/tmp", env: {}, logFile: join(dir, "api.log") },
        spawnFn,
      );

      const opts = spawnFn.mock.calls[0][2];
      expect(opts.detached).toBe(true);
      expect(opts.windowsHide).toBe(true);
      expect(opts.stdio).toEqual(["ignore", expect.any(Number), expect.any(Number)]);
      await rm(dir, { recursive: true, force: true });
    });

    it("should unref the child when detached", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lo1-proc-"));
      const spawnFn = makeSpawnFn(0);
      const handle = startProcess(
        { serviceName: "api", command: "x", cwd: "/tmp", env: {}, logFile: join(dir, "api.log") },
        spawnFn,
      );

      handle.detach();

      const child = spawnFn.mock.results[0].value as unknown as { unref: ReturnType<typeof mock> };
      expect(child.unref).toHaveBeenCalled();
      await rm(dir, { recursive: true, force: true });
    });

    it.skipIf(platform() === "win32")("should report each line of real output separately", async () => {
      const outputs: OutputLine[] = [];
      const handle = startProcess({
        serviceName: "migrate",
        command: "printf '\\nadded 14 packages\\nmigrations applied'",
        cwd: tmpdir(),
        env: {},
        onOutput: (line) => outputs.push(line),
      });

      await handle.exitPromise;

      expect(outputs.map((o) => o.text)).toEqual(["added 14 packages", "migrations applied"]);
    });

    it.skipIf(platform() === "win32")("should write real process output to the log file", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lo1-proc-"));
      const logFile = join(dir, "api.log");

      const handle = startProcess({
        serviceName: "api",
        command: "echo hello-from-api; echo oops >&2",
        cwd: dir,
        env: {},
        logFile,
      });

      expect(await handle.exitPromise).toBe(0);
      const content = await readFile(logFile, "utf-8");
      expect(content).toContain("hello-from-api");
      expect(content).toContain("oops");
      await rm(dir, { recursive: true, force: true });
    });

    it.skipIf(platform() === "win32")("should stop the whole process tree", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lo1-proc-"));
      const handle = startProcess({
        serviceName: "api",
        command: "sleep 30 & echo $! > child.pid; wait",
        cwd: dir,
        env: {},
        logFile: join(dir, "api.log"),
      });
      await new Promise((r) => setTimeout(r, 300));
      const childPid = Number.parseInt(await readFile(join(dir, "child.pid"), "utf-8"), 10);

      await handle.stop(2000);
      await new Promise((r) => setTimeout(r, 100));

      expect(() => process.kill(childPid, 0)).toThrow();
      await rm(dir, { recursive: true, force: true });
    });
  });
});
