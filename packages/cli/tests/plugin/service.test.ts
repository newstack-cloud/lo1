import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { toPluginService } from "../../src/plugin/service";

const db: ServiceConfig = {
  type: "postgres",
  path: "./data",
  mode: "dev",
  hostPort: 54329,
  dependsOn: [],
  initTask: false,
};
const config: WorkspaceConfig = { version: "1", name: "shop", services: { db } };

describe("toPluginService", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-plugin-service-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("should give absolute paths and empty settings when none are declared", () => {
    const service = toPluginService("db", config, dir);

    expect(service).toMatchObject({
      name: "db",
      path: join(dir, "data"),
      hostPort: 54329,
      config: {},
      workspace: { name: "shop", dir },
    });
  });

  it("should pass on the port and settings as declared", () => {
    const declared: WorkspaceConfig = {
      ...config,
      services: { db: { ...db, port: 5432, plugin: { version: 17 } } },
    };

    expect(toPluginService("db", declared, dir)).toMatchObject({
      port: 5432,
      config: { version: 17 },
    });
  });

  it("should give absolute paths when the workspace is given as a relative one", () => {
    const service = toPluginService("db", config, relative(process.cwd(), dir));

    expect(service.path).toBe(join(dir, "data"));
    expect(service.workspace.dir).toBe(dir);
  });

  it("should give the seed folder named after the service when there is one", async () => {
    await mkdir(join(dir, "seed", "db"), { recursive: true });

    expect(toPluginService("db", config, dir).seedDir).toBe(join(dir, "seed", "db"));
  });

  it("should leave seedDir unset when the service has no seed folder", async () => {
    await mkdir(join(dir, "seed", "other"), { recursive: true });

    expect(toPluginService("db", config, dir).seedDir).toBeUndefined();
  });

  it("should leave seedDir unset when the service's name is taken by a file", async () => {
    await mkdir(join(dir, "seed"));
    await writeFile(join(dir, "seed", "db"), "");

    expect(toPluginService("db", config, dir).seedDir).toBeUndefined();
  });
});
