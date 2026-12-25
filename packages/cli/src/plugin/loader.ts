import { resolve } from "node:path";
import type { Plugin, PluginContext, PluginFactory } from "@lo1/sdk";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";

const debug = createLog("plugin");

const SUPPORTED_API = 1;

const PLUGIN_MEMBERS: Record<keyof Plugin, true> = {
  api: true,
  config: true,
  plan: true,
  beforeStart: true,
  prepare: true,
  actions: true,
  watch: true,
};

export class PluginError extends Lo1Error {
  constructor(message: string) {
    super(message, "PluginError");
    this.name = "PluginError";
  }
}

export type ImportFn = (specifier: string) => Promise<{ default?: unknown }>;

const defaultImport: ImportFn = (specifier) => import(specifier);

export function resolveSpecifier(specifier: string, workspaceDir: string): string {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return resolve(workspaceDir, specifier);
  }
  return specifier;
}

export async function loadPlugin(
  specifier: string,
  context: PluginContext,
  importFn: ImportFn = defaultImport,
): Promise<Plugin> {
  const resolved = resolveSpecifier(specifier, context.workspaceDir);
  debug("loadPlugin: specifier=%s resolved=%s", specifier, resolved);

  let mod: { default?: unknown };
  try {
    mod = await importFn(resolved);
  } catch (err) {
    throw new PluginError(
      `Failed to import plugin "${specifier}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (mod.default === undefined || mod.default === null) {
    throw new PluginError(`Plugin "${specifier}" has no default export`);
  }

  if (typeof mod.default !== "function") {
    throw new PluginError(
      `Plugin "${specifier}" default export is not a function (got ${typeof mod.default})`,
    );
  }

  const factory = mod.default as PluginFactory;
  const plugin = await factory(context);

  assertSupportedApi(plugin, specifier);
  if (typeof plugin.plan !== "function") {
    throw new PluginError(`Plugin "${specifier}" has no plan() function`);
  }
  assertKnownMembers(plugin, specifier);
  debug("loadPlugin: loaded %s", specifier);
  return plugin;
}

function assertSupportedApi(plugin: unknown, specifier: string): void {
  if (typeof plugin !== "object" || plugin === null) {
    throw new PluginError(`Plugin "${specifier}" factory did not return a plugin`);
  }
  const api = "api" in plugin ? plugin.api : undefined;
  if (api === SUPPORTED_API) return;

  if (typeof api === "number" && api > SUPPORTED_API) {
    throw new PluginError(
      `Plugin "${specifier}" uses plugin API ${api}, and this version of lo1 supports API ` +
        `${SUPPORTED_API}. Update lo1, or use an older version of the plugin.`,
    );
  }

  const found =
    api === undefined ? "doesn't say which plugin API it uses" : `uses plugin API ${String(api)}`;
  throw new PluginError(
    `Plugin "${specifier}" ${found}, and this version of lo1 supports API ${SUPPORTED_API}. ` +
      `Update the plugin, or see https://lo1.dev/docs/plugins to update its code.`,
  );
}

/** What a module's exports carry besides the plugin, when a factory returns a whole module. */
const MODULE_MEMBERS = new Set(["__esModule", "default", "module.exports"]);

/** Members added to the API later are optional, so ignoring one would hide a missing feature. */
function assertKnownMembers(plugin: Plugin, specifier: string): void {
  const unknown = listMembers(plugin).filter(
    (name) => !Object.hasOwn(PLUGIN_MEMBERS, name) && !MODULE_MEMBERS.has(name),
  );
  if (unknown.length === 0) return;

  throw new PluginError(
    `Plugin "${specifier}" has members this version of lo1 doesn't know: ${unknown.join(", ")}. ` +
      `Update lo1, or use an older version of the plugin. If it's your own plugin, check their ` +
      `spelling, and keep its own state in the factory function.`,
  );
}

/** The names of an object's members, with those a class instance inherits. */
function listMembers(value: object): string[] {
  const names = new Set<string>();
  let current: object | null = value;
  while (current && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) names.add(name);
    current = Object.getPrototypeOf(current);
  }
  names.delete("constructor");
  return [...names];
}

export async function loadPlugins(
  declarations: Record<string, string>,
  context: PluginContext,
  importFn: ImportFn = defaultImport,
): Promise<Map<string, Plugin>> {
  debug("loadPlugins: %d declared", Object.keys(declarations).length);
  const plugins = new Map<string, Plugin>();

  for (const [type, specifier] of Object.entries(declarations)) {
    plugins.set(type, await loadPlugin(specifier, context, importFn));
  }

  return plugins;
}
