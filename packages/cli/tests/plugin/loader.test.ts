import { describe, it, expect, mock } from "bun:test";
import {
  resolveSpecifier,
  loadPlugin,
  loadPlugins,
  PluginError,
  type ImportFn,
} from "../../src/plugin/loader";
import type { Plugin, PluginContext } from "@lo1/sdk";

const context: PluginContext = {
  workspaceDir: "/workspace",
  workspaceName: "test-project",
  logger: {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  },
};

const makePlugin = (): Plugin => ({
  api: 1,
  plan: () => ({ run: { kind: "process", command: "run" } }),
});

const makeImportFn = (factory: unknown): ImportFn =>
  mock<ImportFn>(() => Promise.resolve({ default: factory }));

describe("resolveSpecifier", () => {
  it("should resolve relative path with workspaceDir", () => {
    const result = resolveSpecifier("./plugins/custom", "/workspace");

    expect(result).toBe("/workspace/plugins/custom");
  });

  it("should resolve dot-dot relative path with workspaceDir", () => {
    const result = resolveSpecifier("../shared/plugin", "/workspace/project");

    expect(result).toBe("/workspace/shared/plugin");
  });

  it("should pass npm package specifiers through unchanged", () => {
    expect(resolveSpecifier("@acme/lo1-plugin-custom", "/workspace")).toBe("@acme/lo1-plugin-custom");
  });

  it("should resolve absolute paths unchanged", () => {
    expect(resolveSpecifier("/absolute/path/plugin", "/workspace")).toBe("/absolute/path/plugin");
  });
});

describe("loadPlugin", () => {
  it("should call factory with correct PluginContext", async () => {
    const factory = mock(() => makePlugin());
    const importFn = makeImportFn(factory);

    await loadPlugin("@lo1/test-plugin", context, importFn);

    expect(factory).toHaveBeenCalledWith(context);
  });

  it("should return Plugin from factory", async () => {
    const plugin = makePlugin();
    const importFn = makeImportFn(() => plugin);

    const result = await loadPlugin("@lo1/test-plugin", context, importFn);

    expect(result).toBe(plugin);
  });

  it("should throw PluginError on import failure", async () => {
    const importFn = mock<ImportFn>(() => Promise.reject(new Error("module not found")));

    await expect(loadPlugin("@lo1/missing", context, importFn)).rejects.toThrow(PluginError);
    await expect(loadPlugin("@lo1/missing", context, importFn)).rejects.toThrow(/Failed to import/);
  });

  it("should throw PluginError when no default export", async () => {
    const importFn = mock<ImportFn>(() => Promise.resolve({ default: undefined }));

    await expect(loadPlugin("@lo1/bad", context, importFn)).rejects.toThrow(PluginError);
    await expect(loadPlugin("@lo1/bad", context, importFn)).rejects.toThrow(/no default export/);
  });

  it("should throw PluginError when default export is not a function", async () => {
    const importFn = mock<ImportFn>(() => Promise.resolve({ default: "not-a-function" }));

    await expect(loadPlugin("@lo1/bad", context, importFn)).rejects.toThrow(PluginError);
    await expect(loadPlugin("@lo1/bad", context, importFn)).rejects.toThrow(/not a function/);
  });
});

describe("loadPlugins", () => {
  it("should key each plugin by the type it is declared under", async () => {
    const plugins: Record<string, Plugin> = { "@acme/a": makePlugin(), "@acme/b": makePlugin() };
    const importFn = mock<ImportFn>((specifier) =>
      Promise.resolve({ default: () => plugins[specifier] }),
    );

    const result = await loadPlugins({ alpha: "@acme/a", beta: "@acme/b" }, context, importFn);

    expect([...result.keys()]).toEqual(["alpha", "beta"]);
    expect(result.get("alpha")).toBe(plugins["@acme/a"]);
    expect(result.get("beta")).toBe(plugins["@acme/b"]);
  });
});
