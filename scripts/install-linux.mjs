// The Linux counterpart of install-mac.mjs, sharing its swap and rollback (mac-update.mjs). Runs under
// plain Node, outside the app being replaced. "install" only publishes a first install. "prepare"
// stages and checks the approved build, then returns before the caller quits.
import { identity } from "./mac-app.mjs";
import { publish, replace } from "./mac-update.mjs";
import { appImage, desktopEntry, validate } from "./linux-app.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, runRoot, waitPid, id, commit, installed, seal, original] = process.argv.slice(2);
if (process.platform !== "linux" || process.arch !== "x64") throw Error("Requires Linux on x64");
if (!["install", "prepare", "apply"].includes(mode)) throw Error("Expected install or prepare");

const home = join(homedir(), ".local/opt/nimis");
mkdirSync(home, { recursive: true });
// Electron reports its real path.
const root = realpathSync(home);
const app = join(root, "app");
const launcher = join(root, "nimis-launch");
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/**
 * Whether Nimis runs from `dir`. An AppImage's own process serves its files for as long as anything
 * from it runs, and the kernel keeps that process's path right when the folder moves.
 */
function running(dir) {
  return readdirSync("/proc").some(pid => {
    try { return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/exe`) === appImage(dir); }
    catch { return false; } // Exited, or another user's.
  });
}
/** Gives the app up to `seconds` to be gone. */
async function gone(dir, seconds) {
  for (let i = 0; i < seconds * 5 && running(dir); i++) await sleep(200);
  return !running(dir);
}

// flock locks the open file, which the updater inherits. The kernel lets go when the last holder
// exits, however it ends, so a crash can't leave a stale lock.
function lock() {
  const fd = openSync(join(root, "update.lock"), "a");
  if (spawnSync("flock", ["-w", "10", "3"], { stdio: ["ignore", "inherit", "inherit", fd] }).status !== 0)
    throw Error("Another Nimis update is in progress");
  return fd;
}
// The installed version has started, so nothing goes back to the one before it any more. A rename
// that a power cut undoes leaves the old version to go back to, never neither.
function settle() {
  for (const name of readdirSync(root).filter(name => name.startsWith(".stage-"))) {
    const previous = join(root, name, "previous.app");
    if (identity(previous)) renameSync(previous, join(root, name, "replaced.app"));
  }
}
// Puts back a version an interrupted update left aside, and clears what's left of it.
function recover(script) {
  execFileSync("/bin/sh", [script, "--recover", root], { cwd: root, stdio: "inherit" });
}
/** Replaces the launcher in one step: a menu click may be running it. */
function installLauncher() {
  const next = launcher + ".new";
  copyFileSync(join(app, "launch.sh"), next);
  renameSync(next, launcher);
}
function installMenuEntry() {
  const applications = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "applications");
  mkdirSync(applications, { recursive: true });
  writeFileSync(join(applications, "nimis.desktop"), desktopEntry(launcher, join(app, "icon.png")));
}
/** What has to be set up once before Nimis can start, or nothing. */
const setupProblem = script => spawnSync("/bin/sh", [script, "--check", root], { encoding: "utf8" }).stdout;

let child;
function open(fallback, dir) {
  child = spawn(appImage(dir), [], {
    cwd: root, detached: true, stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, NIMIS_RUN_DIR: runRoot, NIMIS_LAUNCH_WATCHED: "1", NIMIS_LAUNCH_ID: id, NIMIS_LAUNCH_FELL_BACK: fallback ? "1" : "0" },
  });
  child.on("error", error => console.error(error));
  child.unref();
}
const exited = () => !child.pid || child.exitCode !== null || child.signalCode !== null;
async function ready(dir) {
  for (let i = 0; i < 450 && !exited(); i++) {
    await sleep(200);
    try {
      const record = JSON.parse(readFileSync(join(runRoot, "nimis.pid"), "utf8"));
      if (record.pid === child.pid && record.dir === dir && !exited()) return true;
    } catch { /* No ready record yet. */ }
  }
  return false;
}
async function stop(dir) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!exited()) child.kill(signal);
    if (await gone(dir, 15)) return;
  }
}

if (mode === "apply") {
  const stage = import.meta.dirname;
  if (dirname(stage) !== root) throw Error("Expected a staging folder");
  process.send("ready");
  process.disconnect();
  try {
    const deadline = Date.now() + 120_000;
    while (+waitPid && alive(+waitPid)) {
      if (Date.now() > deadline) throw Error("Previous Nimis did not exit. Update cancelled.");
      await sleep(200);
    }
    if (!await gone(app, 15)) {
      // It quit, but something it started still holds its files open. Don't leave nothing running.
      open(true, app);
      throw Error("Nimis's files are still in use. Update cancelled.");
    }
    await replace({
      stage, target: app, original, commit, running, open, ready, stop,
      name: "app", find: () => identity(app) ? app : undefined, publishedName: () => "app",
      validate: (dir, expected) => validate(dir, expected, expected ? seal : undefined),
    });
    settle();
    if (commit) installLauncher();
  } finally {
    recover(launcher);
  }
} else {
  // Nimis shows what goes wrong here, so leave out the stack.
  process.on("uncaughtException", error => {
    console.error(error.message);
    process.exit(1);
  });
  const held = lock();
  const scripts = import.meta.dirname;
  const script = join(scripts, "linux/launch.sh");
  // The installed app is running and asked for this.
  if (installed && identity(app) && realpathSync(installed) === app) settle();
  recover(script);
  const before = identity(app);
  if (mode === "install") {
    if (before) {
      // An install that was cut off may lack these.
      validate(app);
      installLauncher();
      installMenuEntry();
      throw Error(`${app} already exists. Use npm run relaunch to update it.`);
    }
  } else {
    if (!before) throw Error(`Nimis isn't installed in ${app}`);
    validate(app);
    if (installed && realpathSync(installed) !== app) throw Error("Running app is outside the install location");
    if (commit && !seal) throw Error("Missing the approved build's checksum");
    // Before the caller quits: neither version could start. A checkout has a profile of its own.
    const problem = setupProblem(script);
    if (problem) throw Error(problem);
  }
  const stage = mkdtempSync(join(root, ".stage-"));
  let delegated = false;
  try {
    const next = join(stage, "app");
    if (mode === "install" || commit) {
      execFileSync("cp", ["-a", "--reflink=auto", resolve("dist/linux/app"), next], { stdio: "inherit" });
      validate(next, commit, seal);
      // On disk before anything is moved, so a power cut can't leave a moved but empty app.
      execFileSync("sync", ["-f", next]);
    }
    if (mode === "install") {
      publish(next, app);
      installLauncher();
      installMenuEntry();
      console.log(`Installed ${app}. Quit any Nimis running from a checkout, then open Nimis from the app menu.`);
      const problem = setupProblem(launcher);
      if (problem) console.log("\n" + problem);
    } else {
      cpSync(scripts, stage, { recursive: true });
      const updater = spawn(process.execPath, [join(stage, "install-linux.mjs"), "apply", runRoot, waitPid, id, commit, installed, seal, before], {
        detached: true, cwd: root, stdio: ["ignore", "inherit", "inherit", "ipc", held],
      });
      await new Promise((ok, fail) => {
        updater.once("message", ok).once("error", fail).once("exit", () => fail(Error("Updater failed to start")));
      });
      updater.unref();
      delegated = true;
    }
  } finally {
    if (!delegated) rmSync(stage, { recursive: true, force: true });
  }
}
