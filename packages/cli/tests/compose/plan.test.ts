import { describe, expect, it } from "bun:test";
import type { ContainerDef, ServiceConfig, ServicePlan, WorkspaceConfig } from "@lo1/sdk";
import { generateCompose } from "../../src/compose/generate";
import type { ComposeService } from "../plugin-system/workspace";

function makeConfig(services: Record<string, Partial<ServiceConfig>>): WorkspaceConfig {
  const defaults: ServiceConfig = {
    type: "box",
    path: ".",
    mode: "dev",
    dependsOn: [],
    initTask: false,
  };
  return {
    version: "1",
    name: "shop",
    services: Object.fromEntries(
      Object.entries(services).map(([name, service]) => [name, { ...defaults, ...service }]),
    ),
  };
}

describe("generateCompose with plans", () => {
  const plan = (main: Partial<ContainerDef>): ServicePlan => ({
    run: {
      kind: "containers",
      containers: { main: { image: "db:1", ...main }, ui: { image: "ui:1" } },
    },
  });
  const generate = (service: Partial<ServiceConfig>, main: Partial<ContainerDef> = {}) => {
    const { yaml } = generateCompose(makeConfig({ db: service }), new Map([["db", plan(main)]]));
    return (Bun.YAML.parse(yaml) as { services: Record<string, ComposeService> }).services;
  };

  it("should let the service's own env replace what the plan sets", () => {
    const { db } = generate({ env: { MODE: "mine" } }, { environment: { MODE: "x", SIZE: "1" } });

    expect(db.environment).toMatchObject({ MODE: "mine", SIZE: "1", LO1_SERVICE_NAME: "db" });
  });

  it("should give the service's env to its main container only", () => {
    expect(generate({ env: { MODE: "mine" } })["db-ui"].environment).toBeUndefined();
  });

  it("should use the plan in container mode too", () => {
    expect(generate({ mode: "container" }).db.image).toBe("db:1");
  });

  it("should put every container on the workspace's network", () => {
    const { db, "db-ui": ui } = generate({});

    expect([db.networks, ui.networks]).toEqual([["lo1-shop-network"], ["lo1-shop-network"]]);
  });

  it("should not let Docker create a path that a mount is missing", () => {
    const { db } = generate({}, { mounts: [{ path: "/etc/db.conf", target: "/conf" }] });

    expect(db.volumes?.[0]).toMatchObject({ bind: { create_host_path: false } });
  });

  it("should mount the path when the volume is undefined", () => {
    const mount = { volume: undefined, path: "/etc/db.conf", target: "/conf" } as never;

    expect(generate({}, { mounts: [mount] }).db.volumes?.[0]).toMatchObject({
      type: "bind",
      source: "/etc/db.conf",
    });
  });

  it("should give an in-memory mount no volume to clean up", () => {
    const main: Partial<ContainerDef> = { mounts: [{ inMemory: true, target: "/data" }] };

    const { yaml } = generateCompose(makeConfig({ db: {} }), new Map([["db", plan(main)]]));

    const { services, volumes } = Bun.YAML.parse(yaml) as {
      services: Record<string, ComposeService>;
      volumes?: Record<string, unknown>;
    };
    expect(services.db.volumes).toEqual([{ type: "tmpfs", target: "/data" }] as never);
    expect(Object.keys(volumes ?? {}).filter((name) => name.startsWith("db"))).toEqual([]);
  });

  // Compose's parser reads an unquoted 1_000 as the number 1000.
  it("should quote text that looks like a number", () => {
    const config = makeConfig({ db: {} });

    const { yaml } = generateCompose(config, new Map([["db", plan({ command: ["1_000"] })]]));

    expect(yaml).toMatch(/- ["']1_000["']/);
  });
});
