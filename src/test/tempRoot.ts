// Vitest global setup: gives each run its own temporary folder, and deletes it when the run ends.
// Tests, the code they run and the processes they start all find it through TMPDIR.

import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** How long a killed run's folder must have been untouched before a later run deletes it. */
const STALE_MS = 60 * 60_000;

function remove(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    // A process that outlived its test may still be writing there. A later run tries again.
    console.warn(`Couldn't delete the test folder ${root}: ${(err as Error).message}`);
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Deletes the folders of runs that were killed: their name holds the process that made them. */
function removeStale(parent: string): void {
  for (const name of readdirSync(parent)) {
    const pid = /^nimis-run-(\d+)-\w{6}$/.exec(name)?.[1];
    if (!pid || isRunning(Number(pid))) continue;
    const root = join(parent, name);
    const entry = lstatSync(root, { throwIfNoEntry: false });
    if (entry?.isDirectory() && Date.now() - entry.mtimeMs > STALE_MS) remove(root);
  }
}

export default function setup(): void {
  const parent = tmpdir();
  removeStale(parent);
  const root = mkdtempSync(join(parent, `nimis-run-${process.pid}-`));
  // Vitest runs global teardown before it stops its workers, which could still write here.
  process.once("exit", () => remove(root));
  process.env.TMPDIR = root;
}
