import { setTimeout as sleep } from "node:timers/promises";

export type RetryOptions = {
  /** How many times to try in total, including the first. */
  attempts: number;
  delayMs: number;
  /** Which errors are worth another attempt. All of them by default. */
  shouldRetry?: (err: unknown) => boolean;
};

/** Runs `fn` until it succeeds, and throws its last error when the attempts run out. */
export async function retry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const { attempts, delayMs, shouldRetry = () => true } = options;
  try {
    return await fn();
  } catch (err) {
    if (attempts <= 1 || !shouldRetry(err)) throw err;
  }

  await sleep(delayMs);
  return retry(fn, { ...options, attempts: attempts - 1 });
}
