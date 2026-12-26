import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const CLI = resolve(import.meta.dir, "../../src/cli/index.ts");

const PLUGIN = `export default ({ logger }) => {
  logger.info("loading");
  setInterval(() => {}, 60_000);
  return {
    api: 1,
    plan: ({ config }) => {
      if (config.broken) throw new Error("no databases listed");
      const containers = { main: { image: "db:1" } };
      return { run: { kind: "containers", containers, ports: { main: { port: 5432 } } } };
    },
  };
};`;

describe("lo1 hosts", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-hosts-")));
    await writeFile(join(dir, "box.mjs"), PLUGIN);
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Only prints: without `--apply`, the hosts file isn't touched. */
  async function printHosts(services: Record<string, object>, proxy = { enabled: true }) {
    const plugins = { box: "./box.mjs", unused: "@acme/not-installed" };
    const config = { version: "1", name: "shop", proxy, plugins, services };
    await writeFile(join(dir, "lo1.yaml"), JSON.stringify(config));
    return promisify(execFile)(process.execPath, [CLI, "hosts"], { cwd: dir, timeout: 4000 });
  }

  it("should list a service whose port only its plugin knows, and exit though the plugin left a timer", async () => {
    const { stdout, stderr } = await printHosts({ db: { type: "box", path: "." } });

    expect(stdout).toContain("db.shop.local");
    expect(stdout).not.toContain("loading");
    expect(stderr).toContain("loading");
  });

  it("should fail with the plugin's error when it can't plan", async () => {
    const services = { db: { type: "box", path: ".", plugin: { broken: true } } };

    await expect(printHosts(services)).rejects.toThrow("no databases listed");
  });

  it("should not ask plugins for plans when the proxy is off, as there are no domains", async () => {
    const services = { db: { type: "box", path: ".", plugin: { broken: true } } };

    const { stdout, stderr } = await printHosts(services, { enabled: false });

    expect(stdout).toContain("No domains to configure.");
    expect(stderr).toBe("");
  });

  it("should fail when no plugin provides a service's type", async () => {
    await expect(printHosts({ db: { type: "bx", path: "." } })).rejects.toThrow(
      'type "bx" but no matching plugin',
    );
  });

  it("should load no plugins when none provides a service that runs", async () => {
    const { stdout, stderr } = await printHosts({
      api: { type: "service", path: ".", port: 3000 },
      db: { type: "box", path: ".", mode: "skip" },
    });

    expect(stdout).toContain("api.shop.local");
    expect(stdout).not.toContain("db.shop.local");
    expect(stderr).toBe("");
  });
});
