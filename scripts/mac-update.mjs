// The filesystem transaction is separate from LaunchServices so it can be
// exercised with temporary directories and no process or GUI access.
import { buildSeal, verifySigner } from "./mac-signing.mjs";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

export function identity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isDirectory()) throw Error("Expected an app directory at " + path);
  return stat.dev + "/" + stat.ino;
}

export const appName = "Nimis.app";
const names = [appName, "nimis.app"];

// On case-insensitive volumes both lookups succeed. Keep the directory
// entry's spelling for restart, process checks and rollback.
export function findInstallation(roots, identify = identity) {
  let found;
  for (const root of roots) {
    const paths = names.map(name => join(root, name));
    const ids = paths.map(path => identify(path));
    if (!ids.some(Boolean)) continue;
    if (found || (ids[0] && ids[1] && ids[0] !== ids[1]))
      throw Error("Found two Nimis installations. Resolve the duplicate first.");
    const entries = readdirSync(root);
    found = paths.find((_, i) => ids[i] && entries.includes(names[i]));
    if (!found) throw Error("Unexpected Nimis filename in " + root);
  }
  return found;
}

// Accept only the other spelling of this same installation, never another
// bundle, symlink or unrelated path supplied by a pid record.
export function matchesPath(path, app, suffix) {
  return names.some(name => {
    const alias = join(dirname(app), name);
    if (path !== join(alias, suffix)) return false;
    if (alias === app) return true;
    const expected = identity(app);
    return !!expected && identity(alias) === expected;
  });
}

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

export async function replace({ stage, target, roots, original, commit, validate, running, open, ready, stop }) {
  const backup = join(stage, "previous.app");
  const next = join(stage, appName);
  const launch = commit ? join(dirname(target), appName) : target;
  const unchanged = () => findInstallation(roots) === (original ? target : undefined) && identity(target) === original;
  if (!unchanged()) throw Error("Install location changed during handoff");
  if (original) validate(target);
  if (running(target)) throw Error("Nimis is already running");

  let saved = false;
  let published = "";
  try {
    if (commit) {
      const candidate = identity(next);
      validate(next, commit);
      if (!candidate || running(target) || !unchanged() || identity(next) !== candidate) throw Error("Install changed during validation");
      if (original) {
        publish(target, backup);
        saved = true;
      }
      if (findInstallation(roots)) throw Error("Destination occupied");
      publish(next, launch);
      published = candidate;
    }
    const expected = published || original;
    const intact = () => expected && findInstallation(roots) === launch && identity(launch) === expected;
    if (!intact()) throw Error("Install changed before launch");
    open(false, launch);
    if (!await ready(launch)) throw Error("Nimis did not report ready");
    if (!intact()) throw Error("Install changed during launch");
  } catch (error) {
    if (saved) {
      // Only move the app we published. Never signal another launch or
      // overwrite a new occupant, even if it has the same bundle identifier.
      if (published && identity(launch) === published) {
        await stop(launch);
        if (running(launch) || identity(launch) !== published) throw Error("Cannot safely roll back. Backup: " + backup);
        publish(launch, join(stage, "failed.app"));
      }
      if (findInstallation(roots) || identity(backup) !== original) throw Error("Cannot restore backup at " + backup);
      publish(backup, target);
    }
    if (original && unchanged() && !running(target)) {
      validate(target);
      if (unchanged()) open(true, target);
    }
    throw error;
  }
  if (saved && identity(backup) !== original) throw Error("Backup changed during launch");
}
