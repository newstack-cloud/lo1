import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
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
