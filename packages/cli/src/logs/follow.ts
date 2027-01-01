import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { platform } from "node:os";
import { join } from "node:path";
import { readState as defaultReadState } from "../orchestrator/state";
import { followLines } from "../output/line-buffer";
import {
  composeLogs as defaultComposeLogs,
  composePs as defaultComposePs,
  type ComposeExecOptions,
  type ComposeServiceStatus,
} from "../runner/compose";
import { logDir } from "./writer";

const TAIL_LINES = 50;

type LogProject = Pick<ComposeExecOptions, "projectName" | "fileArgs" | "cwd">;

/**
 * Where to read each log from. A container that still exists is read from Docker: lo1 only
 * writes its output to a file while `lo1 up` is running, so `lo1 up -d` leaves the rest out.
 * Anything else has a file, including a container that was removed when the workspace stopped.
 */
export type LogSources = { files: string[]; containers: string[]; project?: LogProject };

export type LogDeps = {
  readState: typeof defaultReadState;
  composePs: typeof defaultComposePs;
  composeLogs: typeof defaultComposeLogs;
  tailFile: typeof defaultTailFile;
};

const defaultDeps: LogDeps = {
  readState: defaultReadState,
  composePs: defaultComposePs,
  composeLogs: defaultComposeLogs,
  tailFile: defaultTailFile,
};

export async function findLogSources(
  workspaceDir: string,
  deps: Pick<LogDeps, "readState" | "composePs"> = defaultDeps,
): Promise<LogSources> {
  const [files, { statuses, project }] = await Promise.all([
    listLogFiles(workspaceDir),
    findContainers(workspaceDir, deps),
  ]);
  const containers = [...new Set(statuses.map(({ Service }) => Service))];
  // One with a `container_name` has its file under that name.
  const inDocker = new Set([...containers, ...statuses.map(({ Name }) => Name)]);
  return { files: files.filter((name) => !inDocker.has(name)), containers, project };
}

export function listLogNames({ files, containers }: LogSources): string[] {
  return [...files, ...containers].sort((a, b) => a.localeCompare(b));
}

/**
 * Prints the latest lines of the logs called `names`, then new ones until `signal` is aborted. It
 * can end sooner if they're all containers' and the containers stop.
 */
export async function followLogs(
  names: string[],
  { files, containers, project }: LogSources,
  { workspaceDir, signal, print }: FollowOptions,
  deps: Pick<LogDeps, "composeLogs" | "tailFile"> = defaultDeps,
): Promise<void> {
  const following: Promise<void>[] = [];
  for (const name of files.filter((file) => names.includes(file))) {
    const path = join(logDir(workspaceDir), `${name}.log`);
    following.push(deps.tailFile(path, (line) => print(`[${name}] ${line}`), signal));
  }

  const services = containers.filter((container) => names.includes(container));
  if (project && services.length > 0) {
    const options = {
      ...project,
      // Compose refuses a name that its file no longer has. Without any, it skips such containers.
      services: services.length === containers.length ? undefined : services,
      signal,
      tail: TAIL_LINES,
      timestamps: true,
    };
    const { ended } = deps.composeLogs(options, ({ service, text }) =>
      print(`[${service}] ${formatTime(text)}`),
    );
    following.push(ended);
  }
  await Promise.all(following);
}

type FollowOptions = {
  workspaceDir: string;
  signal: AbortSignal;
  print: (line: string) => void;
};

/** Puts Docker's time for a line in the format that lo1's log files have, to the millisecond. */
function formatTime(text: string): string {
  return text.replace(/^(\S+T[\d:]+\.\d{3})\d*Z ?/, "[$1Z] ");
}

async function listLogFiles(workspaceDir: string): Promise<string[]> {
  try {
    const entries = await readdir(logDir(workspaceDir));
    return entries.filter((file) => file.endsWith(".log")).map((file) => file.slice(0, -4));
  } catch {
    return [];
  }
}

async function findContainers(
  workspaceDir: string,
  deps: Pick<LogDeps, "readState" | "composePs">,
): Promise<{ statuses: ComposeServiceStatus[]; project?: LogProject }> {
  const state = await deps.readState(workspaceDir);
  if (!state) return { statuses: [] };

  const { projectName, fileArgs } = state;
  const project = { projectName, fileArgs, cwd: workspaceDir };
  try {
    return { statuses: await deps.composePs(project), project };
  } catch {
    // Without Docker, there are still the files.
    return { statuses: [] };
  }
}

function defaultTailFile(
  path: string,
  onLine: (line: string) => void,
  signal: AbortSignal,
): Promise<void> {
  // Absolute paths, so that nothing else on the PATH can run instead.
  const [command, ...args] =
    platform() === "win32"
      ? [
          join(
            process.env.SYSTEMROOT ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          "-Command",
          `Get-Content -Path '${path}' -Wait -Tail ${TAIL_LINES}`,
        ]
      : ["/usr/bin/tail", "-n", String(TAIL_LINES), "-f", path];
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], signal });
  followLines(child.stdout, onLine);

  return new Promise((resolve) => {
    child.on("close", () => resolve());
    // Stopping it is reported as an error too.
    child.on("error", () => resolve());
  });
}
