// The filesystem transaction is separate from LaunchServices so it can be
// exercised with temporary directories and no process or GUI access.
import { buildSeal, verifySigner } from "./mac-signing.mjs";
import { appName, findInstallation, identity, replacementName } from "./mac-app.mjs";
import { mkdirSync, renameSync, rmdirSync } from "node:fs";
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

// Linux (install-linux.mjs) has one fixed location, so it passes its own find and name.
export async function replace({ stage, target, roots, original, commit, validate, running, open, ready, stop,
  find = () => findInstallation(roots), name }) {
  const backup = join(stage, "previous.app");
  const next = join(stage, name ?? appName);
  let launch = target;
  const unchanged = () => find() === (original ? target : undefined) && identity(target) === original;
  if (!unchanged()) throw Error("Install location changed during handoff");
  if (original) validate(target);
  if (running(target)) throw Error("Nimis is already running");

  let saved = false;
  let published = "";
  try {
    if (commit) {
      const candidate = identity(next);
      validate(next, commit);
      launch = join(dirname(target), name ?? replacementName(next));
      if (!candidate || running(target) || !unchanged() || identity(next) !== candidate) throw Error("Install changed during validation");
      if (original) {
        publish(target, backup);
        saved = true;
      }
      if (find()) throw Error("Destination occupied");
      publish(next, launch);
      published = candidate;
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
        if (identity(launch) !== published) throw Error("Cannot restore backup at " + backup);
        await stop(launch);
        if (running(launch) || identity(launch) !== published) throw Error("Cannot safely roll back. Backup: " + backup);
        publish(launch, join(stage, "failed.app"));
      }
      if (find() || identity(backup) !== original) throw Error("Cannot restore backup at " + backup);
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
