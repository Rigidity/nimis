// Run under plain Node, outside the bundle being replaced. "install" only
// publishes a first install. "prepare" returns before the caller quits.
import { bundleId, buildSeal, configuredSigner, signApproved, verifySigner } from "./mac-signing.mjs";
import { appName, findInstallation, identity, matchesPath } from "./mac-app.mjs";
import { clearStarted, exchange, handoffValidator, launchEnv, publish, releaseLock, replace, restorePrevious, setAside, takeLock } from "./mac-update.mjs";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, root, waitPid, id, commit, installed, seal, destinationAtStart, original] = process.argv.slice(2);
if (process.platform !== "darwin") throw Error("Requires macOS");
if (!["install", "prepare", "apply"].includes(mode)) throw Error("Expected install or prepare");
const smoke = process.env.NIMIS_SMOKE_DIR;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const resources = app => join(app, "Contents/Resources/app");
const present = path => !!lstatSync(path, { throwIfNoEntry: false });
const roots = smoke ? [smoke] : ["/Applications", join(homedir(), "Applications")];
function destination() {
  const existing = findInstallation(roots);
  if (existing) return existing;
  if (!smoke) {
    try { accessSync(roots[0], constants.W_OK); }
    catch { return join(roots[1], appName); }
  }
  return join(roots[0], appName);
}

function validate(app, expected) {
  if (!lstatSync(app).isDirectory() ||
      run("/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", join(app, "Contents/Info.plist")) !== bundleId)
    throw Error(`Refusing to replace ${app}`);
  const dir = resources(app);
  const build = JSON.parse(readFileSync(join(dir, "build.json")));
  if (expected && build.commit !== expected) throw Error("Build changed since approval");
  accessSync(join(app, "Contents/MacOS/nimis"), constants.X_OK);
  for (const file of ["out/main/index.js", "out/main/backend.js", "out/preload/index.cjs", "out/renderer/index.html", "assets/icon-512.png"])
    accessSync(join(dir, file));
  run("/usr/bin/codesign", "--verify", "--strict", "--deep", app);
}

// If an update was cut off with no app installed, puts back the version it had set aside, after the
// same checks as an installed app gets before an update.
function repair() {
  const installed = findInstallation(roots);
  if (installed && readdirSync(installed).length) return undefined;
  for (const parent of roots) {
    if (!setAside(parent).length && !(installed && dirname(installed) === parent)) continue;
    const held = takeLock(parent);
    try {
      const app = restorePrevious({
        parent, find: () => findInstallation(roots),
        validate: previous => { validate(previous); verifySigner(previous, configuredSigner(), true); },
      });
      if (app) return app;
    } finally {
      releaseLock(parent, held);
    }
  }
}

// A restart without replacement needs no key or configuration.
const pin = (mode === "install" || commit) ? configuredSigner() : null;
const restored = mode === "apply" ? undefined : repair();
if (restored) {
  console.log(`Put back ${restored}, which an interrupted update had set aside.`);
  if (mode === "install") {
    console.log("Open it from Finder. To update it, use relaunch.");
    process.exit();
  }
}
const target = destination();
if (mode === "apply" && (destinationAtStart !== target || identity(target) !== original)) throw Error("Install location changed");
const token = "--nimis-launch=" + randomUUID();
const parent = dirname(target);
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function open(fallback, app) {
  const env = { ...launchEnv({ runRoot: root, id, fallback, commit, original }), ...(smoke ? { NIMIS_SMOKE_DIR: smoke } : {}) };
  const args = Object.entries(env).flatMap(([key, value]) => ["--env", key + "=" + value]);
  run("/usr/bin/open", "-n", ...args, app, "--args", token);
}

// Only signal a timed-out process running the exact new executable.
function pids(app, owned = false) {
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
      if (!matchesPath(run("/bin/ps", "-p", pid, "-o", "comm="), app, "Contents/MacOS/nimis")) return false;
      return !owned || run("/bin/ps", "-p", pid, "-o", "command=").split(/\s+/).includes(token);
    } catch (error) {
      if (error.status === 1) return false; // Exited during the check.
      throw error;
    }
  }).map(Number);
}
async function ready(app) {
  for (let i = 0; i < 450; i++) {
    await sleep(200);
    try {
      const record = JSON.parse(readFileSync(join(root, "nimis.pid")));
      if (matchesPath(record.dir, app, "Contents/Resources/app") && alive(record.pid) && pids(app, true).includes(record.pid)) return true;
    } catch { /* No ready record yet. */ }
  }
  return false;
}

async function stop(app) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const pid of pids(app, true)) {
      try { process.kill(pid, signal); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    for (let i = 0; i < 50 && pids(app, true).length; i++) await sleep(200);
  }
}

if (mode === "apply") {
  if (dirname(import.meta.dirname) !== parent || !import.meta.dirname.startsWith(join(parent, ".nimis-")))
    throw Error("Expected a staging folder");
  if (pin && !seal?.startsWith(pin + ":")) throw Error("Configured identity changed during staging");
  process.send?.("ready");
  process.disconnect?.();
  try {
    const deadline = Date.now() + 120_000;
    while (+waitPid && alive(+waitPid)) {
      if (Date.now() > deadline) throw Error("Previous Nimis did not exit. Update cancelled.");
      await sleep(200);
    }
    const stage = import.meta.dirname;
    const validateHandoff = handoffValidator(validate, pin, seal);
    await replace({ stage, target, roots, original, commit, swap: exchange, validate: validateHandoff, running: app => pids(app).length, open, ready, stop });
    rmSync(stage, { recursive: true });
  } finally {
    releaseLock(parent);
  }
} else {
  mkdirSync(parent, { recursive: true });
  const held = takeLock(parent);
  let delegated = false;
  try {
    if (destination() !== target) throw Error("Install location changed");
    const before = identity(target);
    if (before) {
      if (mode === "install") throw Error(`${target} already exists. Use relaunch to update.`);
      validate(target);
      if (pin) verifySigner(target, pin, true);
    }
    if (installed && (!before || !matchesPath(installed, target, "Contents/Resources/app"))) throw Error("Running bundle is outside the install location");
    if (before) clearStarted(parent);
    const stage = mkdtempSync(join(parent, ".nimis-"));
    const next = join(stage, appName);
    try {
      if (pin) {
        run("/bin/cp", "-cR", resolve("dist/mac", appName), next);
        validate(next, commit);
        // Older updaters could silently replace this app with an ad hoc build.
        if (!present(join(resources(next), "scripts/mac-signing.mjs")))
          throw Error("This build predates persistent signing. Bring the signing changes into the branch first.");
        if (mode === "prepare") {
          signApproved(next, pin, seal);
          validate(next, commit);
        }
        verifySigner(next, pin);
      }
      if (mode === "install") {
        if (findInstallation(roots)) throw Error("Destination changed during install");
        publish(next, target);
        console.log("Installed", target);
      } else {
        const helper = join(stage, "apply.mjs");
        copyFileSync(import.meta.filename, helper);
        for (const file of ["mac-app.mjs", "mac-update.mjs", "mac-signing.mjs"])
          copyFileSync(join(import.meta.dirname, file), join(stage, file));
        const signedSeal = pin ? buildSeal(next, pin) : "";
        // Starts writing it to disk before anything is moved, so a power cut is less likely to leave it incomplete.
        run("/bin/sync");
        const child = spawn(process.execPath, [helper, "apply", root, waitPid, id, commit, installed, signedSeal, target, before], {
          detached: true, cwd: stage, stdio: ["ignore", "inherit", "inherit", "ipc", held],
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
    if (!delegated) releaseLock(parent, held);
  }
}
