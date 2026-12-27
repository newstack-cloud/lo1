import { appendFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const LOGS_DIR = "logs";

export function logDir(workspaceDir = "."): string {
  return join(workspaceDir, ".lo1", LOGS_DIR);
}

export async function initLogDir(workspaceDir = "."): Promise<void> {
  const dir = logDir(workspaceDir);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

/** Lines still being written, for `flushLogs`. */
const pending = new Set<Promise<void>>();

/** Waits for every line given to `appendLog` so far, which exiting would otherwise cut off. */
export async function flushLogs(): Promise<void> {
  await Promise.allSettled(pending);
}

export async function appendLog(
  workspaceDir: string,
  category: string,
  text: string,
): Promise<void> {
  const ts = new Date().toISOString();
  const file = join(logDir(workspaceDir), `${category}.log`);
  const writing = appendFile(file, `[${ts}] ${text}\n`, "utf-8");
  pending.add(writing);
  try {
    await writing;
  } finally {
    pending.delete(writing);
  }
}
