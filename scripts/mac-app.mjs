import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export function identity(path) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "";
  if (!stat.isDirectory()) throw Error("Expected an app directory at " + path);
  return stat.dev + "/" + stat.ino;
}

export const appName = "Nimis.app";
const names = [appName, "nimis.app"];

// The updater embedded in older signed builds requires a literal lowercase
// path. Check the validated package without executing any of its scripts.
export function replacementName(app) {
  const module = join(app, "Contents/Resources/app/scripts/mac-app.mjs");
  return lstatSync(module, { throwIfNoEntry: false })?.isFile() ? appName : "nimis.app";
}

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
