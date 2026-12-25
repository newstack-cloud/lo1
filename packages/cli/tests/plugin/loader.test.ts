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

  it("should refuse a plugin that doesn't declare an API version, saying what to do", async () => {
    const importFn = makeImportFn(() => ({ name: "old", contributeCompose: () => {} }));

    const load = loadPlugin("@acme/old", context, importFn);

    await expect(load).rejects.toThrow(PluginError);
    await expect(load).rejects.toThrow(/"@acme\/old" doesn't say which plugin API.*Update the plugin/);
  });

  it("should refuse a plugin written for a newer API version", async () => {
    const importFn = makeImportFn(() => ({ ...makePlugin(), api: 2 }));

    await expect(loadPlugin("@acme/new", context, importFn)).rejects.toThrow(
      /uses plugin API 2, and this version of lo1 supports API 1\. Update lo1/,
    );
  });

  it("should tell the user to update a plugin whose API version isn't one lo1 knows", async () => {
    const importFn = makeImportFn(() => ({ ...makePlugin(), api: "1" }));

    await expect(loadPlugin("@acme/odd", context, importFn)).rejects.toThrow(/Update the plugin/);
  });

  it("should refuse a plugin with no plan function", async () => {
    const importFn = makeImportFn(() => ({ api: 1 }));

    await expect(loadPlugin("@acme/bad", context, importFn)).rejects.toThrow(
      /"@acme\/bad" has no plan\(\) function/,
    );
  });

  it("should refuse a plugin with members it doesn't know, naming them", async () => {
    const importFn = makeImportFn(() => ({ ...makePlugin(), teardown: () => {}, extra: 1 }));

    const load = loadPlugin("@acme/new", context, importFn);

    await expect(load).rejects.toThrow(PluginError);
    await expect(load).rejects.toThrow(/doesn't know: teardown, extra\. Update lo1/);
  });

  it("should accept a plugin written as a class, and refuse its unknown methods", async () => {
    class Known {
      api = 1;
      plan() {}
      watch() {}
    }
    class Unknown extends Known {
      teardown() {}
    }

    const known = await loadPlugin("@acme/class", context, makeImportFn(() => new Known()));

    expect(known).toBeInstanceOf(Known);
    await expect(
      loadPlugin("@acme/class", context, makeImportFn(() => new Unknown())),
    ).rejects.toThrow(/doesn't know: teardown\./);
  });

  it("should accept a module's exports as the plugin", async () => {
    const compiled = { ...makePlugin(), default: () => {}, "module.exports": {} };
    Object.defineProperty(compiled, "__esModule", { value: true });

    expect(await loadPlugin("@acme/cjs", context, makeImportFn(() => compiled))).toBe(compiled);
  });

  it("should accept a plugin that uses every member of the API", async () => {
    const plugin: Required<Plugin> = {
      ...makePlugin(),
      config: { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } },
      beforeStart: async () => {},
      prepare: async () => {},
      actions: {},
      watch: async function* () {},
    };

    expect(await loadPlugin("@acme/full", context, makeImportFn(() => plugin))).toBe(plugin);
  });

  it("should refuse a factory that returns nothing", async () => {
    const importFn = makeImportFn(() => undefined);

    await expect(loadPlugin("@acme/bad", context, importFn)).rejects.toThrow(
      /did not return a plugin/,
    );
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
