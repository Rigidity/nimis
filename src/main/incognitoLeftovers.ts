import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionProcesses } from "./sessionProcesses";

const LEFTOVER = /^incognito-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

/**
 * Nimis used to have Incognito conversations, whose temporary files went when they closed. One that a
 * crash or a quit cut off left its folder for the next start to delete, so this still does, unless a
 * process it started may still be writing there: then a later start does. The folders are directly in
 * the data folder, under names Nimis made up, so no link on the way can lead the deletion elsewhere.
 */
export async function removeIncognitoLeftovers(dataDir: string, processes: Pick<SessionProcesses, "sweep">): Promise<void> {
  const { uncleared } = await processes.sweep();
  if ([...uncleared].some((id) => id.startsWith("incognito-"))) return;
  for (const entry of await readdir(dataDir)) {
    if (LEFTOVER.test(entry)) await rm(join(dataDir, entry), { recursive: true, force: true, maxRetries: 3 });
  }
}
