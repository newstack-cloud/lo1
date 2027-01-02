import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { platform } from "node:os";
import { inheritedEnv } from "../config/env";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { followLines } from "../output/line-buffer";
import { isGroupAlive, stopProcessTree } from "./process-tree";

const debug = createLog("runner:process");

export class ProcessRunnerError extends Lo1Error {
  constructor(message: string) {
    super(message, "ProcessRunnerError");
    this.name = "ProcessRunnerError";
  }
}

export type OutputLine = {
  service: string;
  stream: "stdout" | "stderr";
  text: string;
  timestamp: Date;
  /** Whether it was read back from the service's log, so it mustn't be written there again. */
  isLogged?: boolean;
};

export type ProcessRunnerOptions = {
  serviceName: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** Variables the process mustn't get, even when lo1's own environment has them. */
  omit?: string[];
  onOutput?: (line: OutputLine) => void;
  /**
   * Append stdout and stderr to this file, so that the process can keep running after
   * lo1 exits (`lo1 up --detach`).
   * onOutput is not called in this mode.
   */
  logFile?: string;
};

export type ProcessHandle = {
  serviceName: string;
  readonly pid: number | undefined;
  readonly running: boolean;
  stop(timeoutMs?: number): Promise<number | null>;
  /** Settles once the command has ended and nothing that it started holds its output open. */
  readonly exitPromise: Promise<number | null>;
  /** Settles once the command has ended, even if something that it started is still running. */
  readonly commandExited: Promise<number | null>;
  /** Lets lo1 exit while the process keeps running. Only meaningful with logFile. */
  detach(): void;
};

export type SpawnOptions = {
  cwd: string;
  env: Record<string, string>;
  stdio: StdioOptions;
  detached?: boolean;
  windowsHide?: boolean;
};

export type SpawnFn = (cmd: string, args: string[], options: SpawnOptions) => ChildProcess;

function defaultSpawn(cmd: string, args: string[], options: SpawnOptions): ChildProcess {
  return spawn(cmd, args, options);
}

function spawnDetached(
  spawnFn: SpawnFn,
  cmd: string,
  args: string[],
  options: ProcessRunnerOptions & { logFile: string; env: Record<string, string> },
): ChildProcess {
  const fd = openSync(options.logFile, "a");
  try {
    return spawnFn(cmd, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", fd, fd],
      detached: true,
      windowsHide: true,
    });
  } finally {
    closeSync(fd);
  }
}

function getShellArgs(command: string): { cmd: string; args: string[] } {
  if (platform() === "win32") {
    return { cmd: "cmd.exe", args: ["/c", command] };
  }
  return { cmd: "sh", args: ["-c", command] };
}

function spawnCommand(options: ProcessRunnerOptions, spawnFn: SpawnFn): ChildProcess {
  const { cmd, args } = getShellArgs(options.command);
  const env = { ...inheritedEnv(options.omit), ...options.env };
  if (options.logFile) {
    return spawnDetached(spawnFn, cmd, args, { ...options, logFile: options.logFile, env });
  }

  return spawnFn(cmd, args, {
    cwd: options.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    // Its own process group, so that lo1 can stop everything the command starts. It also
    // keeps Ctrl+C for lo1, which runs preStop hooks before it stops anything. Not on
    // Windows, where this would open a console window, so Ctrl+C still reaches services.
    detached: platform() !== "win32",
  });
}

function forwardOutput(child: ChildProcess, options: ProcessRunnerOptions): void {
  const { onOutput, serviceName: service } = options;
  if (!onOutput) return;

  for (const stream of ["stdout", "stderr"] as const) {
    const source = child[stream];
    if (!source) continue;
    followLines(source, (text) => onOutput({ service, stream, text, timestamp: new Date() }));
  }
}

const DEFAULT_STOP_TIMEOUT = 5000;
const EXIT_WAIT_MS = 500;

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([promise.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

/** Leaves a moment for the command's last output to arrive, which can be why it failed. */
function waitForCommand(
  child: ChildProcess,
  closed: Promise<number | null>,
): Promise<number | null> {
  return new Promise((resolve) => {
    child.on("exit", (code) => {
      void settlesWithin(closed, EXIT_WAIT_MS).then(() => resolve(code));
    });
    // There's no "exit" for a command that couldn't run.
    void closed.then(resolve);
  });
}

export function startProcess(
  options: ProcessRunnerOptions,
  spawnFn: SpawnFn = defaultSpawn,
): ProcessHandle {
  // Not the command, which can have a password from a reference in it.
  debug("startProcess: cwd=%s", options.cwd);
  const child = spawnCommand(options, spawnFn);
  debug("startProcess: pid=%d detached=%s", child.pid, options.logFile !== undefined);
  forwardOutput(child, options);

  let isRunning = true;
  let hasLeftovers = false;
  /**
   * Whether the command, or anything it left in its group, is running. Once the group is gone
   * it isn't looked for again, as something else could have its id by then.
   */
  const isAnythingRunning = () => {
    hasLeftovers &&= child.pid !== undefined && isGroupAlive(child.pid);
    return isRunning || hasLeftovers;
  };

  const exitPromise = new Promise<number | null>((resolve) => {
    child.on("error", () => {
      isRunning = false;
      resolve(null);
    });

    child.on("close", (code) => {
      debug("process closed: pid=%d exit=%d", child.pid, code);
      isRunning = false;
      hasLeftovers = platform() !== "win32";
      isAnythingRunning();
      resolve(code);
    });
  });

  const stop = async (timeoutMs = DEFAULT_STOP_TIMEOUT): Promise<number | null> => {
    if (!isAnythingRunning() || child.pid === undefined) return exitPromise;

    await stopProcessTree(child.pid, timeoutMs);
    if (await settlesWithin(exitPromise, EXIT_WAIT_MS)) return exitPromise;

    // Something that left the group can still hold the output open, which delays "close".
    child.stdout?.destroy();
    child.stderr?.destroy();
    // What lo1 isn't allowed to stop, such as a command run with sudo, never exits.
    return (await settlesWithin(exitPromise, EXIT_WAIT_MS)) ? exitPromise : null;
  };

  return {
    serviceName: options.serviceName,
    get pid() {
      return child.pid;
    },
    get running() {
      return isAnythingRunning();
    },
    stop,
    exitPromise,
    commandExited: waitForCommand(child, exitPromise),
    detach: () => child.unref(),
  };
}
