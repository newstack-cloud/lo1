import { spawn } from "node:child_process";
import type { ExecResult } from "@lo1/sdk";
import { createLog } from "../debug";
import { buildBaseArgs, ComposeExecError, type ComposeExecOptions } from "./compose";

const debug = createLog("runner:exec");

export type ContainerExecOptions = Pick<
  ComposeExecOptions,
  "projectName" | "fileArgs" | "cwd" | "signal"
> & {
  /** The container's name in Compose. */
  service: string;
  argv: string[];
  /** Written to the command's standard input. */
  input?: string;
  env?: Record<string, string>;
};

/**
 * Variables that the docker command itself reads, so a different value could break it. Proxy
 * variables aren't here, as docker only uses them to reach a remote daemon and their values can
 * hold a password.
 */
const DOCKER_VARIABLES =
  /^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|TE?MP|TMPDIR|(?:DOCKER|COMPOSE|SSH|XDG)_.*)$/i;

/**
 * Runs a command in a running container, without a shell. Its error has the exit code and
 * what the command wrote to stderr, but not `argv` or `env`, since they can hold passwords.
 * A command can still repeat them in what it writes.
 */
export function execInContainer(
  options: ContainerExecOptions,
  spawnFn: typeof spawn = spawn,
): Promise<ExecResult> {
  const { service, argv, input = "", env = {}, cwd, signal } = options;
  debug("execInContainer: %s", service);

  // `-e NAME` makes docker read the value from its own environment, which keeps it out of
  // the process list.
  const inherited = Object.entries(env).filter(([name]) => !DOCKER_VARIABLES.test(name));
  const inline = Object.entries(env).filter(([name]) => DOCKER_VARIABLES.test(name));
  const envArgs = [
    ...inherited.flatMap(([name]) => ["-e", name]),
    ...inline.flatMap(([name, value]) => ["-e", `${name}=${value}`]),
  ];
  const args = [...buildBaseArgs(options), "exec", "-T", ...envArgs, service, ...argv];

  return new Promise((resolve, reject) => {
    const child = spawnDocker(() =>
      spawnFn("docker", args, {
        cwd,
        signal,
        env: { ...process.env, ...Object.fromEntries(inherited) },
        stdio: "pipe",
      }),
    );

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

    child.on("error", (err) => reject(new ComposeExecError(`docker compose exec: ${err.message}`)));
    child.on("close", (code) => {
      const output = {
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
      };
      if (code === 0) return resolve(output);

      const reason = output.stderr.trim();
      const message = `A command in the container "${service}" exited with code ${code}`;
      reject(new ComposeExecError(reason ? `${message}: ${reason}` : message, output.stderr));
    });

    // A command that exits without reading its input closes the pipe, which isn't a failure.
    child.stdin.on("error", (err) => debug("writing input: %s", err.message));
    child.stdin.end(input);
  });
}

/** Node's own error for a value it can't pass on, such as one with a null byte, quotes it. */
function spawnDocker<T>(spawnChild: () => T): T {
  try {
    return spawnChild();
  } catch (err) {
    const code = err instanceof Error && "code" in err ? ` (${err.code})` : "";
    throw new ComposeExecError(`docker compose exec couldn't take the command or its env${code}`);
  }
}
