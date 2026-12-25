import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TaskSpec } from "@lo1/sdk";
import { createWorkspace, mentions, type TestWorkspace } from "./workspace";

let workspace: TestWorkspace;
afterEach(() => workspace?.remove());

const db = { type: "box", path: "." };

/** Works on the host, so a task that should be refused, but runs there instead, is noticed. */
const LEAVE_A_FILE = "node leave-a-file.mjs";
const files = {
  "leave-a-file.mjs": `import { writeFileSync } from "node:fs"; writeFileSync("ran", "");`,
};
const hasRun = () => existsSync(join(workspace.dir, "ran"));

// Tasks on the host really run here, so they can't go through the workspace's fake hooks or
// processes. The refused ones would need Docker, so refuse them before reaching it.
describe.skip("tasks a plugin runs (skipped until lo1 gives beforeStart and prepare a working task)", () => {
  it("should run on the host in the given path, with its own env winning over the plugin's", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ task }) =>
          task({ command: "node write.mjs", path: "scripts", env: { OWN: "task" } }, (from) => ({
            HOST: from.address().host,
            OWN: "plugin",
          })),
      },
      services: { db },
      files: {
        "scripts/write.mjs": `import { writeFileSync } from "node:fs";
          writeFileSync("written", process.env.HOST + " " + process.env.OWN);`,
      },
    });

    await workspace.up();

    expect(await workspace.read("scripts/written")).toBe("localhost task");
  });

  it("should fill in references in the command and env", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: ({ task }) =>
          task({ command: "node write.mjs ${{ db.url }}", env: { DB: "${{ db.url }}" } }),
      },
      services: { db: { ...db, hostPort: 54329 } },
      files: {
        "write.mjs": `import { writeFileSync } from "node:fs";
          writeFileSync("written", process.argv[2] + " " + process.env.DB);`,
      },
    });

    await workspace.up();

    const url = "fixture://localhost:54329";
    expect(await workspace.read("written")).toBe(`${url} ${url}`);
  });

  it("should fail startup when the command does, naming the service and exit code", async () => {
    workspace = await createWorkspace({
      plugin: { prepare: ({ task }) => task({ command: "node fail.mjs" }) },
      services: { db },
      files: { "fail.mjs": "process.exit(47);" },
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "47"));
  });

  it.each<[string, TaskSpec, string[]]>([
    [
      "both an image and a service",
      { command: LEAVE_A_FILE, image: "node", service: "worker" },
      ["image", "service"],
    ],
    [
      "both a path and a service",
      { command: LEAVE_A_FILE, path: "api", service: "worker" },
      ["path", "service"],
    ],
    ["a service with no image", { command: LEAVE_A_FILE, service: "api" }, ["api", "image"]],
    ["an unknown service", { command: LEAVE_A_FILE, service: "nope" }, ["nope"]],
  ])("should refuse a task with %s", async (_case, spec, parts) => {
    workspace = await createWorkspace({
      plugin: { prepare: ({ task }) => task(spec) },
      services: {
        db,
        api: { type: "service", path: ".", command: "serve" },
        worker: { type: "service", path: ".", mode: "container", containerImage: "worker:1" },
      },
      files,
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", ...parts));
    expect(hasRun()).toBe(false);
  });

  it("should refuse a task in the image of the service whose beforeStart is running it", async () => {
    workspace = await createWorkspace({
      plugin: { beforeStart: ({ task }) => task({ command: LEAVE_A_FILE, service: "db" }) },
      services: { db },
      files,
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "beforeStart"));
    expect(hasRun()).toBe(false);
  });

  it("should refuse a task in a service whose beforeStart hasn't run, naming both", async () => {
    workspace = await createWorkspace({
      plugin: {
        prepare: async ({ name, task }) => {
          if (name === "db") await task({ command: LEAVE_A_FILE, service: "search" });
        },
      },
      services: { db, search: { ...db, hostPort: 5433, dependsOn: ["db"] } },
      files,
    });

    await expect(workspace.up()).rejects.toThrow(mentions("db", "search", "beforeStart"));
    expect(hasRun()).toBe(false);
  });
});
