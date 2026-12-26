import { Command } from "commander";
import { loadWorkspaceConfig } from "../../config/loader";
import { collectDomains } from "../../proxy/domains";
import { loadPlannedServices } from "../../orchestrator/load";
import { writeEventToStderr } from "../../output/format";
import { generateHostsBlock, applyHosts, removeHosts } from "../../hosts/index";

export const hostsCommand = new Command("hosts")
  .description("Manage /etc/hosts entries for local domains")
  .option("--apply", "Write managed block to /etc/hosts (requires sudo)")
  .option("--remove", "Remove managed block from /etc/hosts (requires sudo)")
  .option("--config <path>", "Path to lo1.yaml config file", "lo1.yaml")
  .action(async (options) => {
    if (options.remove) {
      await removeHosts();
      console.log("Removed lo1 hosts entries.");
      return;
    }

    const config = await loadWorkspaceConfig(options.config);
    // With the proxy off there are no domains, whatever plugins plan.
    const planned =
      config.proxy?.enabled === false
        ? {}
        : await loadPlannedServices(config, process.cwd(), writeEventToStderr);
    const domains = collectDomains(config, planned);

    if (domains.length === 0) {
      console.log("No domains to configure.");
      return;
    }

    const block = generateHostsBlock(domains);

    if (options.apply) {
      await applyHosts(block);
      console.log(`Applied ${domains.length} domain(s) to hosts file.`);
    } else {
      console.log(block);
    }
  });
