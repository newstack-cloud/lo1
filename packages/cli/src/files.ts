import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Writes a file in one step, creating its folder. Writing in place empties the file first, so if
 * lo1 were killed then, or another command read it, what it held would be lost.
 */
export async function replaceFile(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, "utf-8");
  await rename(temporary, file);
}
