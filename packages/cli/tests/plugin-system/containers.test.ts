import { afterEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import type { ContainerDef, ContainerRun, ServicePlan } from "@lo1/sdk";
import type { PlannedServices } from "../../src/discovery/ports";
import { onEveryAddress, onThisMachine } from "../compose/ports";
import {
  createWorkspace,
  fixturePlan,
  mentions,
  type ComposeService,
  type TestWorkspace,
  type WorkspaceOptions,
} from "./workspace";

let workspace: TestWorkspace;
afterEach(() => workspace?.remove());

/** A workspace whose `box` services all have `plan`. There's one, `db`, unless told otherwise. */
async function createPlannedWorkspace(
  plan: ServicePlan,
  { services, ...options }: Partial<WorkspaceOptions> = {},
) {
  workspace = await createWorkspace({
    ...options,
    plugin: { plan: () => plan },
    services: { db: { type: "box", path: "." }, ...services },
  });
}

function planContainer(main: ContainerDef, ports?: ContainerRun["ports"]): ServicePlan {
  return { run: { kind: "containers", containers: { main }, ports } };
}

/** A Compose service's mounts, whichever of Compose's two forms they're written in. */
function mountsOf(service: ComposeService) {
  return (service.volumes ?? []).map((volume) => {
    if (typeof volume !== "string") {
      return { source: volume.source, target: volume.target, readOnly: volume.read_only === true };
    }
    const [source, target, mode] = volume.split(":");
    return { source, target, readOnly: mode === "ro" };
  });
}

describe("a plugin's containers", () => {
  it("should plan every service before starting any", async () => {
    workspace = await createWorkspace({
      services: {
        db: { type: "box", path: "." },
        search: { type: "box", path: ".", hostPort: 5433, dependsOn: ["db"] },
      },
    });

    await workspace.up({ withoutRunning: true });

    const { journal } = workspace;
    expect(journal.slice(0, 2).toSorted()).toEqual(["plan db", "plan search"]);
    expect(journal.filter((entry) => entry.startsWith("run "))).toEqual(["run db", "run search"]);
  });

  it("should start nothing when a plan fails, naming the service", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => {
          throw new Error("no databases listed");
        },
      },
      services: {
        cache: { type: "service", path: ".", command: "cache" },
        db: { type: "box", path: ".", dependsOn: ["cache"] },
      },
    });

    await expect(workspace.up({ withoutRunning: true })).rejects.toThrow(
      mentions("db", "no databases listed"),
    );
    expect(workspace.journal).toEqual([]);
  });

  it("should add each container to the workspace's Compose project", async () => {
    const healthcheck = { test: ["CMD", "ready"], interval: "1s" };
    await createPlannedWorkspace({
      run: {
        kind: "containers",
        containers: {
          main: { image: "db:1", environment: { MODE: "dev" }, healthcheck },
          ui: { image: "ui:1", depends_on: { main: { condition: "service_healthy" } } },
        },
        ports: {
          main: { port: 5432, hostPort: 54329 },
          ui: { container: "ui", port: 8080 },
        },
      },
    });

    await workspace.up({ withoutRunning: true });

    const { services } = await workspace.composeFile();
    expect(services.db).toMatchObject({ image: "db:1", healthcheck });
    expect(services.db.ports).toContain(onThisMachine("54329:5432"));
    expect(services.db.environment.MODE).toBe("dev");
    expect(services["db-ui"]).toMatchObject({
      image: "ui:1",
      depends_on: { db: { condition: "service_healthy" } },
    });
    expect(services["db-ui"].ports).toContain(onThisMachine("8080:8080"));
    expect(services.db.networks).toBeDefined();
    expect(services["db-ui"].networks).toEqual(services.db.networks);
  });

  it("should open all of a plugin's ports to the network when the service has exposeToNetwork", async () => {
    workspace = await createWorkspace({
      plugin: {
        plan: () => ({
          run: {
            kind: "containers",
            containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
            ports: { main: { port: 5432 }, ui: { container: "ui", port: 8080 } },
          },
        }),
      },
      services: { db: { type: "box", path: ".", exposeToNetwork: true } },
    });

    await workspace.up({ withoutRunning: true });

    const { services } = await workspace.composeFile();
    expect(services.db.ports).toEqual([onEveryAddress("5432:5432")]);
    expect(services["db-ui"].ports).toEqual([onEveryAddress("8080:8080")]);
  });

  it("should build an image, tagged with the name the plan gives", async () => {
    const build = { context: "/src/db", target: "dev", args: { VERSION: "1" } };
    await createPlannedWorkspace(planContainer({ image: "db:dev", build }));

    await workspace.up({ withoutRunning: true });

    expect((await workspace.composeFile()).services.db).toMatchObject({ image: "db:dev", build });
  });

  it("should mount host paths, and volumes that no other service shares", async () => {
    const plan = planContainer({
      image: "db:1",
      mounts: [
        { volume: "data", target: "/data" },
        { path: "/etc/db.conf", target: "/conf", readOnly: true },
      ],
    });
    await createPlannedWorkspace(plan, { services: { other: { type: "box", path: "." } } });

    await workspace.up({ withoutRunning: true });

    const { services, volumes } = await workspace.composeFile();
    const [data, conf] = mountsOf(services.db);
    expect(data).toMatchObject({ target: "/data", readOnly: false });
    expect(Object.keys(volumes ?? {})).toContain(data.source);
    expect(conf).toEqual({ source: "/etc/db.conf", target: "/conf", readOnly: true });
    // Two services of one type can both call a volume "data".
    expect(mountsOf(services.other)[0].source).not.toBe(data.source);
  });

  // `beforeStart` may write it, and runs after `plan`.
  it("should accept a mount whose path doesn't exist yet", async () => {
    const mounts = [{ path: "/nonexistent/generated.json", target: "/conf" }];
    await createPlannedWorkspace(planContainer({ image: "db:1", mounts }));

    await workspace.up({ withoutRunning: true });

    expect(mountsOf((await workspace.composeFile()).services.db)).toHaveLength(1);
    expect(workspace.journal).toContain("run db");
  });

  it("should escape a $ in a plan, so Compose doesn't expand it", async () => {
    await createPlannedWorkspace(
      planContainer({
        image: "db:1",
        entrypoint: ["init", "$HOME"],
        command: ["serve", "--password", "pa$word"],
        environment: { PASSWORD: "pa${word}" },
        healthcheck: { test: ["CMD-SHELL", "ready $USER"] },
        working_dir: "/srv/$app",
        build: { context: "/src/$app", args: { TOKEN: "to$ken" } },
        mounts: [{ path: "/src/$app/db.conf", target: "/conf" }],
      }),
    );

    await workspace.up({ withoutRunning: true });

    const { db } = (await workspace.composeFile()).services;
    expect(db.entrypoint).toEqual(["init", "$$HOME"]);
    expect(db.command).toEqual(["serve", "--password", "pa$$word"]);
    expect(db.environment.PASSWORD).toBe("pa$${word}");
    expect(db.healthcheck).toEqual({ test: ["CMD-SHELL", "ready $$USER"] });
    expect(db.working_dir).toBe("/srv/$$app");
    expect(db.build).toEqual({ context: "/src/$$app", args: { TOKEN: "to$$ken" } });
    expect(mountsOf(db)[0].source).toBe("/src/$$app/db.conf");
  });

  it("should refuse a container whose name another service has", async () => {
    await createPlannedWorkspace(
      {
        run: {
          kind: "containers",
          containers: { main: { image: "db:1" }, ui: { image: "ui:1" } },
        },
      },
      { services: { "db-ui": { type: "service", path: ".", command: "serve" } } },
    );

    await expect(workspace.up({ withoutRunning: true })).rejects.toThrow(mentions("db-ui"));
    expect(workspace.journal).toEqual([]);
  });

  const containers = { main: { image: "db:1" } };
  it.each([
    ["a kind of run it doesn't know", { kind: "wasm", module: "db.wasm" }, "wasm"],
    [
      "a kind of mount it doesn't know",
      { kind: "containers", containers: { main: { image: "db:1", mounts: [{ tmpfs: "/t" }] } } },
      "tmpfs",
    ],
    [
      "a port of a container that isn't in the plan",
      { kind: "containers", containers, ports: { ui: { container: "admin", port: 80 } } },
      "admin",
    ],
  ])("should refuse %s, naming the service", async (_case, run, problem) => {
    await createPlannedWorkspace({ run } as ServicePlan);

    await expect(workspace.up({ withoutRunning: true })).rejects.toThrow(mentions("db", problem));
    expect(workspace.journal).toEqual([]);
  });
});

describe("the ports a plugin plans", () => {
  // `lo1.yaml` gives `db` no `mode`, so it's `dev`, which means a host process for built-in types.
  // The plan has no outputs, since a `url` output would replace this one.
  it("should give other containers the address of the plan's main port, not lo1.yaml's", async () => {
    await createPlannedWorkspace(planContainer({ image: "db:1" }, { main: { port: 5432 } }), {
      services: {
        db: { type: "box", path: ".", port: 9999 },
        worker: { type: "service", path: ".", mode: "container", containerImage: "worker:1" },
      },
    });

    await workspace.up({ withoutRunning: true });

    const { worker } = (await workspace.composeFile()).services;
    expect(worker.environment.LO1_SERVICE_DB_URL).toBe("http://db:5432");
  });

  it("should point the proxy at the plan's main port, though lo1.yaml gives no port", async () => {
    await createPlannedWorkspace(fixturePlan(), { proxy: { enabled: true } });

    await workspace.up({ withoutRunning: true });

    expect(await workspace.read(".lo1/Caddyfile")).toContain("reverse_proxy db:5432");
  });

  it("should send the proxy and other containers to whichever container has the main port", async () => {
    const containers = { main: { image: "db:1" }, web: { image: "web:1" } };
    const ports = { main: { container: "web", port: 8080 } };
    await createPlannedWorkspace(
      { run: { kind: "containers", containers, ports } },
      {
        proxy: { enabled: true },
        services: {
          worker: { type: "service", path: ".", mode: "container", containerImage: "worker:1" },
        },
      },
    );

    await workspace.up({ withoutRunning: true });

    const { worker } = (await workspace.composeFile()).services;
    expect(worker.environment.LO1_SERVICE_DB_URL).toBe("http://db-web:8080");
    expect(await workspace.read(".lo1/Caddyfile")).toContain("reverse_proxy db-web:8080");
  });

  it("should start host processes with the plan's port on the host", async () => {
    await createPlannedWorkspace(fixturePlan({ hostPort: 15432 }));

    const { registry } = await workspace.up({ withoutRunning: true });

    expect(registry.endpoints.get("db")?.externalUrl).toBe("http://localhost:15432");
  });

  it("should give a service's own Compose file the plan's address too", async () => {
    await createPlannedWorkspace(fixturePlan(), {
      services: {
        worker: {
          type: "service",
          path: ".",
          mode: "container",
          compose: "worker.yaml",
          dependsOn: ["db"],
        },
      },
      files: { "worker.yaml": "services: { worker: { image: 'worker:1' } }" },
    });

    await workspace.up({ withoutRunning: true });

    expect(await workspace.read(".lo1/worker.compose.yaml")).toContain("fixture://db:5432");
  });

  it("should save where a planned service listens for later commands", async () => {
    await createPlannedWorkspace(fixturePlan({ hostPort: 15432 }));

    const { plannedServices } = await workspace.up({ withoutRunning: true });

    const planned = { db: { kind: "containers", containers: ["db"], ports: { main: { container: "db", port: 5432, hostPort: 15432 } }, setsUrl: true } };
    expect(plannedServices).toEqual(planned as PlannedServices);
    expect(JSON.parse(await workspace.read(".lo1/state.json")).plannedServices).toEqual(planned);
  });

  it("should refuse to start when a port that a plugin publishes is in use", async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    try {
      await createPlannedWorkspace(fixturePlan({ hostPort: port }));
      await expect(workspace.up({ checkPorts: true, withoutRunning: true })).rejects.toThrow(
        mentions(`Port ${port} is already in use`, "db"),
      );
    } finally {
      server.close();
    }
    expect(workspace.journal).toEqual([]);
  });
});
