import { afterEach, describe, expect, it } from "bun:test";
import { createWorkspace, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace | undefined;
afterEach(() => workspace?.remove());

// Checks the workspace the other tests here are built on, with what lo1 does already.
describe("the test workspace", () => {
  it("should start services in dependency order and record what each was given", async () => {
    workspace = await createWorkspace({
      services: {
        api: { type: "service", path: ".", port: 4000, command: "serve", dependsOn: ["db"] },
        db: {
          type: "service",
          path: ".",
          port: 5432,
          hostPort: 54329,
          mode: "container",
          containerImage: "db:1",
          hooks: { preStart: "./check.sh" },
        },
      },
    });

    await workspace.up();

    expect(workspace.journal).toEqual(["preStart db", "up db", "healthy db", "start api"]);
    expect(workspace.processes.api.env.LO1_SERVICE_DB_URL).toBe("http://localhost:54329");
    expect((await workspace.composeFile()).services.db.image).toBe("db:1");
  });

  it("should load its plugin through lo1's own loader", async () => {
    workspace = await createWorkspace({ services: { db: { type: "box", path: "." } } });

    const started = await workspace.up({ withoutRunning: true });

    expect([...started.plugins.keys()]).toEqual(["box"]);
    expect(workspace.journal).toContain("run db");
  });

  it("should match a message that has every part, in any order", () => {
    expect("step (a) failed for db").toMatch(mentions("db", "(a)"));
    expect("step a failed for db").not.toMatch(mentions("db", "(a)"));
  });
});
