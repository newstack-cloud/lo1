import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const COMMANDS = resolve(import.meta.dir, "../../src/cli/commands");

describe("reportStrayFailures", () => {
  // Each command stops at its missing workspace, before it reaches Docker.
  it.each(["up", "down", "restart"])("should be set up by lo1 %s", async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-stray-"));
    try {
      const script = join(dir, "run.ts");
      await writeFile(
        script,
        `import { ${name}Command as command } from ${JSON.stringify(join(COMMANDS, name))};
        await command.parseAsync(${JSON.stringify(name === "restart" ? ["db"] : [])}, { from: "user" }).catch(() => {});
        void Promise.reject(new Error("lost connection"));
        setTimeout(() => { throw new Error("socket closed"); }, 5);
        setTimeout(() => { console.log("carried on"); process.exit(); }, 50);`,
      );

      const { stdout } = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf-8" });

      expect(stdout).toContain("Something failed in the background: lost connection");
      expect(stdout).toContain("Something failed in the background: socket closed");
      expect(stdout).toContain("carried on");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
