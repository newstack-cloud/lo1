import { describe, expect, it } from "bun:test";
import type { ContainerPort, ServiceConfig, ServicePlan } from "@lo1/sdk";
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
  serviceAddress("db", { ...service, ...overrides }, toPlannedServices(new Map([["db", plan]])));

describe("serviceAddress", () => {
  it("should use lo1.yaml for a service without a plan", () => {
    expect(serviceAddress("db", service, {})).toEqual({
      container: "db",
      port: 9999,
      hostPort: 9999,
      mode: "dev",
    });
    expect(serviceAddress("db", { ...service, mode: "container" }, {})).toEqual({
      container: "db",
      port: 9999,
      hostPort: 8888,
      mode: "container",
    });
  });

  it("should use the main port of planned containers, whatever lo1.yaml says", () => {
    expect(addressOf(planWith({ main: { port: 5432, hostPort: 15432 } }))).toEqual({
      container: "db",
      port: 5432,
      hostPort: 15432,
      mode: "container",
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
    });
  });

  it("should have no address for a skipped service", () => {
    expect(addressOf(planWith({ main: { port: 5432 } }), { mode: "skip" })).toBeUndefined();
  });

  it("should not take a service called constructor for a planned one", () => {
    expect(serviceAddress("constructor", service, {})).toMatchObject({
      hostPort: 9999,
      mode: "dev",
    });
  });
});
