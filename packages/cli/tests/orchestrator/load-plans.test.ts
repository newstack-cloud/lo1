import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceConfig, WorkspaceConfig } from "@lo1/sdk";
import { loadPlans } from "../../src/orchestrator/load";

describe("loadPlans", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "lo1-load-plans-")));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const planNames = ["one", "two", "three"];

  /** Loads the plans of three services of one plugin, which counts how often it's loaded. */
  async function load(plan: string, timeoutMs: number, settingsSchema = "undefined") {
    await writeFile(
      join(dir, "box.mjs"),
      `import { appendFileSync } from "node:fs";
      export default () => {
        appendFileSync(${JSON.stringify(join(dir, "loads"))}, "x");
        return { api: 1, plan: ${plan}, config: ${settingsSchema} };
      };`,
    );
    const service: ServiceConfig = {
      type: "box",
      path: ".",
      mode: "dev",
      dependsOn: [],
      initTask: false,
    };
    const config: WorkspaceConfig = {
      version: "1",
      name: "shop",
      plugins: { box: "./box.mjs" },
      services: Object.fromEntries(planNames.map((name) => [name, service])),
    };
    const plannedServices = Object.fromEntries(
      planNames.map((name) => [name, { kind: "process" as const }]),
    );
    const loaded = await loadPlans(
      { config, plugins: new Map() },
      { plannedServices, workspaceDir: dir, emit: () => {}, timeoutMs },
    );
    return { ...loaded, loads: (await readFile(join(dir, "loads"), "utf-8")).length };
  }

  it("should load a plugin once, even when it can't plan its services", async () => {
    const { planFailures, loads } = await load(`() => { throw new Error("broken"); }`, 5000);

    expect([...planFailures.keys()]).toEqual(planNames);
    expect(loads).toBe(1);
  });

  it("should give back each service with the settings its plugin has filled in", async () => {
    const schema = `{ "~standard": { validate: () => ({ value: { size: 1 } }) } }`;
    const plan = `() => ({ run: { kind: "process", command: "run" } })`;

    const { config, plans } = await load(plan, 5000, schema);

    expect([...plans.keys()]).toEqual(planNames);
    expect(config.services.one.plugin).toEqual({ size: 1 });
  });

  it("should give a plugin that never finishes one time limit for all its services", async () => {
    const started = performance.now();

    const { planFailures } = await load("() => new Promise(() => {})", 300);

    expect(performance.now() - started).toBeLessThan(600);
    expect([...planFailures.keys()]).toEqual(planNames);
    expect(planFailures.get("three")).toContain("longer than 0.3s");
  });
});
