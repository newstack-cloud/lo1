import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLog } from "../debug";
import { replaceFile } from "../files";

const debug = createLog("plugin:import");

export type ImportedModule = { default?: unknown };

/** Thrown when a package is in neither the workspace's `node_modules` nor lo1's. */
export class PackageNotFoundError extends Error {
  constructor(public readonly packageName: string) {
    super(`"${packageName}" isn't installed`);
    this.name = "PackageNotFoundError";
  }
}

export function isPath(specifier: string): boolean {
  return specifier.startsWith(".") || isAbsolute(specifier);
}

/** Imports a module by its path, relative to the workspace. */
export function importFile(path: string, workspaceDir: string): Promise<ImportedModule> {
  // Windows paths have to be URLs to be imported.
  return import(pathToFileURL(resolve(workspaceDir, path)).href);
}

/**
 * Imports a file as it is now. Node keeps the first version of a module that it imports, but
 * treats an address with another query as another module. A CommonJS file, and whatever the file
 * imports itself, still stay as they were first imported. So does everything in Bun.
 */
export async function importLatestFile(
  path: string,
  workspaceDir: string,
): Promise<ImportedModule> {
  const file = resolve(workspaceDir, path);
  const content = await readFile(file).catch(() => undefined);
  // The import gives a better error for a file that can't be read.
  if (content === undefined) return importFile(path, workspaceDir);
  const version = createHash("sha256").update(content).digest("hex");
  return import(`${pathToFileURL(file).href}?${VERSION_QUERY}=${version}`);
}

const VERSION_QUERY = "lo1-version";

/**
 * Imports a package from the workspace's `node_modules`, or failing that from the
 * one lo1 is installed in, which for a global lo1 is the global one.
 */
export async function importPackage(
  specifier: string,
  workspaceDir: string,
): Promise<ImportedModule> {
  // Looks before importing, because Bun can download and run a package that's missing.
  const packageName = getPackageName(specifier);
  if (isInstalled(packageName, await realpath(workspaceDir))) {
    const importFromWorkspace = await createWorkspaceImport(workspaceDir);
    return importFromWorkspace(specifier);
  }

  debug("%s isn't in the workspace; trying lo1's own install", packageName);
  if (isInstalled(packageName, dirname(fileURLToPath(import.meta.url)))) return import(specifier);
  throw new PackageNotFoundError(packageName);
}

/** Whether a package is in the `node_modules` of a folder or one of its parents. */
function isInstalled(packageName: string, dir: string): boolean {
  if (existsSync(join(dir, "node_modules", packageName))) return true;
  const parent = dirname(dir);
  return parent !== dir && isInstalled(packageName, parent);
}

const IMPORTER = `// Written by lo1, to load plugins from this workspace's node_modules.
export default (specifier) => import(specifier);
`;

/**
 * Node looks for a package from the file that imports it, so this imports from a
 * file in the workspace. `createRequire` can't find a package whose only entry is
 * for `import`, and Node's `import.meta.resolve` ignores the folder it's given.
 */
async function createWorkspaceImport(
  workspaceDir: string,
): Promise<(specifier: string) => Promise<ImportedModule>> {
  const file = join(resolve(workspaceDir), ".lo1", "import.mjs");
  const current = await readFile(file, "utf-8").catch(() => undefined);
  if (current !== IMPORTER) {
    await replaceFile(file, IMPORTER);
  }
  const importer = await importFile(file, workspaceDir);
  return importer.default as (specifier: string) => Promise<ImportedModule>;
}

/** `@scope/name/file` is in the package `@scope/name`. */
function getPackageName(specifier: string): string {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

/** An import's error, with where it is and what to change when Node can't run the TypeScript. */
export function describeImportError(err: unknown): string {
  const location = getLocation(err);
  const message = location ? `${getMessage(err)} (${location})` : getMessage(err);
  const hint = explainTypeScriptFailure(err);
  return hint ? `${message}. ${hint}` : message;
}

/** Node gives a syntax error's file and line, when it does, only at the top of the stack. */
function getLocation(err: unknown): string | undefined {
  if (!(err instanceof SyntaxError)) return undefined;
  const location = /^(?:file:\/\/)?(\S.*:\d+)\r?\n/.exec(err.stack ?? "")?.[1];
  return location?.replace(new RegExp(String.raw`\?${VERSION_QUERY}=[\da-f]+`), "");
}

function explainTypeScriptFailure(err: unknown): string | undefined {
  const message = getMessage(err);
  switch (getCode(err)) {
    case "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX":
      return (
        "Node runs TypeScript by removing its types, so it can't run syntax that has to be " +
        "compiled, such as enums. Use syntax that's still JavaScript once the types are gone"
      );
    case "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING":
      return "Node doesn't run TypeScript from node_modules, so a package has to be built to JavaScript";
    case "ERR_MODULE_NOT_FOUND":
      return explainMissingImport(message);
  }
  return err instanceof SyntaxError ? explainSyntaxError(message, getLocation(err)) : undefined;
}

function explainSyntaxError(message: string, location?: string): string | undefined {
  if (message.includes("does not provide an export named")) {
    return "If that's a type, import it with `import type`";
  }
  // In an ES module, these have another cause, such as a missing brace, and no location.
  const isModuleSyntax = /Unexpected token 'export'|Cannot use import statement/.test(message);
  if (isModuleSyntax && location && !/\.c[jt]s:\d+$/.test(location)) {
    return (
      'The nearest package.json makes this file CommonJS. Set its "type" to "module", or give ' +
      "the file the extension .mts or .mjs"
    );
  }
  return undefined;
}

function explainMissingImport(message: string): string | undefined {
  if (message.includes("'@lo1/sdk'")) {
    return (
      "If you only use its types, import them with `import type`. Otherwise, install it where " +
      "that file can find it"
    );
  }
  const file = /Cannot find module '([^']+)' imported from/.exec(message)?.[1];
  if (!file) return undefined;
  const written = [`${file}.ts`, file.replace(/\.js$/, ".ts")].find((path) => existsSync(path));
  return written && `Give the file's own extension, as in "${basename(written)}"`;
}

function getCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

export function getMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
