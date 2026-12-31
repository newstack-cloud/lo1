import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readState } from "../../src/orchestrator/state";
import { isTreeAlive } from "../../src/runner/process-tree";
import { installFakeDocker } from "./fake-docker";

const CLI = resolve(import.meta.dir, "../../src/cli/index.ts");

/** Runs the real command. A script stands in for `docker`, and the proxy is off. */
describe.skipIf(process.platform === "win32")("lo1 up's options and output", () => {
  let dir: string;
  let path: string;
  let children: ChildProcess[];
  const api = { type: "service", path: ".", command: "echo $$ >> api.pids; exec sleep 60" };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-up-command-")));
    path = await installFakeDocker(dir);
    children = [];
  });

  afterEach(async () => {
    for (const child of children) child.kill("SIGKILL");
    const pids = existsSync(join(dir, "api.pids")) ? (await read("api.pids")).trim().split("\n") : [];
    for (const pid of pids.map(Number)) {
      if (isTreeAlive(pid)) process.kill(-pid, "SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  });

  const read = (file: string) => readFile(join(dir, file), "utf-8");

  const writeConfig = (services: Record<string, unknown>) =>
    writeFile(
      join(dir, "lo1.yaml"),
      JSON.stringify({ version: "1", name: "shop", proxy: { enabled: false }, services }),
    );

  function lo1(...args: string[]) {
    const { LO1_LOCK_TOKEN: _token, ...env } = process.env;
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...env, PATH: path } });
    children.push(child);
    const printed = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (printed.stdout += chunk));
    child.stderr.on("data", (chunk) => (printed.stderr += chunk));
    const exited = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
    return { child, printed, exited };
  }

  async function waitUntil(what: string, isTrue: () => boolean): Promise<void> {
    const deadline = performance.now() + 4000;
    while (!isTrue()) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function upUntilReady(...args: string[]) {
    const up = lo1("up", ...args);
    await waitUntil("the workspace is ready", () => up.printed.stdout.includes("Press Ctrl+C to stop"));
    return up;
  }

  it("should print one line of JSON to stdout with --json, and its progress to stderr", async () => {
    await writeConfig({ api });

    const up = lo1("--json", "up", "--detach");

    expect(await up.exited).toBe(0);
    expect(JSON.parse(up.printed.stdout)).toMatchObject({ workspace: "shop", detached: true });
    expect(up.printed.stderr).toContain("Starting services");
  });

  it("should start only --services, in the mode that --mode gives", async () => {
    await writeConfig({ api: { ...api, mode: "container" }, web: api, jobs: api });

    expect(await lo1("up", "--detach", "--services", "api, web", "--mode", "dev").exited).toBe(0);

    const state = await readState(dir);
    expect(Object.keys(state?.services ?? {}).sort()).toEqual(["api", "web"]);
    expect(state?.services.api.runner).toBe("process");
  });

  it("should write what services and hooks print to their logs, but not show services' once ready", async () => {
    const command = "echo $$ >> api.pids; until [ -e go ]; do sleep 0.02; done; echo too late; exec sleep 60";
    await writeConfig({ api: { ...api, command, hooks: { postStart: "echo migrated" } } });
    const up = await upUntilReady();

    await writeFile(join(dir, "go"), "");
    const log = join(dir, ".lo1/logs/api.log");
    await waitUntil("the log has the service's output", () => existsSync(log));

    expect(await read(".lo1/logs/api.log")).toContain("too late");
    expect(await read(".lo1/logs/hooks.log")).toContain("migrated");
    expect(up.printed.stdout).not.toContain("too late");
  });

  it("should run preStop hooks on Ctrl+C, and remove volumes with --clean", async () => {
    await writeConfig({ api: { ...api, hooks: { preStop: "sleep 0.1; echo stopping >> preStop.log" } } });
    const up = await upUntilReady("--clean");

    up.child.kill("SIGINT");

    expect(await up.exited).toBe(0);
    expect(await read("preStop.log")).toBe("stopping\n");
    expect(await read("docker.log")).toMatch(/ down .*-v\b/);
  });

  it("should leave containers running on Ctrl+C with --skip-teardown", async () => {
    await writeConfig({ api });
    const up = await upUntilReady("--skip-teardown");

    up.child.kill("SIGINT");

    expect(await up.exited).toBe(0);
    expect(up.printed.stdout).toContain("Skipping teardown");
    expect(existsSync(join(dir, "docker.log")) ? await read("docker.log") : "").not.toContain(" down");
  });
});
