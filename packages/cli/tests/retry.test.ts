import { describe, expect, it, mock } from "bun:test";
import { retry } from "../src/retry";

/** Fails with each of the errors in turn, then succeeds. */
function failingWith(...errors: Error[]) {
  return mock(async () => {
    const err = errors.shift();
    if (err) throw err;
    return "done";
  });
}

describe("retry", () => {
  it("should try again until the call succeeds", async () => {
    const fn = failingWith(new Error("first"), new Error("second"));

    expect(await retry(fn, { attempts: 3, delayMs: 0 })).toBe("done");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("should throw the last error when the attempts run out", async () => {
    const fn = failingWith(new Error("first"), new Error("second"), new Error("third"));

    await expect(retry(fn, { attempts: 2, delayMs: 0 })).rejects.toThrow("second");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("should throw straight away when the error isn't worth another attempt", async () => {
    const fn = failingWith(new Error("busy"), new Error("missing"));
    const shouldRetry = (err: unknown) => (err as Error).message === "busy";

    await expect(retry(fn, { attempts: 5, delayMs: 0, shouldRetry })).rejects.toThrow("missing");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("should wait between attempts", async () => {
    const startedAt = performance.now();

    await retry(failingWith(new Error("first")), { attempts: 2, delayMs: 50 });

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(45);
  });
});
