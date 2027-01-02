import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogSize, readLinesSince } from "../../src/logs/recent";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lo1-recent-test-"));
  file = join(dir, "api.log");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("readLinesSince", () => {
  it("should leave out what an earlier run wrote", async () => {
    await appendFile(file, "earlier run\n");
    const start = getLogSize(file);
    await appendFile(file, "first\nsecond, without a newline");

    expect(await readLinesSince(file, start, 20)).toEqual(["first", "second, without a newline"]);
  });

  it("should return at most the number of lines asked for", async () => {
    await appendFile(file, "one\ntwo\nthree\n");

    expect(await readLinesSince(file, 0, 2)).toEqual(["two", "three"]);
  });

  it("should find the last line of a large log", async () => {
    await appendFile(file, `${"x".repeat(99)}\n`.repeat(10_000) + "the reason\n");

    expect((await readLinesSince(file, 0, 20)).at(-1)).toBe("the reason");
  });

  it("should return nothing when the log is shorter than it was", async () => {
    await appendFile(file, "new\n");

    expect(await readLinesSince(file, 1000, 20)).toEqual([]);
  });
});

describe("getLogSize", () => {
  it("should be 0 for a log that doesn't exist yet", () => {
    expect(getLogSize(file)).toBe(0);
  });
});
