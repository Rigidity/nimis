// Vitest global setup: gives each run its own temporary folder, and deletes it when the run ends.
// Tests, the code they run and the processes they start all find it through TMPDIR.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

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

/**
 * On a Mac, /usr/bin/git only looks up the developer tools' own git and runs it, which takes three times
 * the CPU of running that one. The suite starts git thousands of times, so put the real one first.
 */
function skipGitShim(): void {
  if (process.platform !== "darwin") return;
  try {
    if (execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim() !== "/usr/bin/git") return;
    const git = execFileSync("/usr/bin/xcrun", ["-f", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    process.env.PATH = dirname(git) + delimiter + process.env.PATH;
  } catch {
    // The shim works too.
  }
}

export default function setup(): void {
  const parent = tmpdir();
  removeStale(parent);
  const root = mkdtempSync(join(parent, `nimis-run-${process.pid}-`));
  // Vitest runs global teardown before it stops its workers, which could still write here.
  process.once("exit", () => remove(root));
  process.env.TMPDIR = root;
  // Every commit and fetch would start `git maintenance` in the background, which can still be writing
  // to a test's repository while the repository is deleted.
  writeFileSync(join(root, "gitconfig"), "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n");
  skipGitShim();
}
