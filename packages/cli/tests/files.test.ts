import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, open, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFile } from "../src/files";

describe("replaceFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lo1-files-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("should create the folder, and leave nothing else in it", async () => {
    await replaceFile(join(dir, ".lo1", "state.json"), "{}");

    expect(await readdir(join(dir, ".lo1"))).toEqual(["state.json"]);
  });

  it("should not change the file under a command that's reading it", async () => {
    const file = join(dir, "state.json");
    await replaceFile(file, "old");
    const reader = await open(file);
    try {
      await replaceFile(file, "new");

      expect(await reader.readFile("utf-8")).toBe("old");
    } finally {
      await reader.close();
    }
    expect(await readFile(file, "utf-8")).toBe("new");
  });
});
