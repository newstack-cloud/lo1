#!/usr/bin/env node
import { Command } from "commander";
import { Lo1Error } from "../errors";
import { flushLogs } from "../logs/writer";
import { loadWorkspaceEnv } from "../config/env";
import { version } from "../../package.json";
import { initCommand } from "./commands/init";
import { upCommand } from "./commands/up";
import { downCommand } from "./commands/down";
import { statusCommand } from "./commands/status";
import { hostsCommand } from "./commands/hosts";
import { tlsSetupCommand } from "./commands/tls-setup";
import { logsCommand } from "./commands/logs";
import { doctorCommand } from "./commands/doctor";
import { restartCommand } from "./commands/restart";

export const program = new Command();

program
  .name("lo1")
  .description("Multi-service local dev environment")
  .version(version)
  .option("--json", "Output machine-readable JSON")
  .hook("preAction", async () => {
    await loadWorkspaceEnv(process.cwd());
  });

program.addCommand(initCommand);
program.addCommand(upCommand);
program.addCommand(downCommand);
program.addCommand(statusCommand);
program.addCommand(hostsCommand);
program.addCommand(tlsSetupCommand);
program.addCommand(logsCommand);
program.addCommand(doctorCommand);
program.addCommand(restartCommand);

export function formatErrorForOutput(err: unknown, json: boolean): string {
  if (json) {
    const payload =
      err instanceof Lo1Error
        ? err.toJSON()
        : { error: "UnknownError", message: err instanceof Error ? err.message : String(err) };
    return JSON.stringify(payload);
  }
  return err instanceof Error ? err.message : String(err);
}

/** Exits once all output and logs are written: `process.exit()` alone can cut off what's piped. */
export async function exitAfterOutput(): Promise<void> {
  await flushLogs();
  // An empty write's callback runs after everything written before it.
  process.stdout.write("", () => {
    process.stderr.write("", () => process.exit());
  });
}

if (import.meta.main) {
  try {
    await program.parseAsync();
  } catch (err) {
    const json = program.opts().json === true;
    if (json) {
      process.stdout.write(formatErrorForOutput(err, true) + "\n");
    } else {
      console.error(formatErrorForOutput(err, false));
    }
    process.exitCode = 1;
  }

  // A plugin that these load could leave a timer running. Services they started carry on.
  if (["hosts", "doctor", "restart", "down"].includes(program.args[0])) {
    void exitAfterOutput();
  }

  // `up` has finished, but a plugin could have left a timer or a connection open, which would
  // keep lo1 running. `unref` lets lo1 exit sooner when nothing else does.
  if (program.args[0] === "up") setTimeout(() => void exitAfterOutput(), 1000).unref();
}
