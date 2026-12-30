import { spawn, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { inheritedEnv } from "../config/env";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { lockVariables } from "../orchestrator/lock";
import { followLines } from "../output/line-buffer";
import { stopCommand } from "../runner/process-tree";

const debug = createLog("hooks");

export class HookError extends Lo1Error {
  constructor(
    message: string,
    public readonly hookName: string,
    public readonly exitCode: number | null,
  ) {
    super(message, "HookError", { hook: hookName, exitCode });
    this.name = "HookError";
  }
}

export type HookOutput = { stream: "stdout" | "stderr"; text: string };
export type HookResult = { exitCode: number; hookName: string };

export type SpawnFn = (
  cmd: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => ChildProcess;

function defaultSpawn(
  cmd: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
): ChildProcess {
  return spawn(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function getShellArgs(command: string): { cmd: string; args: string[] } {
  if (platform() === "win32") {
    return { cmd: "cmd.exe", args: ["/c", command] };
  }
  return { cmd: "sh", args: ["-c", command] };
}

export async function executeHook(
  hookName: string,
  command: string,
  options: {
    cwd: string;
    env: Record<string, string>;
    /** Variables the hook mustn't get, even when lo1's own environment has them. */
    omit?: string[];
    signal?: AbortSignal;
    onOutput?: (output: HookOutput) => void;
  },
  spawnFn: SpawnFn = defaultSpawn,
): Promise<HookResult> {
  debug("executeHook: name=%s command=%s cwd=%s", hookName, command, options.cwd);
  const { signal } = options;
  const describeInterrupt = () =>
    new HookError(`Hook "${hookName}" was interrupted`, hookName, null);
  if (signal?.aborted) throw describeInterrupt();

  const { cmd, args } = getShellArgs(command);
  const mergedEnv = { ...inheritedEnv(options.omit), ...options.env, ...lockVariables() };

  const child = spawnFn(cmd, args, {
    cwd: options.cwd,
    env: mergedEnv,
  });

  const onOutput = options.onOutput;
  if (onOutput && child.stdout)
    followLines(child.stdout, (text) => onOutput({ stream: "stdout", text }));
  if (onOutput && child.stderr)
    followLines(child.stderr, (text) => onOutput({ stream: "stderr", text }));

  return new Promise<HookResult>((resolve, reject) => {
    // Waits for what the hook ran to stop, so that it can't undo what lo1 does next, such as a
    // `lo1 restart` starting a service again.
    const interrupt = async () => {
      if (child.pid !== undefined && child.exitCode === null) await stopCommand(child.pid);
      reject(describeInterrupt());
    };
    const onAbort = () => void interrupt();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      reject(new HookError(`Hook "${hookName}" failed to start: ${err.message}`, hookName, null));
    });

    child.on("close", (code) => {
      debug("executeHook: name=%s exit=%d", hookName, code);
      if (signal?.aborted) return;
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve({ exitCode: 0, hookName });
      } else {
        reject(new HookError(`Hook "${hookName}" exited with code ${code}`, hookName, code));
      }
    });
  });
}
