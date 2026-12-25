import type { Plugin, PluginContext, PluginFactory } from "@lo1/sdk";
import { createLog } from "../debug";
import { Lo1Error } from "../errors";
import { BUILTIN_TYPES } from "../orchestrator/service";
import {
  describeImportError,
  getMessage,
  importFile,
  importPackage,
  isPath,
  PackageNotFoundError,
  type ImportedModule,
} from "./import";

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
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message, "PluginError");
    this.name = "PluginError";
  }
}

export type ImportFn = (specifier: string, workspaceDir: string) => Promise<ImportedModule>;

const defaultImport: ImportFn = (specifier, workspaceDir) =>
  isPath(specifier) ? importFile(specifier, workspaceDir) : importPackage(specifier, workspaceDir);

export async function loadPlugin(
  specifier: string,
  context: PluginContext,
  importFn: ImportFn = defaultImport,
): Promise<Plugin> {
  debug("loadPlugin: specifier=%s workspace=%s", specifier, context.workspaceDir);

  let mod: ImportedModule;
  try {
    mod = await importFn(specifier, context.workspaceDir);
  } catch (err) {
    throw new PluginError(describeImportFailure(specifier, err), err);
  }

  if (mod.default === undefined || mod.default === null) {
    throw new PluginError(`Plugin "${specifier}" has no default export`);
  }

  if (typeof mod.default !== "function") {
    throw new PluginError(
      `Plugin "${specifier}" default export is not a function (got ${typeof mod.default})`,
    );
  }

  const plugin = await createPlugin(specifier, mod.default as PluginFactory, context);

  assertSupportedApi(plugin, specifier);
  if (typeof plugin.plan !== "function") {
    throw new PluginError(`Plugin "${specifier}" has no plan() function`);
  }
  assertKnownMembers(plugin, specifier);
  debug("loadPlugin: loaded %s", specifier);
  return plugin;
}

function describeImportFailure(specifier: string, err: unknown): string {
  if (err instanceof PackageNotFoundError) {
    if (/\.[cm]?[jt]s$/.test(specifier)) {
      return `Plugin "${specifier}" isn't installed. If it's a file in the workspace, start its path with "./"`;
    }
    return (
      `Plugin "${specifier}" isn't installed. Install it in the workspace:\n` +
      `  npm install -D ${err.packageName}\n` +
      `or, if the workspace isn't a Node project, globally with the package manager lo1 was ` +
      `installed with, such as:\n` +
      `  npm install -g ${err.packageName}`
    );
  }
  return `Failed to import plugin "${specifier}": ${describeImportError(err)}`;
}

async function createPlugin(
  specifier: string,
  factory: PluginFactory,
  context: PluginContext,
): Promise<Plugin> {
  try {
    return await factory(context);
  } catch (err) {
    throw new PluginError(`Plugin "${specifier}" failed to load: ${getMessage(err)}`, err);
  }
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
    if (BUILTIN_TYPES.has(type)) {
      throw new PluginError(
        `Plugin "${specifier}" is declared for the type "${type}", which is built into lo1. ` +
          `Declare it under another name, and use that name as the type of its services.`,
      );
    }
    plugins.set(type, await loadPlugin(specifier, context, importFn));
  }

  return plugins;
}
