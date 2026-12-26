import { describe, expect, it } from "bun:test";
import { createEventFormatter } from "../../src/output/format";

describe("createEventFormatter", () => {
  const format = createEventFormatter({ isTTY: false });
  const step = { kind: "step", service: "db", title: "create index", durationMs: 1240 } as const;

  it("should show a step's result and how long it took", () => {
    expect(format({ ...step, result: "done" })).toBe("[lo1] db: create index: done (1.2s)");
    expect(format({ ...step, result: "unchanged" })).toContain("unchanged (1.2s)");
  });

  it("should show a failed step as an error, with its reason", () => {
    expect(format({ ...step, result: "failed", error: "disk full" })).toBe(
      "[error] db: create index: disk full (1.2s)",
    );
  });
});
