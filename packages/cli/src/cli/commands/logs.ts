import { Command } from "commander";
import { findLogSources, followLogs, listLogNames } from "../../logs/follow";

export const logsCommand = new Command("logs")
  .description("Follow the logs of the most recent lo1 up session")
  .argument("[service]", "Service name to follow (omit for all)")
  .option("--list", "List available logs")
  .action(async (service: string | undefined, options: { list?: boolean }) => {
    const workspaceDir = process.cwd();
    const sources = await findLogSources(workspaceDir);
    const names = listLogNames(sources);

    if (names.length === 0) {
      console.log("No logs found. Run `lo1 up` first.");
      return;
    }

    if (options.list) {
      console.log("Available logs:");
      for (const name of names) console.log(`  ${name}`);
      return;
    }

    if (service && !names.includes(service)) {
      console.error(`No log found for "${service}". Use --list to see available logs.`);
      process.exitCode = 1;
      return;
    }

    const controller = new AbortController();
    process.on("SIGINT", () => controller.abort());
    process.on("SIGTERM", () => controller.abort());

    await followLogs(service ? [service] : names, sources, {
      workspaceDir,
      signal: controller.signal,
      print: (line) => process.stdout.write(`${line}\n`),
    });
  });
