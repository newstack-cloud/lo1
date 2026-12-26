import { describe, expect, it } from "bun:test";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { ComposeExecError } from "../../src/runner/compose";
import { execInContainer, type ContainerExecOptions } from "../../src/runner/exec";

const options: ContainerExecOptions = {
  projectName: "lo1-shop",
  fileArgs: [".lo1/compose.generated.yaml"],
  service: "db",
  argv: ["psql", "-c", "select 'hunter2'"],
};

/** Runs a script in place of docker, and records what docker would have been given. */
function fakeDocker(script: string) {
  const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const spawnFn = ((command: string, args: string[], spawnOptions: SpawnOptions) => {
    calls.push({ command, args, env: spawnOptions.env ?? {} });
    return spawn(process.execPath, ["-e", script], spawnOptions);
  }) as typeof spawn;
  return { calls, spawnFn };
}

describe("execInContainer", () => {
  it("should run the command in the container without a shell", async () => {
    const { calls, spawnFn } = fakeDocker("console.log('ok')");

    expect(await execInContainer(options, spawnFn)).toEqual({ stdout: "ok\n", stderr: "" });

    const { command, args } = calls[0];
    expect(command).toBe("docker");
    expect(args.slice(args.indexOf("-f"))).toEqual([
      "-f",
      ".lo1/compose.generated.yaml",
      "exec",
      "-T",
      "db",
      "psql",
      "-c",
      "select 'hunter2'",
    ]);
  });

  it("should pass on input", async () => {
    const { spawnFn } = fakeDocker("process.stdin.pipe(process.stdout)");

    const { stdout } = await execInContainer({ ...options, input: "réserve\n" }, spawnFn);

    expect(stdout).toBe("réserve\n");
  });

  it("should not fail when a command exits without reading its input", async () => {
    const { spawnFn } = fakeDocker("process.exit(0)");
    const input = "x".repeat(5_000_000);

    expect(await execInContainer({ ...options, input }, spawnFn)).toEqual({ stdout: "", stderr: "" });
  });

  it("should keep variables' values out of docker's arguments", async () => {
    const { calls, spawnFn } = fakeDocker("");

    await execInContainer({ ...options, env: { PGPASSWORD: "hunter3" } }, spawnFn);

    expect(calls[0].args.join(" ")).toContain("exec -T -e PGPASSWORD db");
    expect(calls[0].args.join(" ")).not.toContain("hunter3");
    expect(calls[0].env.PGPASSWORD).toBe("hunter3");
  });

  it.each(["HTTPS_PROXY", "http_proxy", "ALL_PROXY"])(
    "should keep %s, which can hold a password, out of docker's arguments",
    async (name) => {
      const { calls, spawnFn } = fakeDocker("");

      await execInContainer({ ...options, env: { [name]: "http://u:hunter3@proxy" } }, spawnFn);

      expect(calls[0].args.join(" ")).toContain(`-e ${name} db`);
      expect(calls[0].args.join(" ")).not.toContain("hunter3");
      expect(calls[0].env[name]).toBe("http://u:hunter3@proxy");
    },
  );

  it("should not change the variables that docker itself reads", async () => {
    const { calls, spawnFn } = fakeDocker("");
    const env = { PATH: "/opt/db/bin", DOCKER_HOST: "tcp://db" };

    await execInContainer({ ...options, env }, spawnFn);

    expect(calls[0].args.join(" ")).toContain("-e PATH=/opt/db/bin -e DOCKER_HOST=tcp://db db");
    expect(calls[0].env.PATH).toBe(process.env.PATH);
    expect(calls[0].env.DOCKER_HOST).toBe(process.env.DOCKER_HOST);
  });

  it("should fail with the exit code and stderr, but not the command or variables", async () => {
    const { spawnFn } = fakeDocker("console.error('no such table'); process.exit(3)");

    const error = await execInContainer({ ...options, env: { TOKEN: "hunter3" } }, spawnFn).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ComposeExecError);
    expect((error as Error).message).toBe(
      'A command in the container "db" exited with code 3: no such table',
    );
    expect(JSON.stringify(error)).not.toContain("hunter");
  });

  it("should not show a value that can't be passed on", async () => {
    // Node quotes the value in its error. Bun's wording differs, so this stands in for it.
    const spawnFn = (() => {
      throw Object.assign(new TypeError("Received 'hunter2\\x00'"), {
        code: "ERR_INVALID_ARG_VALUE",
      });
    }) as unknown as typeof spawn;

    const error = await execInContainer(options, spawnFn).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(ComposeExecError);
    expect((error as Error).message).toContain("ERR_INVALID_ARG_VALUE");
    expect((error as Error).message).not.toContain("hunter2");
  });

  it("should stop the command when interrupted", async () => {
    const child = Promise.withResolvers<ChildProcess>();
    const spawnFn = ((_command: string, _args: string[], spawnOptions: SpawnOptions) => {
      const spawned = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], spawnOptions);
      child.resolve(spawned);
      return spawned;
    }) as typeof spawn;
    const interrupt = new AbortController();

    const running = execInContainer({ ...options, signal: interrupt.signal }, spawnFn);
    const spawned = await child.promise;
    const exited = new Promise((resolve) => {
      spawned.on("exit", (_code, signal) => resolve(signal));
    });
    interrupt.abort();

    await expect(running).rejects.toThrow("aborted");
    expect(await exited).toBe("SIGTERM");
  });
});
