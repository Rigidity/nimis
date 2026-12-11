/**
 * `npm run relaunch -- [branch] [--force]`: builds nimis from `branch` (default main) as it is on
 * this checkout's origin, asks the running nimis to quit, and starts the new build. The build goes
 * into nimis's own run folder (see src/main/relaunch.ts); a running nimis is left alone if it fails.
 */
import { parseArgs } from "node:util";
import { git } from "../src/main/git";
import {
  buildBranch,
  databaseVersion,
  defaultDatabasePath,
  defaultRunRoot,
  isAlive,
  launchWhenExited,
  migrationWarning,
  recordLaunch,
  runningApp,
} from "../src/main/relaunch";

const QUIT_TIMEOUT_MS = 30_000;

const { values, positionals } = parseArgs({ allowPositionals: true, options: { force: { type: "boolean", default: false } } });
const branch = positionals[0] ?? "main";
const root = defaultRunRoot();

async function main(): Promise<void> {
  const source = await git(process.cwd(), "remote", "get-url", "origin").catch(() => {
    throw new Error("Run this from a nimis checkout with an origin remote.");
  });
  const running = runningApp(root);

  const built = await buildBranch({
    root,
    source,
    branch,
    running: running?.dir,
    onStep: (step) => console.log(`\n== ${step}`),
    onLine: (line) => console.log(line),
  });
  console.log(`\nBuilt ${branch} at ${built.commit.slice(0, 7)} (${built.subject}) in ${built.dir}.`);

  const warning = migrationWarning(built, databaseVersion(defaultDatabasePath()));
  if (warning && !values.force) throw new Error(`${warning}\nRun again with --force to relaunch anyway.`);

  if (running) {
    console.log(`Asking nimis (pid ${running.pid}) to quit…`);
    process.kill(running.pid, "SIGTERM");
    const deadline = Date.now() + QUIT_TIMEOUT_MS;
    while (isAlive(running.pid)) {
      if (Date.now() > deadline) throw new Error(`nimis (pid ${running.pid}) didn't quit within ${QUIT_TIMEOUT_MS / 1000} seconds. Quit it, then run this again.`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  launchWhenExited(root, built.dir, null);
  recordLaunch(root, built);
  console.log("Started nimis.");
}

main().catch((err: unknown) => {
  console.error(`\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
