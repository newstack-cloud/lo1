import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readState } from "../../src/orchestrator/state";
import { isTreeAlive } from "../../src/runner/process-tree";
import { installFakeDocker } from "./fake-docker";

const CLI = resolve(import.meta.dir, "../../src/cli/index.ts");

type Command = {
  child: ChildProcess;
  /** Everything it has printed so far. */
  output: () => string;
  exited: Promise<number | null>;
};

/**
 * Runs real lo1 commands side by side. A script stands in for `docker`, and the proxy is off, so
 * nothing touches Docker or the hosts file.
 */
describe.skipIf(process.platform === "win32")("lo1 commands at the same time", () => {
  let dir: string;
  let commands: Command[];
  let path: string;
  const api = { type: "service", path: ".", command: "echo $$ >> api.pids; exec sleep 60" };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-same-time-")));
    commands = [];
    path = await installFakeDocker(dir);
  });

  afterEach(async () => {
    for (const { child, exited } of commands) {
      child.kill("SIGCONT");
      child.kill("SIGKILL");
      await exited;
    }
    for (const pid of await readLines("api.pids")) {
      if (isTreeAlive(Number(pid))) process.kill(-Number(pid), "SIGKILL");
    }
    // A lo1 that's killed can't stop the hook it was running.
    for (const pid of await readLines("hook.pids")) {
      if (isTreeAlive(Number(pid))) process.kill(Number(pid), "SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  });

  const writeConfig = (services: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    writeFile(
      join(dir, "lo1.yaml"),
      JSON.stringify({ version: "1", name: "shop", proxy: { enabled: false }, services, ...rest }),
    );

  async function readLines(file: string): Promise<string[]> {
    if (!existsSync(join(dir, file))) return [];
    return (await readFile(join(dir, file), "utf-8")).trim().split("\n");
  }

  function lo1(...args: string[]): Command {
    const { LO1_LOCK_TOKEN: _token, ...env } = process.env;
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: dir,
      env: { ...env, PATH: path },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
    const command = { child, output: () => output, exited };
    commands.push(command);
    return command;
  }

  async function waitUntil(what: string, isTrue: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = performance.now() + 4000;
    while (!(await isTrue())) {
      if (performance.now() > deadline) {
        const printed = commands.map(({ output }) => output()).join("\n---\n");
        throw new Error(`Timed out waiting until ${what}. The commands printed:\n${printed}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const waitForFile = (file: string) =>
    waitUntil(`${file} exists`, () => existsSync(join(dir, file)));
  const waitForReady = ({ output }: Command) =>
    waitUntil("the workspace is ready", () => output().includes("Press Ctrl+C to stop"));

  async function expectNothingRunning() {
    const pids = await readLines("api.pids");
    expect(pids.filter((pid) => isTreeAlive(Number(pid)))).toEqual([]);
    expect(await readState(dir)).toBeNull();
    expect(existsSync(join(dir, ".lo1", "state.lock"))).toBe(false);
  }

  const countVolumeRemovals = async () =>
    (await readLines("docker.log")).filter((line) => / down .*-v\b/.test(line)).length;

  /** `api` is ready, and `web` is held up for as long as the test needs. */
  const startingServices = {
    api: { ...api, hooks: { preStop: "echo stopping >> preStop.log" } },
    web: { ...api, dependsOn: ["api"], hooks: { preStart: "echo $$ >> hook.pids; touch starting; exec sleep 60" } },
  };

  it("should cancel a starting lo1 up when lo1 down runs, leaving nothing behind", async () => {
    await writeConfig(startingServices);
    const up = lo1("up");
    await waitForFile("starting");

    const down = lo1("down");

    expect(await down.exited).toBe(0);
    expect(await up.exited).toBe(130);
    expect(await readLines("api.pids")).toHaveLength(1);
    expect(await readLines("preStop.log")).toEqual(["stopping"]);
    expect(up.output()).toContain("lo1 down has asked this lo1 up to stop");
    expect(down.output()).not.toContain("No running workspace found");
    await expectNothingRunning();
  });

  it("should remove volumes when lo1 down --clean cancels lo1 up", async () => {
    await writeConfig(startingServices);
    lo1("up");
    await waitForFile("starting");

    expect(await lo1("down", "--clean").exited).toBe(0);

    expect(await countVolumeRemovals()).toBe(1);
  });

  it("should remove volumes when lo1 down --clean follows a lo1 down that hasn't finished", async () => {
    const hooks = { preStop: "touch stopping; sleep 1" };
    await writeConfig({ api: { ...api, hooks } });
    await lo1("up", "--detach").exited;
    const first = lo1("down");
    await waitForFile("stopping");

    const second = lo1("down", "--clean");

    expect([await first.exited, await second.exited]).toEqual([0, 0]);
    expect(await countVolumeRemovals()).toBe(1);
    await expectNothingRunning();
  });

  describe("lo1 down --clean with no state file", () => {
    const removedVolumes = async () =>
      (await readLines("docker.log")).filter((line) => line.startsWith("volume rm "));

    it("should remove the volumes of an earlier run when it cancels a lo1 up", async () => {
      const plugin = `import { writeFileSync } from "node:fs";
        export default () => ({
          api: 1,
          plan: () => { writeFileSync("planning", ""); return new Promise(() => {}); },
        });`;
      await writeFile(join(dir, "box.mjs"), plugin);
      await writeConfig({ db: { type: "box", path: "." } }, { plugins: { box: "./box.mjs" } });
      const up = lo1("up");
      await waitForFile("planning");

      expect(await lo1("down", "--clean").exited).toBe(0);

      expect(await up.exited).toBe(130);
      expect(await removedVolumes()).toEqual(["volume rm lo1-shop_db.data"]);
    });

    it("should remove volumes when .lo1 has been deleted", async () => {
      await writeConfig({ api });

      const down = lo1("down", "--clean");

      expect(await down.exited).toBe(0);
      expect(down.output()).toContain("Removed volumes: lo1-shop_db.data");
      expect(existsSync(join(dir, ".lo1"))).toBe(false);
    });

    it("should remove the volumes of the project that ran, not of one it's since been renamed to", async () => {
      await writeConfig({ api });
      await lo1("up", "--detach").exited;
      await lo1("down").exited;
      expect(await removedVolumes()).toEqual([]);
      await writeConfig({ api }, { name: "store" });

      expect(await lo1("down", "--clean").exited).toBe(0);

      expect(await removedVolumes()).toEqual(["volume rm lo1-shop_db.data"]);
    });

    it("should remove the volumes of the project that ran when lo1 up failed after a rename", async () => {
      await writeConfig({ api });
      await lo1("up", "--detach").exited;
      await lo1("down").exited;
      await writeConfig({ api }, { name: "store" });
      // A directory in place of the proxy's config stops lo1 up before it starts anything.
      const caddyfile = join(dir, ".lo1", "Caddyfile");
      await rm(caddyfile);
      await mkdir(caddyfile);
      expect(await lo1("up", "--detach").exited).toBe(1);

      expect(await lo1("down", "--clean").exited).toBe(0);

      expect(await removedVolumes()).toEqual(["volume rm lo1-shop_db.data"]);
    });
  });

  it("should run a container's preStop hook when lo1 up is cancelled", async () => {
    const db = {
      type: "service",
      path: ".",
      mode: "container",
      containerImage: "db:1",
      hooks: startingServices.api.hooks,
    };
    await writeConfig({ db, web: { ...startingServices.web, dependsOn: ["db"] } });
    const up = lo1("up");
    await waitForFile("starting");

    up.child.kill("SIGINT");

    expect(await up.exited).toBe(130);
    expect(await readLines("preStop.log")).toEqual(["stopping"]);
  });

  it("should cancel a lo1 up that's still asking a plugin for its plan", async () => {
    await writeFile(
      join(dir, "box.mjs"),
      `import { writeFileSync } from "node:fs";
       export default () => ({
         api: 1,
         plan: () => { writeFileSync("planning", ""); return new Promise(() => {}); },
       });`,
    );
    await writeConfig({ db: { type: "box", path: "." } }, { plugins: { box: "./box.mjs" } });
    const up = lo1("up");
    await waitForFile("planning");

    expect(await lo1("down").exited).toBe(0);

    expect(await up.exited).toBe(130);
    await expectNothingRunning();
  });

  it("should clear up after a lo1 up that was killed while it was starting", async () => {
    await writeConfig(startingServices);
    const up = lo1("up");
    await waitForFile("starting");
    up.child.kill("SIGKILL");
    await up.exited;

    expect(await lo1("down").exited).toBe(0);

    expect(await readLines("preStop.log")).toEqual(["stopping"]);
    await expectNothingRunning();
  });

  it("should create nothing where there's no workspace", async () => {
    const up = lo1("up");
    const down = lo1("down");

    expect([await up.exited, await down.exited]).toEqual([1, 0]);
    expect(down.output()).toContain("No running workspace found");
    expect(existsSync(join(dir, ".lo1"))).toBe(false);
  });

  it("should refuse a second lo1 up while the first is starting", async () => {
    await writeConfig(startingServices);
    const first = lo1("up");
    await waitForFile("starting");
    const before = await readState(dir);

    const second = lo1("up");

    expect(await second.exited).toBe(1);
    expect(second.output()).toContain(`Another lo1 up (pid ${first.child.pid}) is still starting`);
    expect(await readState(dir)).toEqual(before);
    expect(first.child.exitCode).toBeNull();
  });

  it("should end a foreground lo1 up when lo1 down has stopped its workspace", async () => {
    await writeConfig({ api: startingServices.api });
    const up = lo1("up");
    await waitForReady(up);

    expect(await lo1("down").exited).toBe(0);

    expect(await up.exited).toBe(0);
    expect(up.output()).toContain("Another lo1 command has stopped this workspace");
    expect(await readLines("preStop.log")).toEqual(["stopping"]);
    await expectNothingRunning();
  });

  it("should end a foreground lo1 up that another replaces, leaving the new one running", async () => {
    await writeConfig({ api });
    const first = lo1("up");
    await waitForReady(first);

    const second = lo1("up");
    await waitForReady(second);

    expect(await first.exited).toBe(0);
    expect(first.output()).toContain("Another lo1 up has replaced this run");
    const [oldPid, newPid] = (await readLines("api.pids")).map(Number);
    expect(isTreeAlive(oldPid)).toBe(false);
    expect(isTreeAlive(newPid)).toBe(true);
    expect((await readState(dir))?.services.api.pid).toBe(newPid);

    second.child.kill("SIGINT");
    expect(await second.exited).toBe(0);
    await expectNothingRunning();
  });

  it("should cancel a restart when lo1 down runs", async () => {
    await writeConfig({ api });
    await lo1("up", "--detach").exited;
    const slow = { ...api, readinessProbe: "http://127.0.0.1:9/" };
    await writeConfig({ api: slow });
    const restart = lo1("restart", "api");
    await waitUntil("the new process is running", async () => (await readLines("api.pids")).length === 2);

    expect(await lo1("down").exited).toBe(0);

    expect(await restart.exited).toBe(1);
    await expectNothingRunning();
  });

  it("should cancel a watcher's restart when lo1 down runs", async () => {
    await writeFile(
      join(dir, "box.mjs"),
      `import { existsSync, writeFileSync } from "node:fs";
       export default () => ({
         api: 1,
         plan: () => ({ run: { kind: "process", command: "echo $$ >> api.pids; exec sleep 60" } }),
         prepare: () => {
           if (!existsSync("prepared")) return writeFileSync("prepared", "");
           writeFileSync("restarting", "");
           return new Promise(() => {});
         },
         watch: async function* () { yield { action: "restart", reason: "changed" }; },
       });`,
    );
    await writeConfig({ db: { type: "box", path: "." } }, { plugins: { box: "./box.mjs" } });
    const up = lo1("up");
    await waitForFile("restarting");

    expect(await lo1("down").exited).toBe(0);

    expect(await up.exited).toBe(0);
    expect(await readLines("api.pids")).toHaveLength(2);
    await expectNothingRunning();
  });

  const run = (args: string) => `"${process.execPath}" "${CLI}" ${args}`;

  it("should stop a process that a hook restarted while lo1 up was starting", async () => {
    const hooks = { postStart: run("restart api") };
    await writeConfig({ api, web: { ...api, dependsOn: ["api"], hooks } });
    expect(await lo1("up", "--detach").exited).toBe(0);

    expect(await lo1("down").exited).toBe(0);

    expect(await readLines("api.pids")).toHaveLength(3);
    await expectNothingRunning();
  });

  it("should let the hooks of several services run lo1 restart at once", async () => {
    const restarts = (name: string) => ({ postStart: run(`restart ${name}`) });
    const dependsOn = ["a", "b", "c"];
    await writeConfig({
      ...Object.fromEntries(dependsOn.map((name) => [name, api])),
      ...Object.fromEntries(
        dependsOn.map((name) => [`after-${name}`, { ...api, dependsOn, hooks: restarts(name) }]),
      ),
    });

    const up = lo1("up", "--detach");
    expect(await up.exited, up.output()).toBe(0);
    expect(await lo1("down").exited).toBe(0);

    expect(await readLines("api.pids")).toHaveLength(9);
    await expectNothingRunning();
  });

  it("should stop a restart that a hook runs when lo1 down cancels lo1 up", async () => {
    const slowStop = { ...api, hooks: { preStop: "echo stopping >> preStop.log; sleep 1" } };
    // With `&& true`, the restart is a child of the hook's shell.
    const hooks = { postStart: `${run("restart api")} && true` };
    await writeConfig({ api: slowStop, web: { ...api, dependsOn: ["api"], hooks } });
    lo1("up");
    await waitForFile("preStop.log");

    expect(await lo1("down").exited).toBe(0);
    const pids = await readLines("api.pids");
    await new Promise((r) => setTimeout(r, 1200));

    expect(await readLines("api.pids")).toEqual(pids);
    await expectNothingRunning();
  });

  it("should stop a process that another service's preStop hook has restarted", async () => {
    const hooks = { preStop: run("restart api") };
    await writeConfig({ api, web: { ...api, dependsOn: ["api"], hooks } });
    await lo1("up", "--detach").exited;

    expect(await lo1("down").exited).toBe(0);

    expect(await readLines("api.pids")).toHaveLength(3);
    await expectNothingRunning();
  });

  it("should let lo1 restart run beside a lo1 up that's ready", async () => {
    await writeConfig({ api });
    const up = lo1("up");
    await waitForReady(up);

    expect(await lo1("restart", "api").exited).toBe(0);

    expect(up.child.exitCode).toBeNull();
    expect(await readLines("api.pids")).toHaveLength(2);
    up.child.kill("SIGINT");
    expect(await up.exited).toBe(0);
    await expectNothingRunning();
  });

  it.each(["up", "down"])("should let a hook run lo1 restart, but not lo1 %s", async (command) => {
    await writeConfig({ api }, { hooks: { postSetup: `${run("restart api")} && ${run(command)}` } });

    const up = lo1("up");

    expect(await up.exited).toBe(1);
    expect(await readLines("api.pids")).toHaveLength(2);
    expect(up.output()).toContain(`A hook can't run lo1 ${command}`);
    await expectNothingRunning();
  });
});
