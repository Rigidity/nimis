// The filesystem transaction is separate from LaunchServices so it can be
// exercised with temporary directories and no process or GUI access.
import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";

export function identity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isDirectory()) throw Error("Expected an app directory at " + path);
  return stat.dev + "/" + stat.ino;
}

export async function replace({ stage, target, original, commit, validate, running, open, ready, stop }) {
  const backup = join(stage, "previous.app");
  const next = join(stage, "nimis.app");
  const unchanged = () => identity(target) === original;
  if (!unchanged()) throw Error("Install location changed during handoff");
  if (original) validate(target);
  if (running()) throw Error("nimis is already running");

  let saved = false;
  let published = "";
  try {
    if (commit) {
      validate(next, commit);
      const candidate = identity(next);
      if (!candidate || !unchanged() || running()) throw Error("Install changed during validation");
      if (original) {
        renameSync(target, backup);
        saved = true;
      }
      if (identity(target)) throw Error("Destination occupied");
      renameSync(next, target);
      published = candidate;
    }
    if (!identity(target) || identity(target) !== (published || original)) throw Error("Install changed before launch");
    open(false);
    if (!await ready()) throw Error("nimis did not report ready");
  } catch (error) {
    if (saved) {
      // Only move the app we published. Never signal another launch or
      // overwrite a new occupant, even if it has the same bundle identifier.
      if (published && identity(target) === published) {
        await stop();
        if (running() || identity(target) !== published) throw Error("Cannot safely roll back. Backup: " + backup);
        renameSync(target, join(stage, "failed.app"));
      }
      if (identity(target) || identity(backup) !== original) throw Error("Cannot restore backup at " + backup);
      renameSync(backup, target);
    }
    if (original && unchanged() && !running()) {
      validate(target);
      open(true);
    }
    throw error;
  }
}
