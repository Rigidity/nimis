import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

// Only for fresh sessions. Neither option controls provider retention, logs or tool effects.
// Keep the live provider connection for follow-ups. Never fall back to resume or fork.
export const incognitoSessionOptions = {
  claude: { persistSession: false },
  codex: { ephemeral: true },
} as const;

/**
 * Call once after acquiring exclusive ownership of the app data directory, before opening
 * conversations. An interrupted close leaves the same cleanup work for the next startup.
 * Keep the generated directory directly under the trusted root so no intermediate link
 * can redirect recursive deletion. Never derive a cleanup path from a thread or upload.
 */
export async function prepareIncognitoStorage(dataDir: string) {
  const reserved = /^incognito-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 });
  for (const entry of await readdir(dataDir)) {
    if (reserved.test(entry)) await remove(join(dataDir, entry));
  }

  return async function open() {
    const directory = join(dataDir, `incognito-${randomUUID()}`);
    await mkdir(directory, { mode: 0o700 });
    // Stop all writers (including provider and browser processes) before awaiting close.
    return { privacy: "incognito" as const, directory, close: () => remove(directory) };
  };
}
