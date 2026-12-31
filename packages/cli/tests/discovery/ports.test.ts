import { describe, expect, it } from "bun:test";
import type { ContainerPort, ContainerRun, ServiceConfig, ServicePlan } from "@lo1/sdk";
import { serviceAddress, toPlannedServices } from "../../src/discovery/ports";

const service: ServiceConfig = {
  type: "box",
  path: ".",
  port: 9999,
  hostPort: 8888,
  mode: "dev",
  dependsOn: [],
  initTask: false,
};

const planWith = (ports?: Record<string, ContainerPort>): ServicePlan => ({
  run: {
    kind: "containers",
    containers: { main: { image: "db:1" }, web: { image: "web:1" } },
    ports,
  },
});
const addressOf = (plan: ServicePlan, overrides: Partial<ServiceConfig> = {}) =>
  serviceAddress(
    "db",
    { ...service, ...overrides },
    toPlannedServices(new Map([["db", plan]]), { db: service }),
  );

describe("serviceAddress", () => {
  it("should use lo1.yaml for a service without a plan", () => {
    expect(serviceAddress("db", service, {})).toEqual({
      container: "db",
      port: 9999,
      hostPort: 9999,
      mode: "dev",
      scheme: "http",
    });
    expect(serviceAddress("db", { ...service, mode: "container" }, {})).toEqual({
      container: "db",
      port: 9999,
      hostPort: 8888,
      mode: "container",
      scheme: "http",
    });
  });

  it("should use the main port of planned containers, whatever lo1.yaml says", () => {
    expect(addressOf(planWith({ main: { port: 5432, hostPort: 15432 } }))).toEqual({
      container: "db",
      port: 5432,
      hostPort: 15432,
      mode: "container",
      scheme: "http",
    });
    expect(addressOf(planWith({ main: { port: 5432 } }))?.hostPort).toBe(5432);
  });

  it("should reach the container that listens on the main port, when it isn't the main one", () => {
    expect(addressOf(planWith({ main: { container: "web", port: 8080 } }))?.container).toBe(
      "db-web",
    );
  });

  it("should have no address for planned containers without a main port", () => {
    expect(addressOf(planWith())).toBeUndefined();
    expect(addressOf(planWith({ admin: { port: 80 } }))).toBeUndefined();
  });

  it("should reach a planned process on lo1.yaml's port, on the host", () => {
    const plan: ServicePlan = { run: { kind: "process", command: "serve" } };

    expect(addressOf(plan, { mode: "container" })).toEqual({
      container: "db",
      port: 9999,
      hostPort: 9999,
      mode: "dev",
      scheme: "http",
    });
  });

  it("should keep a running process's port when lo1.yaml has since changed it", () => {
    const planned = { db: { kind: "process" as const, port: 4000 } };

    expect(serviceAddress("db", service, planned)).toMatchObject({ port: 4000, hostPort: 4000 });
  });

  it("should have no address for a skipped service", () => {
    expect(addressOf(planWith({ main: { port: 5432 } }), { mode: "skip" })).toBeUndefined();
  });

  it("should not take a service called constructor for a planned one", () => {
    expect(serviceAddress("constructor", service, {})).toMatchObject({
      hostPort: 9999,
      mode: "dev",
      scheme: "http",
    });
  });
});

describe("toPlannedServices", () => {
  it("should have a process's port from lo1.yaml, so that a restart can tell if it changes", () => {
    const plans = new Map([["db", { run: { kind: "process" as const, command: "serve" } }]]);

    expect(toPlannedServices(plans, { db: service })).toEqual({
      db: { kind: "process", port: 9999 },
    });
    expect(toPlannedServices(plans, { db: { ...service, port: undefined } })).toEqual({
      db: { kind: "process" },
    });
  });

  it("should list containers in one order, so that a plan that only reorders them is the same", () => {
    const main = { image: "db:1" };
    const ui = { image: "ui:1" };
    const planned = (containers: ContainerRun["containers"]) =>
      toPlannedServices(new Map([["db", { run: { kind: "containers", containers } }]]), {
        db: service,
      });

    expect(planned({ ui, main })).toEqual(planned({ main, ui }));
  });
});
