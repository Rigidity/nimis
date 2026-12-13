// Run under plain Node, outside the bundle being replaced. "install" only
// publishes a first install. "prepare" returns before the caller quits.
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, root, waitPid, id, commit, installed, destinationAtStart] = process.argv.slice(2);
if (process.platform !== "darwin") throw Error("Requires macOS");
const smoke = process.env.NIMIS_SMOKE_DIR;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const resources = app => join(app, "Contents/Resources/app");
const present = path => !!lstatSync(path, { throwIfNoEntry: false });
function destination() {
  if (smoke) return join(smoke, "nimis.app");
  const system = "/Applications/nimis.app";
  const local = join(homedir(), "Applications/nimis.app");
  if (present(system) && present(local)) throw Error("Found two nimis installations. Resolve the duplicate first.");
  if (present(local)) return local;
  if (!present(system)) {
    try { accessSync("/Applications", constants.W_OK); }
    catch { return local; }
  }
  return system;
}

function validate(app, expected) {
  if (!lstatSync(app).isDirectory() ||
      run("/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", join(app, "Contents/Info.plist")) !== "com.rigidity.nimis")
    throw Error(`Refusing to replace ${app}`);
  const dir = resources(app);
  const build = JSON.parse(readFileSync(join(dir, "build.json")));
  if (expected && build.commit !== expected) throw Error("Build changed since approval");
  accessSync(join(app, "Contents/MacOS/nimis"), constants.X_OK);
  for (const file of ["out/main/index.js", "out/main/backend.js", "out/preload/index.cjs", "out/renderer/index.html", "assets/icon-512.png"])
    accessSync(join(dir, file));
  run("/usr/bin/codesign", "--verify", "--strict", "--deep", app);
}

const target = destination();
if (mode === "apply" && destinationAtStart !== target) throw Error("Install location changed");
const token = "--nimis-launch=" + randomUUID();
const parent = dirname(target);
const lock = join(parent, ".nimis-update.lock");
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function open(fallback) {
  const env = { NIMIS_RUN_DIR: root, NIMIS_LAUNCH_WATCHED: "1", NIMIS_LAUNCH_ID: id,
    NIMIS_LAUNCH_FELL_BACK: fallback ? "1" : "0", ...(smoke ? { NIMIS_SMOKE_DIR: smoke } : {}) };
  const args = Object.entries(env).flatMap(([key, value]) => ["--env", key + "=" + value]);
  run("/usr/bin/open", "-n", ...args, target, "--args", token);
}

// Only signal a timed-out process running the exact new executable.
function pids(owned = false) {
  const binary = join(target, "Contents/MacOS/nimis");
  // Never buffer unrelated command lines. The entire process table can
  // exceed Node's output limit and may contain other applications' secrets.
  let matches;
  try { matches = run("/usr/bin/pgrep", "-x", "nimis"); }
  catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  return matches.split("\n").filter(pid => {
    try {
      if (run("/bin/ps", "-p", pid, "-o", "comm=") !== binary) return false;
      return !owned || run("/bin/ps", "-p", pid, "-o", "command=").split(/\s+/).includes(token);
    } catch (error) {
      if (error.status === 1) return false; // Exited during the check.
      throw error;
    }
  }).map(Number);
}
async function ready() {
  for (let i = 0; i < 450; i++) {
    await sleep(200);
    try {
      const record = JSON.parse(readFileSync(join(root, "nimis.pid")));
      if (record.dir === resources(target) && alive(record.pid) && pids(true).includes(record.pid)) return true;
    } catch { /* No ready record yet. */ }
  }
  return false;
}

async function replace(stage) {
  const backup = join(stage, "previous.app");
  const next = join(stage, "nimis.app");
  while (+waitPid && alive(+waitPid)) await sleep(200);
  if (pids().length) throw Error("nimis is already running");
  const replacing = present(next);
  try {
    if (present(target)) validate(target);
    if (replacing) {
      validate(next, commit);
      if (present(target)) renameSync(target, backup);
      renameSync(next, target);
    }
    open(false);
    if (!await ready()) throw Error("nimis did not report ready");
  } catch (error) {
    console.error(error);
    if (present(backup)) {
      if (present(target)) {
        if (present(next)) throw Error("Destination changed during update");
        for (const pid of pids(true)) process.kill(pid, "SIGTERM");
        for (let i = 0; i < 50 && pids().length; i++) await sleep(200);
        for (const pid of pids(true)) process.kill(pid, "SIGKILL");
        if (pids().some(pid => !pids(true).includes(pid))) throw Error("Another instance is running. Backup: " + backup);
        renameSync(target, join(stage, "failed.app"));
      }
      renameSync(backup, target);
    }
    if (present(target) && !pids().length) open(true);
    throw error;
  }
  rmSync(stage, { recursive: true });
}

if (mode === "apply") {
  if (dirname(import.meta.dirname) !== parent || !import.meta.dirname.startsWith(join(parent, ".nimis-")))
    throw Error("Expected a staging folder");
  process.send?.("ready");
  process.disconnect?.();
  try { await replace(import.meta.dirname); }
  finally { rmSync(lock, { recursive: true }); }
} else {
  if (!["prepare", "install"].includes(mode)) throw Error("Expected install or prepare");
  mkdirSync(parent, { recursive: true });
  mkdirSync(lock);
  let delegated = false;
  try {
    if (present(target)) {
      if (mode === "install") throw Error(`${target} already exists. Use relaunch to update.`);
      validate(target);
    }
    if (installed && installed !== resources(target)) throw Error("Running bundle is outside the install location");
    const stage = mkdtempSync(join(parent, ".nimis-"));
    const next = join(stage, "nimis.app");
    try {
      if (!installed || commit) {
        run("/bin/cp", "-cR", resolve("dist/mac/nimis.app"), next);
        validate(next, commit);
      }
      if (mode === "install") {
        if (present(target)) throw Error("Destination changed during install");
        renameSync(next, target);
        console.log("Installed", target);
      } else {
        const helper = join(stage, "apply.mjs");
        copyFileSync(import.meta.filename, helper);
        const child = spawn(process.execPath, [helper, "apply", root, waitPid, id, commit, installed, target], {
          detached: true, cwd: stage, stdio: ["ignore", "inherit", "inherit", "ipc"],
        });
        await new Promise((ok, fail) => {
          child.once("message", ok).once("error", fail).once("exit", () => fail(Error("Updater failed to start")));
        });
        child.unref();
        delegated = true;
      }
    } finally {
      if (!delegated) rmSync(stage, { recursive: true });
    }
  } finally {
    if (!delegated) rmSync(lock, { recursive: true });
  }
}
