import { describe, it, expect, beforeEach } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initLogDir, appendLog, flushLogs, logDir, logEvent } from "../../src/logs/writer";

let workspaceDir: string;

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), "lo1-logs-test-"));
});

describe("initLogDir", () => {
  it("should create .lo1/logs/ directory", async () => {
    await initLogDir(workspaceDir);

    const entries = await readdir(logDir(workspaceDir));
    expect(entries).toEqual([]);
  });

  it("should clear existing log files on re-init", async () => {
    await initLogDir(workspaceDir);
    await appendLog(workspaceDir, "api", "first run");

    await initLogDir(workspaceDir);

    const entries = await readdir(logDir(workspaceDir));
    expect(entries).toEqual([]);
  });
});

describe("appendLog", () => {
  it("should create a log file and append a timestamped line", async () => {
    await initLogDir(workspaceDir);
    await appendLog(workspaceDir, "api", "server started on port 3000");

    const content = await readFile(join(logDir(workspaceDir), "api.log"), "utf-8");
    expect(content).toMatch(/^\[.+\] server started on port 3000\n$/);
  });

  it("should append multiple lines to the same file", async () => {
    await initLogDir(workspaceDir);
    await appendLog(workspaceDir, "api", "line 1");
    await appendLog(workspaceDir, "api", "line 2");

    const content = await readFile(join(logDir(workspaceDir), "api.log"), "utf-8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("line 1");
    expect(lines[1]).toContain("line 2");
  });

  it("should write to separate files per category", async () => {
    await initLogDir(workspaceDir);
    await appendLog(workspaceDir, "api", "api log");
    await appendLog(workspaceDir, "infrastructure", "infra log");

    const entries = await readdir(logDir(workspaceDir));
    expect(entries.sort()).toEqual(["api.log", "infrastructure.log"]);
  });
});

describe("logDir", () => {
  it("should return .lo1/logs path under workspace dir", () => {
    expect(logDir("/my/workspace")).toBe(join("/my/workspace", ".lo1", "logs"));
  });
});

describe("flushLogs", () => {
  it("should wait for lines that nothing else waited for", async () => {
    await initLogDir(workspaceDir);
    const line = "x".repeat(5_000_000);
    void appendLog(workspaceDir, "api", line);

    await flushLogs();

    expect(await readFile(join(logDir(workspaceDir), "api.log"), "utf-8")).toContain(line);
  });

  it("should not fail when a line couldn't be written", async () => {
    void appendLog(workspaceDir, "api", "there's no log folder").catch(() => {});

    await expect(flushLogs()).resolves.toBeUndefined();
  });
});

describe("logEvent", () => {
  const line = { service: "api", stream: "stdout" as const, timestamp: new Date() };

  it("should write a service's output to its log, unless it was read from there", async () => {
    await initLogDir(workspaceDir);

    logEvent(workspaceDir, { kind: "output", line: { ...line, text: "new" } });
    logEvent(workspaceDir, { kind: "output", line: { ...line, text: "old", isLogged: true } });
    await flushLogs();

    const content = await readFile(join(logDir(workspaceDir), "api.log"), "utf-8");
    expect(content).toMatch(/^\[.+\] new\n$/);
  });

  it("should write the output of hooks to one log of their own", async () => {
    await initLogDir(workspaceDir);

    const output = { stream: "stdout" as const, text: "from a hook" };
    logEvent(workspaceDir, { kind: "hook", hook: "api", output });
    await flushLogs();

    const content = await readFile(join(logDir(workspaceDir), "hooks.log"), "utf-8");
    expect(content).toContain("from a hook");
  });
});
