import { existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { readState } from "../../orchestrator/state";
import { removeInfrastructure, stopWorkspace } from "../../orchestrator/stop";
import { createEventFormatter } from "../../output/format";
import type { OrchestratorEvent } from "../../orchestrator/types";
import { reportStrayFailures } from "../stray-failures";
import { acquireLockToStop } from "../teardown";

type DownOptions = {
  workspaceDir: string;
  clean: boolean;
  onEvent: (event: OrchestratorEvent) => void;
};

/**
 * Stops the workspace. A `lo1 up` that's still starting, or a restart, is told to stop first,
 * so that it doesn't bring up anything else.
 */
export async function stopEverything({ workspaceDir, clean, onEvent }: DownOptions): Promise<void> {
  // Every lo1 command that starts something creates this first, so there's nothing to wait for.
  if (!existsSync(join(workspaceDir, ".lo1"))) {
    return stopWorkspace({ workspaceDir, clean, onEvent });
  }

  // Another command can stop this, and remove it from the state file, before this has the lock.
  let lastState = await readState(workspaceDir);
  let hasWaited = false;
  const onWaiting = (phase: string) => {
    hasWaited = true;
    onEvent({ kind: "phase", phase });
  };

  const lock = await acquireLockToStop(workspaceDir, {
    interrupts: ["up", "restart"],
    onWaiting,
    whileWaiting: async () => {
      lastState = (await readState(workspaceDir)) ?? lastState;
    },
  });

  try {
    // A cancelled `lo1 up` may not have got as far as its state, but an earlier run can have
    // left volumes.
    const wasRunning = lastState !== null || (hasWaited && !clean);
    if (!wasRunning || (await readState(workspaceDir))) {
      return await stopWorkspace({ workspaceDir, clean, onEvent });
    }

    // The other command has stopped everything, but it won't have been asked to remove volumes.
    if (clean && lastState) {
      onEvent({ kind: "phase", phase: "Removing infrastructure (volumes + orphans)" });
      await removeInfrastructure(lastState, { clean });
    }

    onEvent({ kind: "phase", phase: "Stopped" });
  } finally {
    await lock.release();
  }
}

export const downCommand = new Command("down")
  .description("Stop all services and infrastructure")
  .option("--clean", "Remove volumes and orphan containers")
  .action(async (options) => {
    const formatEvent = createEventFormatter();
    const onEvent = (event: OrchestratorEvent) => {
      const msg = formatEvent(event);
      if (msg) process.stdout.write(msg.trimEnd() + "\n");
    };

    reportStrayFailures(onEvent);

    await stopEverything({ workspaceDir: process.cwd(), clean: options.clean === true, onEvent });
  });
