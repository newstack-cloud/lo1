import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PluginService, WorkspaceConfig } from "@lo1/sdk";

/**
 * Describes a service to the plugin that provides its type. Its settings are passed
 * on as they are, so give it a config from `resolvePluginSettings`.
 */
export function toPluginService(
  name: string,
  config: WorkspaceConfig,
  workspaceDir: string,
): PluginService {
  const service = config.services[name];
  const dir = resolve(workspaceDir);
  const seedDir = join(dir, "seed", name);
  return {
    name,
    path: resolve(dir, service.path),
    port: service.port,
    hostPort: service.hostPort,
    config: service.plugin ?? {},
    ...(isDirectory(seedDir) && { seedDir }),
    workspace: { name: config.name, dir },
  };
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}
