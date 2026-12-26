// Linux CI smoke: starts the built app from this checkout under a disposable profile (NIMIS_SMOKE_DIR),
// checks relaunch would recognize it and its backend as the database's owners, hands over to a new
// start of the checkout through the launcher relaunch uses for slots (no slot is built), then quits. Run after `pnpm run build`, under a display:
//   xvfb-run -a node_modules/.bin/tsx test/linux-smoke.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseOwners, electronBinary, launchWhenExited, processesUsing, readPidFile } from "../src/main/relaunch";

const smoke = mkdtempSync(join(tmpdir(), "nimis-linux-smoke-"));
process.env.NIMIS_SMOKE_DIR = smoke;
process.once("exit", () => {
  try {
    rmSync(smoke, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    // An Electron helper may still be writing there; that mustn't fail the smoke.
    console.warn(`Couldn't delete ${smoke}: ${(err as Error).message}`);
  }
});
const run = join(smoke, "run");
const database = join(smoke, "profile", "nimis.db");
const checkout = process.cwd();

/** Waits for `check` to return something other than null or false. */
async function until<T>(what: string, check: () => T | null | false | Promise<T | null | false>, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null && value !== false) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const first = spawn(electronBinary(checkout), [checkout], { stdio: "inherit" });
let stopping = false;
first.once("exit", (code, signal) => {
  // Only the smoke's own SIGTERM below should end it.
  if (!stopping) {
    console.error(`Electron exited early (code ${code}, signal ${signal})`);
    process.exit(1);
  }
});
const started = await until("the app to start", () => {
  const app = readPidFile(run);
  return app?.pid === first.pid ? app : null;
});
console.log(`Started pid ${started.pid}`);

// The backend (an Electron utility child) holds the database; relaunch must count it as this app's.
const openers = await until("the database to open", () => processesUsing(database).then((pids) => (pids?.length ? pids : null)));
assert(openers.some((pid) => pid !== started.pid), `only the main process ${started.pid} has the database open; expected its backend`);
const owners = await databaseOwners(openers, started.pid);
assert.deepEqual([...owners].sort(), [...openers].sort(), `openers ${openers} aren't all owned by ${started.pid}`);
console.log(`Database openers ${openers.join(", ")} belong to the app`);

// Relaunch through the slot launcher: it waits for this app to quit, then starts the checkout again.
await launchWhenExited(run, checkout, started.pid);
stopping = true;
process.kill(started.pid, "SIGTERM");
await until("the first app to quit", () => !alive(started.pid));
const second = await until("the relaunched app to start", () => {
  const app = readPidFile(run);
  return app && app.pid !== started.pid && alive(app.pid) ? app : null;
});
console.log(`Relaunched as pid ${second.pid}`);

process.kill(second.pid, "SIGTERM");
await until("the relaunched app to quit", () => !alive(second.pid));
assert(!existsSync(join(run, "nimis.pid")), "the pid file outlived the app");
console.log("Linux smoke passed");
