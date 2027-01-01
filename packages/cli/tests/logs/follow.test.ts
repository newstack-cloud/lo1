import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLogSources, followLogs, listLogNames, type LogDeps } from "../../src/logs/follow";
import type { WorkspaceState } from "../../src/orchestrator/types";
import type { ComposeServiceStatus } from "../../src/runner/compose";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lo1-follow-logs-"));
  await mkdir(join(dir, ".lo1", "logs"), { recursive: true });
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const logFile = (name: string) => join(dir, ".lo1", "logs", `${name}.log`);

const state = { projectName: "lo1-shop", fileArgs: ["c.yaml"], services: {} } as unknown as WorkspaceState;

function container(Service: string, State = "running"): ComposeServiceStatus {
  return { Name: `lo1-shop-${Service}-1`, Service, State, Health: "", ExitCode: 0 };
}

const withContainers = (...statuses: ComposeServiceStatus[]) => ({
  readState: async () => state,
  composePs: async () => statuses,
});

describe("findLogSources", () => {
  it("should read a container's log from Docker, and everything else from its file", async () => {
    await writeFile(logFile("db"), "before it was ready\n");
    await writeFile(logFile("api"), "");
    await writeFile(join(dir, ".lo1", "logs", "notes.txt"), "");

    const sources = await findLogSources(
      dir,
      withContainers(container("db"), container("migrate", "exited")),
    );

    expect(sources).toEqual({
      files: ["api"],
      containers: ["db", "migrate"],
      project: { projectName: "lo1-shop", fileArgs: ["c.yaml"], cwd: dir },
    });
    expect(listLogNames(sources)).toEqual(["api", "db", "migrate"]);
  });

  it("should list a service once when it has several copies of its container", async () => {
    const sources = await findLogSources(dir, withContainers(container("db"), container("db")));

    expect(sources.containers).toEqual(["db"]);
  });

  it("should not list the file of a container that has its own container_name", async () => {
    await writeFile(logFile("my-cache"), "");

    const sources = await findLogSources(
      dir,
      withContainers({ ...container("cache"), Name: "my-cache" }),
    );

    expect(listLogNames(sources)).toEqual(["cache"]);
  });

  it("should read a container's log from its file once the workspace has stopped", async () => {
    await writeFile(logFile("db"), "why it failed\n");
    const composePs = mock(async () => [container("db")]);

    const sources = await findLogSources(dir, { readState: async () => null, composePs });

    expect(sources).toEqual({ files: ["db"], containers: [] });
    expect(composePs).not.toHaveBeenCalled();
  });

  it("should fall back to the files when Docker isn't running", async () => {
    await writeFile(logFile("db"), "");
    const composePs = () => Promise.reject(new Error("Cannot connect to the Docker daemon"));

    const sources = await findLogSources(dir, { readState: async () => state, composePs });

    expect(sources).toEqual({ files: ["db"], containers: [] });
  });

  it("should find nothing in a workspace that has never been started", async () => {
    await rm(join(dir, ".lo1"), { recursive: true });

    const sources = await findLogSources(dir, { readState: async () => null, composePs: async () => [] });

    expect(listLogNames(sources)).toEqual([]);
  });
});

describe("followLogs", () => {
  const project = { projectName: "lo1-shop", fileArgs: ["c.yaml"], cwd: "/ws" };
  const sources = { files: ["api", "hooks"], containers: ["db", "cache"], project };

  function follow(names: string[]) {
    const printed: string[] = [];
    const { signal } = new AbortController();
    const composeLogs = mock<LogDeps["composeLogs"]>((_options, onLog) => {
      onLog({ service: "db", stream: "stdout", text: "2026-12-31T19:38:32.694439087Z ready" });
      return { kill: () => {}, catchUp: async () => {}, ended: Promise.resolve() };
    });
    const tailFile = mock<LogDeps["tailFile"]>(async (_path, onLine) =>
      onLine("[2026-12-31] hello"),
    );
    const print = (line: string) => void printed.push(line);
    void followLogs(names, sources, { workspaceDir: dir, signal, print }, { composeLogs, tailFile });
    return { printed, composeLogs, tailFile, signal };
  }

  it("should print a container's lines in the same format as those in the files", () => {
    const { printed } = follow(["api", "db"]);

    expect(printed).toEqual([
      "[api] [2026-12-31] hello",
      "[db] [2026-12-31T19:38:32.694Z] ready",
    ]);
  });

  it("should follow only the container that was asked for, from its latest lines", () => {
    const { composeLogs, tailFile, signal } = follow(["db"]);

    const [options] = composeLogs.mock.calls[0];
    expect(options).toEqual({ ...project, services: ["db"], signal, tail: 50, timestamps: true });
    expect(tailFile).not.toHaveBeenCalled();
  });

  // Compose refuses to show anything if it's given a container that its file no longer has.
  it("should not name the containers when every one is wanted", () => {
    const { composeLogs } = follow(["api", "db", "cache"]);

    expect(composeLogs.mock.calls[0][0].services).toBeUndefined();
  });

  it("should finish once the containers it follows have stopped", async () => {
    const stopped = Promise.withResolvers<void>();
    const composeLogs = () => ({ kill: () => {}, catchUp: async () => {}, ended: stopped.promise });
    const tailFile = () => new Promise<void>(() => {});
    const { signal } = new AbortController();
    let isFinished = false;

    const following = followLogs(
      ["db"],
      sources,
      { workspaceDir: dir, signal, print: () => {} },
      { composeLogs, tailFile },
    ).then(() => (isFinished = true));
    await Bun.sleep(5);
    expect(isFinished).toBe(false);
    stopped.resolve();

    expect(await following).toBe(true);
  });

  // Without a service's name, Compose would follow every container in the project.
  it("should not ask Docker for anything when only a file was asked for", () => {
    const { composeLogs, tailFile } = follow(["hooks"]);

    expect(composeLogs).not.toHaveBeenCalled();
    expect(tailFile.mock.calls[0][0]).toBe(logFile("hooks"));
  });

  it("should print what a file already has, and what's added to it, until it's stopped", async () => {
    await writeFile(logFile("api"), "first\n");
    const controller = new AbortController();
    const { signal } = controller;
    const lines = { files: ["api"], containers: [] };
    const received = Promise.withResolvers<string>();
    const first = Promise.withResolvers<string>();
    const print = (line: string) => (line.endsWith("first") ? first : received).resolve(line);

    const following = followLogs(["api"], lines, { workspaceDir: dir, signal, print });

    expect(await first.promise).toBe("[api] first");
    await appendFile(logFile("api"), "second\n");
    expect(await received.promise).toBe("[api] second");
    controller.abort();
    await following;
  });
});
