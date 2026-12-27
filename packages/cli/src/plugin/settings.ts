import type { Plugin, ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { ConfigError, formatIssues, type ConfigIssue } from "../config/loader";
import { createLog } from "../debug";
import { describeImportError, getMessage, importLatestFile } from "./import";

const debug = createLog("plugin:settings");

type Settings = ServiceConfig["plugin"];
type Result = { settings: Settings } | { issues: ConfigIssue[] };

/**
 * Replaces services' `plugin` settings with what their plugins should get: read from
 * a module when they're a path, then checked by the plugin's schema, which can fill in
 * defaults. Reports every problem at once.
 */
export async function resolvePluginSettings(
  config: WorkspaceConfig,
  plugins: Map<string, Plugin>,
  workspaceDir: string,
  names = Object.keys(config.services),
): Promise<WorkspaceConfig> {
  const services = { ...config.services };
  const issues: ConfigIssue[] = [];

  for (const name of names) {
    const service = config.services[name];
    const plugin = plugins.get(service.type);
    if (!plugin || service.mode === "skip") continue;

    debug("checking the settings of %s", name);
    const result = await resolveSettings(name, service, plugin, workspaceDir);
    if ("issues" in result) issues.push(...result.issues);
    else services[name] = { ...service, plugin: result.settings };
  }

  if (issues.length > 0) {
    throw new ConfigError(`Invalid plugin settings:\n${formatIssues(issues)}`);
  }
  return { ...config, services };
}

async function resolveSettings(
  name: string,
  { type, plugin: declared }: ServiceConfig,
  plugin: Plugin,
  workspaceDir: string,
): Promise<Result> {
  const path = ["services", name, "plugin"];
  let settings: Record<string, unknown>;
  try {
    settings =
      typeof declared === "string" ? await readModule(declared, workspaceDir) : (declared ?? {});
  } catch (err) {
    const message = `Couldn't read ${String(declared)}: ${describeImportError(err)}`;
    return { issues: [{ path, message }] };
  }

  try {
    return await validateSettings(path, settings, plugin);
  } catch (err) {
    const message = `The "${type}" plugin couldn't check these settings: ${getMessage(err)}`;
    return { issues: [{ path, message }] };
  }
}

async function readModule(file: string, workspaceDir: string): Promise<Record<string, unknown>> {
  const { default: exported } = await importLatestFile(file, workspaceDir);
  if (exported === undefined) throw new Error("it has no default export");

  const settings: unknown = typeof exported === "function" ? await exported() : exported;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error("its default export has to be an object, or a function that returns one");
  }
  return settings as Record<string, unknown>;
}

async function validateSettings(
  path: string[],
  settings: Record<string, unknown>,
  plugin: Plugin,
): Promise<Result> {
  if (!plugin.config) return { settings };

  const result = await plugin.config["~standard"].validate(settings);
  // A schema can return anything. Only the plugin it belongs to reads the result.
  if (!result.issues) return { settings: result.value as Settings };
  if (result.issues.length === 0) {
    return { issues: [{ path, message: "The plugin refused these settings without a reason" }] };
  }

  return {
    issues: result.issues.map((issue) => ({
      path: [...path, ...(issue.path ?? []).map(getKey)],
      message: issue.message,
    })),
  };
}

/** A Standard Schema path has either keys or objects that hold them. */
function getKey(segment: PropertyKey | { key: PropertyKey }): PropertyKey {
  return typeof segment === "object" ? segment.key : segment;
}
