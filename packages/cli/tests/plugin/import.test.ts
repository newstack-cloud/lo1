import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  describeImportError,
  importFile,
  importLatestFile,
  importPackage,
  isPath,
  PackageNotFoundError,
} from "../../src/plugin/import";

const packageJson = (name: string) =>
  JSON.stringify({ name, version: "1.0.0", exports: { ".": { import: "./index.mjs" } } });

const files = {
  "shared.mjs": `export default "shared";`,
  "node_modules/in-parent/package.json": packageJson("in-parent"),
  "node_modules/in-parent/index.mjs": `export default "in-parent";`,
  "shop/plugins/search.ts": `import type { Plugin } from "@lo1/sdk";
    import { image } from "./image.ts";
    export default image as string;`,
  "shop/plugins/image.ts": `export const image: string = "search:1";`,
  "shop/plugins/enum.ts": `enum Kind { A = "a" } export default Kind.A;`,
  "shop/plugins/no-extension.ts": `import { image } from "./image"; export default image;`,
  "shop/plugins/no-type.ts": `import { Plugin } from "@lo1/sdk"; export default {} as Plugin;`,
  "shop/plugins/js-extension.ts": `import { image } from "./image.js"; export default image;`,
  "shop/plugins/imports-invalid.ts": `import "./invalid.ts"; export default 1;`,
  "shop/plugins/invalid.ts": `const a = 1;\nconst = 2;`,
  "shop/plugins/missing-brace.mjs": `function f() {\n  return 1;\n\nexport default f;`,
  "shop/plugins/commonjs.cjs": `export default 1;`,
  "shop/commonjs/package.json": `{ "type": "commonjs" }`,
  "shop/commonjs/exports.ts": `export default 1;`,
  "shop/commonjs/imports.ts": `import { image } from "../plugins/image.ts"; export default image;`,
  "shop/commonjs/module.mts": `export default "module" as string;`,
  "shop/node_modules/no-entry/package.json": packageJson("no-entry"),
  // Stands for the global node_modules, with lo1 installed in it.
  "global/node_modules/beside-lo1/package.json": packageJson("beside-lo1"),
  "global/node_modules/beside-lo1/index.mjs": `export default "beside-lo1";`,
  "shop/node_modules/@acme/box/package.json": packageJson("@acme/box"),
  "shop/node_modules/@acme/box/index.mjs": `export default "box";`,
  // lo1 has a "commander" of its own.
  "shop/node_modules/commander/package.json": packageJson("commander"),
  "shop/node_modules/commander/index.mjs": `export default "the workspace's";`,
  "shop/node_modules/broken/package.json": packageJson("broken"),
  "shop/node_modules/broken/index.mjs": `import "its-missing-dependency";`,
  "shop/node_modules/only-ts/package.json": JSON.stringify({
    name: "only-ts",
    version: "1.0.0",
    type: "module",
    exports: "./index.ts",
  }),
  "shop/node_modules/only-ts/index.ts": `export default "only-ts" as string;`,
  "empty/lo1.yaml": "",
};

let root: string;
let shop: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lo1-plugin-import-")));
  shop = join(root, "shop");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
});

afterAll(() => rm(root, { recursive: true, force: true }));

describe("isPath", () => {
  it.each(["./plugins/search.ts", "../shared/plugin.ts", "/opt/plugin.mjs"])(
    "should say that %s is a path",
    (specifier) => expect(isPath(specifier)).toBe(true),
  );

  it.each(["@acme/lo1-plugin-box", "lo1-plugin-box"])(
    "should say that %s is a package",
    (specifier) => expect(isPath(specifier)).toBe(false),
  );
});

describe("importFile", () => {
  it("should import a TypeScript file by its path in the workspace", async () => {
    expect((await importFile("./plugins/search.ts", shop)).default).toBe("search:1");
  });

  it("should import a file outside the workspace, by a relative or an absolute path", async () => {
    expect((await importFile("../shared.mjs", shop)).default).toBe("shared");
    expect((await importFile(join(root, "shared.mjs"), shop)).default).toBe("shared");
  });
});

describe("importLatestFile", () => {
  it("should name a file that doesn't exist", async () => {
    await expect(importLatestFile("./missing.ts", shop)).rejects.toThrow("missing.ts");
  });
});

describe("importPackage", () => {
  it("should import a package from the workspace's node_modules", async () => {
    expect((await importPackage("@acme/box", shop)).default).toBe("box");
  });

  it("should import a package from a parent folder's node_modules, as in a monorepo", async () => {
    expect((await importPackage("in-parent", shop)).default).toBe("in-parent");
  });

  it("should prefer the workspace's package to the one beside lo1", async () => {
    expect((await importPackage("commander", shop)).default).toBe("the workspace's");
  });

  it("should fall back to a package installed beside lo1", async () => {
    expect(await importPackage("commander", join(root, "empty"))).toHaveProperty("Command");
  });

  it.each([
    ["@acme/missing", "@acme/missing"],
    ["@acme/missing/plugin", "@acme/missing"],
  ])("should say which package is missing for %s", async (specifier, packageName) => {
    const error = await importPackage(specifier, shop).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PackageNotFoundError);
    expect((error as PackageNotFoundError).packageName).toBe(packageName);
  });

  it("should replace its importer file instead of writing over it", async () => {
    const dir = join(root, "outdated/.lo1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "import.mjs"), "// from an older lo1");
    // A second name for the same file, which shows whether that file was written to.
    await link(join(dir, "import.mjs"), join(dir, "original.mjs"));

    expect((await importPackage("in-parent", join(root, "outdated"))).default).toBe("in-parent");

    expect(await readFile(join(dir, "original.mjs"), "utf-8")).toBe("// from an older lo1");
    expect((await readdir(dir)).sort()).toEqual(["import.mjs", "original.mjs"]);
  });

  it("should not blame a package for a dependency that's missing", async () => {
    const error = await importPackage("broken", shop).catch((err: unknown) => err);

    expect(error).not.toBeInstanceOf(PackageNotFoundError);
    expect(String(error)).toContain("its-missing-dependency");
  });

  it("should not say that a package whose entry file is missing isn't installed", async () => {
    const error = await importPackage("no-entry", shop).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PackageNotFoundError);
  });
});

describe("describeImportError", () => {
  it("should leave other errors as they are", () => {
    expect(describeImportError(new Error("no licence file"))).toBe("no licence file");
    expect(describeImportError("no licence file")).toBe("no licence file");
  });

  it("should suggest `import type` when a module has no export of that name", () => {
    const err = new SyntaxError(
      "The requested module '@lo1/sdk' does not provide an export named 'Plugin'",
    );

    expect(describeImportError(err)).toContain("import type");
  });
});

const nodeRunsTypeScript =
  spawnSync("node", ["-p", "process.features.typescript"]).stdout?.toString().trim() === "strip";

// lo1 is published for Node, but these tests run on Bun, which runs TypeScript that Node can't.
describe.skipIf(!nodeRunsTypeScript)("importing on Node", () => {
  let script: string;

  beforeAll(async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../src/plugin/import.ts")],
      target: "node",
    });
    const lo1 = join(root, "global/node_modules/@lo1/cli/dist");
    await mkdir(lo1, { recursive: true });
    await writeFile(join(lo1, "import.mjs"), await built.outputs[0].text());
    script = join(lo1, "run.mjs");
    await writeFile(
      script,
      `import { describeImportError, importFile, importLatestFile, importPackage, isPath } from "./import.mjs";
      const [specifier, workspaceDir] = process.argv.slice(2);
      if (process.argv[4]) {
        // Imports a file, then again once it has other content but the same modified time.
        const { utimesSync, writeFileSync } = await import("node:fs");
        for (const content of process.argv.slice(4)) {
          writeFileSync(specifier, content);
          utimesSync(specifier, 1, 1);
          await importLatestFile(specifier, workspaceDir).then(
            (module) => console.log(module.default),
            (err) => console.log(describeImportError(err)),
          );
        }
        process.exit();
      }
      const load = isPath(specifier) ? importFile : importPackage;
      await load(specifier, workspaceDir).then(
        (module) => console.log(module.default),
        (err) => console.log(err.name, describeImportError(err)),
      );`,
    );
  });

  const run = (specifier: string) =>
    spawnSync("node", [script, specifier, shop], { encoding: "utf-8" }).stdout.trim();

  it.each([
    ["a TypeScript file", "./plugins/search.ts", "search:1"],
    ["a package with only an import entry", "@acme/box", "box"],
    ["a package in a parent folder", "in-parent", "in-parent"],
    ["a package installed beside lo1", "beside-lo1", "beside-lo1"],
    ["an .mts file in a CommonJS package", "./commonjs/module.mts", "module"],
  ])("should import %s", (_case, specifier, expected) => {
    expect(run(specifier)).toBe(expected);
  });

  describe("a file that has changed since it was imported", () => {
    const runWith = (...contents: string[]) => {
      const file = join(root, "settings.ts");
      const args = [script, file, shop, ...contents];
      return spawnSync("node", args, { encoding: "utf-8" }).stdout.trim();
    };

    it("should be read again, even with the same modified time", () => {
      const output = runWith("export default 1 as number;", "export default 2 as number;");

      expect(output).toBe("1\n2");
    });

    it("should be named in an error as the user knows it", () => {
      const output = runWith(`import { nope } from "node:fs";\nexport default nope;`);

      expect(output).toContain("settings.ts:1)");
      expect(output).not.toContain("?");
    });
  });

  it.each(["./plugins/missing-brace.mjs", "./plugins/commonjs.cjs"])(
    "should not blame package.json for the error in %s",
    (specifier) => {
      expect(run(specifier)).toContain("Unexpected token 'export'");
      expect(run(specifier)).not.toContain("package.json");
    },
  );

  it("should report a package that's missing", () => {
    expect(run("@acme/missing")).toContain("PackageNotFoundError");
  });

  it.each([
    ["an enum", "./plugins/enum.ts", "enums"],
    ["an import with no extension", "./plugins/no-extension.ts", '"image.ts"'],
    ["a .js import of a .ts file", "./plugins/js-extension.ts", '"image.ts"'],
    ["a path with no extension", "./plugins/search", '"search.ts"'],
    ["an export in a CommonJS package", "./commonjs/exports.ts", '"type" to "module"'],
    ["an import in a CommonJS package", "./commonjs/imports.ts", '"type" to "module"'],
    ["where a syntax error is", "./plugins/imports-invalid.ts", "invalid.ts:2"],
    ["a type imported as a value", "./plugins/no-type.ts", "import type"],
    ["a package that's only TypeScript", "only-ts", "built to JavaScript"],
  ])("should explain %s", (_case, specifier, explanation) => {
    expect(run(specifier)).toContain(explanation);
  });
});
