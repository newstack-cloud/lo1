import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createLineBuffer } from "../output/line-buffer";

/** How much of a log's end to read, as a service can write a lot before it fails. */
const MAX_BYTES = 64 * 1024;

/** A log's size in bytes, to give to `readLinesSince` later. 0 if it doesn't exist yet. */
export function getLogSize(file: string): number {
  return statSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

/** The last lines, up to `maxLines`, of what was written to a log after its first `start` bytes. */
export async function readLinesSince(
  file: string,
  start: number,
  maxLines: number,
): Promise<string[]> {
  const log = await open(file);
  try {
    const { size } = await log.stat();
    // The log is shorter than `start` if it has been replaced since.
    const position = Math.min(size, Math.max(start, size - MAX_BYTES));
    const { buffer, bytesRead } = await log.read({
      buffer: Buffer.alloc(size - position),
      position,
    });

    const lines: string[] = [];
    const addText = createLineBuffer((line) => lines.push(line));
    addText(buffer.toString("utf-8", 0, bytesRead));
    addText.flush();
    return lines.slice(-maxLines);
  } finally {
    await log.close();
  }
}
