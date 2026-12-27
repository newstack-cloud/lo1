import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { program } from "../../src/cli/index";

describe("cli", () => {
  test("program has expected commands", () => {
    const commandNames = program.commands.map((cmd) => cmd.name());
    expect(commandNames).toContain("init");
    expect(commandNames).toContain("up");
    expect(commandNames).toContain("down");
    expect(commandNames).toContain("status");
  });
});

describe("exitAfterOutput", () => {
  test("should finish writing logs before it exits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lo1-exit-"));
    try {
      const src = resolve(import.meta.dir, "../../src");
      const script = join(dir, "run.ts");
      await writeFile(
        script,
        `import { exitAfterOutput } from ${JSON.stringify(join(src, "cli/index"))};
        import { appendLog, initLogDir } from ${JSON.stringify(join(src, "logs/writer"))};
        await initLogDir(".");
        void appendLog(".", "hooks", "x".repeat(50_000_000));
        void exitAfterOutput();`,
      );

      spawnSync(process.execPath, [script], { cwd: dir });

      const { size } = await stat(join(dir, ".lo1", "logs", "hooks.log"));
      expect(size).toBeGreaterThan(50_000_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
