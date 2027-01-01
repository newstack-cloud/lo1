import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { followLines } from "../output/line-buffer";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";

const debug = createLog("runner:compose");

const defaultExec = promisify(execFile);

export class ComposeExecError extends Lo1Error {
  constructor(
    message: string,
    public readonly stderr?: string,
  ) {
    super(message, "ComposeExecError", stderr ? { stderr } : undefined);
    this.name = "ComposeExecError";
  }
}

export type ExecFn = (
  cmd: string,
  args: string[],
  options?: { cwd?: string; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export type ComposeOutputLine = {
  stream: "stdout" | "stderr";
  text: string;
};

export type ComposeExecOptions = {
  projectName: string;
  fileArgs: string[];
  services?: string[];
  cwd?: string;
  signal?: AbortSignal;
  onOutput?: (line: ComposeOutputLine) => void;
  /** Replace existing containers even if their config is unchanged (composeUp only). */
  forceRecreate?: boolean;
  /** Start only the listed services, not what they depend on (composeUp only). */
  noDeps?: boolean;
};

/** A container as `docker compose ps --format json` prints it, with Compose's own key names. */
export type ComposeServiceStatus = {
  Name: string;
  Service: string;
  State: string;
  Health: string;
  ExitCode: number;
};

export type ComposeLogLine = {
  service: string;
  stream: "stdout" | "stderr";
  text: string;
};

export type ComposeLogsOptions = ComposeExecOptions & {
  /** Start with only this many of each container's latest lines. By default, all of them. */
  tail?: number;
  /** Put the time that Docker recorded at the start of each line's text. */
  timestamps?: boolean;
  /** Leave out lines from before this. */
  since?: Date;
};

export type ComposeLogsHandle = {
  kill: () => void;
  /** Resolves once nothing is left to follow, or it was killed. */
  ended: Promise<void>;
  /**
   * Passes on any lines that following the logs hasn't reached yet. For when a container has
   * failed and lo1 is about to exit. It stops early if `signal` is aborted.
   */
  catchUp: (signal?: AbortSignal) => Promise<void>;
};

/** Minimal subset of ChildProcess used by compose runners. */
export type SpawnedChild = EventEmitter & {
  stdout: EventEmitter | null;
  stderr: EventEmitter | null;
  kill(signal?: NodeJS.Signals | number): unknown;
};

export type ComposeSpawnFn = (
  cmd: string,
  args: string[],
  options: { cwd?: string; stdio: ["ignore", "pipe", "pipe"] },
) => SpawnedChild;

export function buildBaseArgs(
  options: Pick<ComposeExecOptions, "projectName" | "fileArgs">,
): string[] {
  const args = [
    "compose",
    "--progress",
    "plain",
    "--project-directory",
    ".",
    "-p",
    options.projectName,
  ];
  for (const file of options.fileArgs) {
    args.push("-f", file);
  }
  return args;
}

/** Stops a child if `signal` is aborted before it ends. */
function killOnAbort(child: SpawnedChild, signal: AbortSignal | undefined): void {
  const onAbort = () => child.kill("SIGTERM");
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const release = () => signal?.removeEventListener("abort", onAbort);
  child.on("close", release);
  child.on("error", release);
}

export async function composeUp(
  options: ComposeExecOptions,
  spawnFn: ComposeSpawnFn = spawn,
): Promise<void> {
  debug("composeUp: project=%s services=%o", options.projectName, options.services ?? []);
  const args = [...buildBaseArgs(options), "up", "-d", "--build"];
  if (options.forceRecreate) args.push("--force-recreate");
  if (options.noDeps) args.push("--no-deps");
  if (options.services?.length) {
    args.push(...options.services);
  }

  return new Promise<void>((resolve, reject) => {
    const child = spawnFn("docker", args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (options.onOutput) {
      const emit = options.onOutput;
      child.stdout?.on("data", (chunk: Buffer) => {
        emit({ stream: "stdout", text: chunk.toString() });
      });
    }

    killOnAbort(child, options.signal);

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuf += text;
      options.onOutput?.({ stream: "stderr", text });
    });

    child.on("close", (code: number | null) => {
      if (options.signal?.aborted) {
        reject(new ComposeExecError("docker compose up aborted"));
      } else if (code === 0) {
        resolve();
      } else {
        reject(
          new ComposeExecError(
            `docker compose up failed with exit code ${code}`,
            stderrBuf || undefined,
          ),
        );
      }
    });

    child.on("error", (err: Error) => {
      reject(new ComposeExecError(`docker compose up failed: ${err.message}`));
    });
  });
}

/**
 * Follows the logs of services' containers, from when each container was created. It carries on
 * when one is recreated. Compose ends it once they have all stopped, but may not if one had
 * already stopped before this began.
 */
export function composeLogs(
  options: ComposeLogsOptions,
  onLog: (line: ComposeLogLine) => void,
  spawnFn: ComposeSpawnFn = spawn,
): ComposeLogsHandle {
  const passOn = createLogMerger(onLog);
  const follower = spawnLogs({ ...options, follow: true }, passOn(), spawnFn);

  return {
    kill: () => follower.kill("SIGTERM"),
    ended: untilClosed(follower),
    catchUp: async (signal) => {
      const reader = spawnLogs({ ...options, signal }, passOn(), spawnFn);
      const timer = setTimeout(() => reader.kill("SIGTERM"), CATCH_UP_TIMEOUT_MS);
      await untilClosed(reader);
      clearTimeout(timer);
    },
  };
}

const CATCH_UP_TIMEOUT_MS = 5000;

/** Waits until a child has ended and all its output was read, or it couldn't be run. */
function untilClosed(child: SpawnedChild): Promise<void> {
  return new Promise((resolve) => {
    child.on("close", () => resolve());
    child.on("error", () => resolve());
  });
}

/**
 * Starts containers, then follows their logs. If that fails, such as when one that another
 * depends on exits, what they printed since comes before the error.
 */
export async function startWithLogs(
  start: () => Promise<void>,
  follow: (since?: Date) => ComposeLogsHandle,
  signal?: AbortSignal,
): Promise<ComposeLogsHandle> {
  const startedAt = new Date();
  try {
    await start();
  } catch (err) {
    if (!signal?.aborted) {
      // A restart that fails can leave the old container, whose output has been shown.
      const logs = follow(startedAt);
      await logs.catchUp(signal);
      logs.kill();
    }
    throw err;
  }
  return follow();
}

/** Waits for containers. If one fails, the rest of what they printed comes before the error. */
export async function waitWithLogs(
  waiting: Promise<void>,
  logs: ComposeLogsHandle,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await waiting;
  } catch (err) {
    if (!signal?.aborted) await logs.catchUp(signal);
    throw err;
  }
}

type RawLogLine = { container: string; stream: "stdout" | "stderr"; text: string };

/**
 * Gives a handler for each reader of the same logs. A container's lines come in the same order
 * to each, so a line is only passed on by the first reader to reach it.
 */
function createLogMerger(onLog: (line: ComposeLogLine) => void) {
  const passedOn = new Map<string, number>();
  return () => {
    const read = new Map<string, number>();
    return ({ container, stream, text }: RawLogLine) => {
      const key = `${stream} ${container}`;
      const position = (read.get(key) ?? 0) + 1;
      read.set(key, position);
      if (position <= (passedOn.get(key) ?? 0)) return;
      passedOn.set(key, position);
      onLog({ service: container.replace(/-\d+$/, ""), stream, text });
    };
  };
}

function spawnLogs(
  {
    follow,
    tail,
    timestamps,
    since,
    signal,
    ...options
  }: ComposeLogsOptions & { follow?: boolean },
  onLine: (line: RawLogLine) => void,
  spawnFn: ComposeSpawnFn,
): SpawnedChild {
  const args = [...buildBaseArgs(options), "logs", "--no-color"];
  if (follow) args.push("-f");
  if (tail !== undefined) args.push("--tail", String(tail));
  if (timestamps) args.push("--timestamps");
  if (since) args.push("--since", since.toISOString());
  args.push(...(options.services ?? []));
  const child = spawnFn("docker", args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });

  for (const stream of ["stdout", "stderr"] as const) {
    const output = child[stream];
    if (!output) continue;
    followLines(output, (line) => {
      // Docker Compose log format: "service-name-N  | log content"
      const match = line.match(/^(\S+)\s+\|\s?(.*)/);
      if (match) onLine({ container: match[1], stream, text: match[2] });
    });
  }

  killOnAbort(child, signal);
  return child;
}

export type ComposeWaitOptions = {
  projectName: string;
  fileArgs: string[];
  services: string[];
  cwd?: string;
  signal?: AbortSignal;
  pollInterval?: number;
  timeout?: number;
  /** Services that must exit (code 0) before being considered ready.
   *  Typically init-task containers like migrators or seed scripts. */
  waitForExit?: string[];
  /** Services that must not exit. Any other that exits with code 0 counts as ready. */
  mustKeepRunning?: string[];
};

/**
 * Polls `docker compose ps` until all target services reach a terminal state:
 * - Long-running services: "running" with health "healthy" or no healthcheck
 * - Init-task services (in `waitForExit`): must reach "exited" with code 0
 * Throws on unhealthy services, non-zero exit codes, services in `mustKeepRunning` that
 * exited, or timeout.
 */
export async function composeWait(
  options: ComposeWaitOptions,
  exec: ExecFn = defaultExec,
): Promise<void> {
  debug("composeWait: services=%o", options.services);
  const pollInterval = options.pollInterval ?? 2000;
  const timeout = options.timeout ?? 300_000;
  const startTime = Date.now();
  if (options.services.length === 0) return;

  while (true) {
    if (options.signal?.aborted) {
      throw new ComposeExecError("compose wait aborted");
    }

    const statuses = await composePs(
      { projectName: options.projectName, fileArgs: options.fileArgs, cwd: options.cwd },
      exec,
    );

    const statusByService = new Map<string, ComposeServiceStatus>();
    for (const s of statuses) {
      statusByService.set(s.Service, s);
    }

    const pending = options.services.flatMap((service) => {
      const reason = describeWait(service, statusByService.get(service), options);
      return reason ? [`${service} (${reason})`] : [];
    });
    if (pending.length === 0) return;

    if (Date.now() - startTime > timeout) {
      throw new ComposeExecError(`Timed out waiting for services: ${pending.join(", ")}`);
    }

    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }
}

/** What a service is still waiting for, if it isn't ready. Throws if it never will be. */
function describeWait(
  service: string,
  status: ComposeServiceStatus | undefined,
  { waitForExit = [], mustKeepRunning = [] }: ComposeWaitOptions,
): string | undefined {
  if (!status) return "not found";

  if (status.State === "exited") {
    if (status.ExitCode !== 0) {
      throw new ComposeExecError(`Service "${service}" exited with code ${status.ExitCode}`);
    }
    if (mustKeepRunning.includes(service)) {
      throw new ComposeExecError(`Service "${service}" exited, but it has to keep running`);
    }
    return undefined;
  }

  // "created", "restarting", "paused", "removing" or "dead", or about to be "exited".
  if (!isRunning(status)) return status.State;

  if (status.Health === "unhealthy") {
    throw new ComposeExecError(`Service "${service}" is unhealthy`);
  }
  if (status.Health === "starting") return "health: starting";
  return waitForExit.includes(service) ? "waiting to exit" : undefined;
}

/**
 * For a moment after a container exits, Docker can still call it running, though it already has
 * an exit code and no health.
 */
function isRunning({ State, ExitCode }: ComposeServiceStatus): boolean {
  return State === "running" && !ExitCode;
}

/** Stops services' containers without removing them. Does nothing for those already stopped. */
export async function composeStop(
  options: Omit<ComposeExecOptions, "services"> & { services: string[] },
  exec: ExecFn = defaultExec,
): Promise<void> {
  debug("composeStop: project=%s services=%o", options.projectName, options.services);
  // Without a name, Compose would stop everything in the project.
  if (options.services.length === 0) return;
  await exec("docker", [...buildBaseArgs(options), "stop", ...options.services], {
    cwd: options.cwd,
  });
}

export async function composeDown(
  options: ComposeExecOptions & { clean?: boolean },
  exec: ExecFn = defaultExec,
): Promise<void> {
  debug("composeDown: project=%s clean=%s", options.projectName, !!options.clean);
  const args = [...buildBaseArgs(options), "down"];
  if (options.clean) {
    args.push("-v", "--remove-orphans");
  }

  try {
    await exec("docker", args, { cwd: options.cwd, signal: options.signal });
  } catch (err) {
    const stderr = err instanceof Error && "stderr" in err ? String(err.stderr) : undefined;
    throw new ComposeExecError(
      `docker compose down failed: ${err instanceof Error ? err.message : String(err)}`,
      stderr,
    );
  }
}

/** Compose logs warnings, such as for an unset variable, ahead of the error itself. */
function withoutWarnings(stderr: string): string {
  const lines = stderr.split("\n").filter((line) => !/^time=.* level=warning /.test(line));
  return lines.join("\n").trim();
}

/**
 * Asks Compose whether it can read a Compose file, without starting anything. The file
 * is checked under a temporary name, so the one a running workspace uses isn't touched.
 */
export async function checkComposeYaml(
  yaml: string,
  { projectName, workspaceDir }: { projectName: string; workspaceDir: string },
  exec: ExecFn = defaultExec,
): Promise<void> {
  const file = join(".lo1", `compose.check-${randomUUID()}.yaml`);
  const path = join(workspaceDir, file);
  const args = [...buildBaseArgs({ projectName, fileArgs: [file] }), "config", "-q"];

  await mkdir(join(workspaceDir, ".lo1"), { recursive: true });
  await writeFile(path, yaml, "utf-8");
  try {
    await exec("docker", args, { cwd: workspaceDir });
  } catch (err) {
    const output = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    const stderr = withoutWarnings(output);
    const reason = stderr || (err instanceof Error ? err.message : String(err));
    throw new ComposeExecError(`docker compose config failed: ${reason}`, stderr || undefined);
  } finally {
    await rm(path, { force: true });
  }
}

export async function composePs(
  options: ComposeExecOptions,
  exec: ExecFn = defaultExec,
): Promise<ComposeServiceStatus[]> {
  debug("composePs: project=%s", options.projectName);
  const args = [...buildBaseArgs(options), "ps", "-a", "--format", "json"];

  let result: { stdout: string };
  try {
    result = await exec("docker", args, { cwd: options.cwd });
  } catch (err) {
    const stderr = err instanceof Error && "stderr" in err ? String(err.stderr) : undefined;
    throw new ComposeExecError(
      `docker compose ps failed: ${err instanceof Error ? err.message : String(err)}`,
      stderr,
    );
  }

  const stdout = result.stdout.trim();
  if (!stdout) return [];

  return stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ComposeServiceStatus);
}

/**
 * Removes the volumes that Compose created for a project, and returns their names. `compose down`
 * can't always do this: it needs the project's files, which may have changed since.
 * External volumes stay, as Compose only labels its own.
 */
export async function removeComposeVolumes(
  projectName: string,
  exec: ExecFn = defaultExec,
): Promise<string[]> {
  const label = `label=com.docker.compose.project=${projectName}`;
  try {
    const { stdout } = await exec("docker", ["volume", "ls", "-q", "--filter", label]);
    const volumes = stdout.split("\n").filter(Boolean);
    if (volumes.length > 0) await exec("docker", ["volume", "rm", ...volumes]);
    return volumes;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ComposeExecError(`Removing the workspace's volumes failed: ${message}`);
  }
}

/**
 * Removes the workspace network if it is still there. lo1 0.5 could create it
 * itself, and `compose down` leaves it behind when the project has no services.
 */
export async function removeComposeNetwork(
  projectName: string,
  networkKey: string,
  exec: ExecFn = defaultExec,
): Promise<void> {
  try {
    await exec("docker", ["network", "rm", `${projectName}_${networkKey}`]);
  } catch {
    // Already removed by compose down, or never created.
  }
}
