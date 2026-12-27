/** Replacing a small file so that neither a crash nor a power cut can leave it half-written. */

import { mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Write `text` to `path` (its directory is created if missing) by way of `path.tmp`. Two writes to
 * the same path must not overlap: they share the temp file, so callers queue them.
 */
export async function writeFileAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(text, "utf8");
    // On disk before the rename makes it the file: otherwise a power cut can leave it empty.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path); // atomic on the same filesystem
}
