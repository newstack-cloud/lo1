import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { COMPOSE_FILE } from "../compose/generate";
import { replaceFile } from "../files";
import { retry } from "../retry";
import type { WorkspaceState } from "./types";

const STATE_FILE = "state.json";

function statePath(workspaceDir = "."): string {
  return join(workspaceDir, ".lo1", STATE_FILE);
}

export async function writeState(state: WorkspaceState, workspaceDir = "."): Promise<void> {
  await replaceFile(statePath(workspaceDir), JSON.stringify(state, null, 2));
}

export async function readState(workspaceDir = "."): Promise<WorkspaceState | null> {
  try {
    const content = await retry(() => readFile(statePath(workspaceDir), "utf-8"), {
      attempts: 5,
      delayMs: 20,
      shouldRetry: isFileBusy,
    });
    return JSON.parse(content) as WorkspaceState;
  } catch {
    return null;
  }
}

/** Windows can't read a file at the moment it's being replaced. */
function isFileBusy(err: unknown): boolean {
  return ["EPERM", "EBUSY", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "");
}

export async function removeState(workspaceDir = "."): Promise<void> {
  try {
    await unlink(statePath(workspaceDir));
  } catch {
    // Ignore if file doesn't exist
  }
}

/**
 * lo1 leaves the Compose file in place when it stops a workspace. If that has gone as well as
 * the state, something else deleted them, and the run is `missing`.
 */
export type RunStatus = "current" | "stopped" | "replaced" | "missing";

/** What has become of a run, which `lo1 down` or another `lo1 up` may have stopped. */
export async function findRunStatus(workspaceDir: string, runId: string): Promise<RunStatus> {
  const state = await readState(workspaceDir);
  if (state) return state.runId === runId ? "current" : "replaced";
  // It's there but couldn't be read, which doesn't mean that anything has stopped the run.
  if (existsSync(statePath(workspaceDir))) return "current";
  return existsSync(join(workspaceDir, ".lo1", COMPOSE_FILE)) ? "stopped" : "missing";
}
