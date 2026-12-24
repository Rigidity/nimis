// The filesystem transaction is separate from LaunchServices so it can be
// exercised with temporary directories and no process or GUI access.
import { buildSeal, verifySigner } from "./mac-signing.mjs";
import { appName, findInstallation, identity, replacementName } from "./mac-app.mjs";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// rename alone can overwrite an existing empty directory. Reserve the
// destination exclusively first, including when restoring a backup.
export function publish(source, destination) {
  mkdirSync(destination);
  const reservation = identity(destination);
  try {
    renameSync(source, destination);
  } catch (error) {
    if (identity(destination) === reservation) rmdirSync(destination);
    throw error;
  }
}

// macOS's own call for this, which Node lacks. 2 is RENAME_SWAP.
const SWAP = `function run([a, b]) {
  ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
  if ($.renamex_np(a, b, 2) !== 0) throw Error("renamex_np failed");
}`;

// Swaps two apps in one step, so an update cut off at any point leaves one installed. False if it
// couldn't, with both where they were.
export function exchange(a, b) {
  const [first, second] = [identity(a), identity(b)];
  try {
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", SWAP, a, b], { stdio: "pipe", timeout: 30_000 });
  } catch (error) {
    console.error(`Couldn't swap the apps in one step: ${error.message}`);
  }
  // Go by where they are, whatever it reported.
  if (identity(a) === second && identity(b) === first) return true;
  if (identity(a) === first && identity(b) === second) return false;
  throw Error(`Install changed during the swap. Check ${a} and ${b}.`);
}

const lockFolder = parent => join(parent, ".nimis-update.lock");
const O_EXLOCK = 0x20; // macOS: open and flock in one step.

// The system holds the lock for as long as this process, or the updater it's passed to, has the file
// open. It lets go however they end, so a crash can't leave a lock that looks held, and one whose owner
// is alive is never taken. Older versions go by the folder alone, so one without the file may be theirs.
export function takeLock(parent) {
  const lock = lockFolder(parent);
  const file = join(lock, "held");
  const busy = "Another Nimis update is in progress";
  let created = true;
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    created = false;
  }
  let fd;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK | (created ? constants.O_CREAT | constants.O_EXCL : 0));
  } catch (error) {
    // Someone else got it first, so the folder is theirs now.
    if (error.code === "EAGAIN") throw Error(busy);
    if (created) rmdirSync(lock);
    if (error.code === "ENOENT")
      throw Error(`${busy}, or an older version of Nimis left ${lock} behind. If no update is running, delete that folder and try again.`);
    throw error;
  }
  // Its owner may have finished and removed it as this opened it.
  if (lstatSync(file, { throwIfNoEntry: false })?.ino !== fstatSync(fd).ino) {
    closeSync(fd);
    throw Error(busy);
  }
  return fd;
}

// Only for the lock's owner. Removed before it's let go, so nobody takes it in between.
export function releaseLock(parent, fd) {
  rmSync(lockFolder(parent), { recursive: true });
  if (fd !== undefined) closeSync(fd);
}

// The staging folders updates left in `parent`, newest first.
function stages(parent) {
  if (!existsSync(parent)) return [];
  return readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\.nimis-[A-Za-z0-9]{6}$/.test(entry.name))
    .map(entry => join(parent, entry.name))
    .sort((a, b) => lstatSync(b).birthtimeMs - lstatSync(a).birthtimeMs);
}
const isEmpty = dir => !readdirSync(dir).length;

// The previous versions cut-off updates set aside in `parent`, newest first.
export const setAside = parent => stages(parent).map(stage => join(stage, "previous.app")).filter(app => identity(app) && !isEmpty(app));

// Puts back the version a cut-off update set aside, if no Nimis is installed. The caller holds the
// lock. Never touches an installed app, only the empty folder publish reserves for one.
export function restorePrevious({ parent, find, validate }) {
  const reserved = find();
  if (reserved) {
    if (dirname(reserved) !== parent || !isEmpty(reserved)) return undefined;
    rmdirSync(reserved);
  }
  for (const previous of setAside(parent)) {
    const original = identity(previous);
    try {
      validate(previous);
    } catch (error) {
      console.error(`Can't put back ${previous}: ${error.message}`);
      continue;
    }
    if (find() || identity(previous) !== original) throw Error("Install changed during repair");
    const app = join(parent, replacementName(previous));
    publish(previous, app);
    return app;
  }
}

// Removes what earlier updates left in `parent`, once a version has started since (see confirmStarted
// in relaunch.ts). The caller holds the lock and has checked the installed app.
export function clearStarted(parent) {
  for (const stage of stages(parent)) {
    if (!existsSync(join(stage, "started"))) continue;
    try {
      // First, while "started" still says it isn't needed.
      rmSync(join(stage, "previous.app"), { recursive: true, force: true });
      rmSync(stage, { recursive: true });
    } catch (error) {
      console.error(`Couldn't remove ${stage}: ${error.message}`);
    }
  }
}

// Only the previous installation can be ad hoc. A validly signed replacement
// must still be the exact bundle the parent handed off before quitting.
export function handoffValidator(validate, pin, seal, verify = verifySigner, readSeal = buildSeal) {
  return (app, expected) => {
    validate(app, expected);
    if (expected) {
      verify(app, pin);
      if (readSeal(app, pin) !== seal) throw Error("Signed app changed during handoff");
    } else if (pin) verify(app, pin, true);
  };
}

// What the app is told as it opens. It's watched only if replace would put the previous version back:
// otherwise it carries on without the record ready() waits for, as nothing takes its place.
export function launchEnv({ runRoot, id, fallback, commit, original }) {
  return { NIMIS_RUN_DIR: runRoot, NIMIS_LAUNCH_ID: id, NIMIS_LAUNCH_FELL_BACK: fallback ? "1" : "0",
    ...(commit && original && !fallback ? { NIMIS_LAUNCH_WATCHED: "1" } : {}),
    ...(commit && fallback ? { NIMIS_LAUNCH_FAILED_UPDATE: "1" } : {}) };
}

// Linux (install-linux.mjs) has one fixed location, so it passes its own find and name. Without `swap`,
// or where it can't be used, there's no app for a moment between two moves (see restorePrevious).
export async function replace({ stage, target, roots, original, commit, validate, running, open, ready, stop,
  find = () => findInstallation(roots), name, swap }) {
  const backup = join(stage, "previous.app");
  const next = join(stage, name ?? appName);
  let launch = target;
  const unchanged = () => find() === (original ? target : undefined) && identity(target) === original;
  if (!unchanged()) throw Error("Install location changed during handoff");
  if (original) validate(target);
  if (running(target)) throw Error("Nimis is already running");

  // Where the previous version is, once it's out of the way.
  let saved = "";
  let published = "";
  try {
    if (commit) {
      const candidate = identity(next);
      validate(next, commit);
      launch = join(dirname(target), name ?? replacementName(next));
      if (!candidate || running(target) || !unchanged() || identity(next) !== candidate) throw Error("Install changed during validation");
      // The swap keeps the filename, so a new one takes two moves.
      if (original && launch === target && swap?.(target, next)) {
        published = candidate;
        saved = next;
        publish(next, backup);
        saved = backup;
      } else {
        if (original) {
          publish(target, backup);
          saved = backup;
        }
        if (find()) throw Error("Destination occupied");
        publish(next, launch);
        published = candidate;
      }
    }
    const expected = published || original;
    const intact = () => expected && find() === launch && identity(launch) === expected;
    if (!intact()) throw Error("Install changed before launch");
    open(false, launch);
    if (!await ready(launch)) throw Error("Nimis did not report ready");
    if (!intact()) throw Error("Install changed during launch");
  } catch (error) {
    if (saved) {
      // Only move the app we published. Never signal another launch or
      // overwrite a new occupant, even if it has the same bundle identifier.
      if (published) {
        if (identity(launch) !== published) throw Error("Cannot restore backup at " + saved);
        await stop(launch);
        if (running(launch) || identity(launch) !== published) throw Error("Cannot safely roll back. Backup: " + saved);
      }
      if (identity(saved) !== original) throw Error("Cannot restore backup at " + saved);
      const failed = join(stage, "failed.app");
      if (published && launch === target && swap?.(target, saved)) {
        try { publish(saved, failed); }
        catch (error) { console.error(`Couldn't rename ${saved}: ${error.message}`); } // Only a tidier name.
      } else {
        if (published) publish(launch, failed);
        if (find()) throw Error("Cannot restore backup at " + saved);
        publish(saved, target);
      }
    }
    if (original && unchanged() && !running(target)) {
      validate(target);
      if (unchanged()) open(true, target);
    }
    throw error;
  }
  if (saved && identity(backup) !== original) throw Error("Backup changed during launch");
}
