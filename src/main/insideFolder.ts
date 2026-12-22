import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

/** A path as a case-insensitive filesystem compares it: ignoring case and Unicode normalization. */
export const foldPath = (path: string) => path.normalize().toLowerCase();

/**
 * Whether `path` is `root` or inside it, for guards that keep Nimis out of a folder. Resolve symlinks
 * in both first. On macOS, paths that differ only by `macFold` name the same folder. On Linux that
 * depends on each folder along the way, so paths that differ only in case or normalization still do
 * unless the filesystem shows otherwise (see differentFolders).
 */
export function insideFolder(path: string, root: string, macFold = foldPath, platform: NodeJS.Platform = process.platform): boolean {
  // Lowercasing can leave letters that compose (J̌ has no composed form, but ǰ does), so normalize again.
  const fold = platform === "linux" ? (p: string) => foldPath(p).normalize() : macFold;
  const child = fold(path);
  const parent = fold(root);
  if (child !== parent && !child.startsWith(parent + sep)) return false;
  if (platform !== "linux") return true;
  // Folding keeps separators, so the names line up.
  const names = path.split(sep);
  let folder: string = sep;
  for (const [i, name] of root.split(sep).entries()) {
    if (name !== names[i] && differentFolders(folder, name, names[i]!)) return false;
    folder = join(folder, name);
  }
  return true;
}

/**
 * Whether two spellings of a name are certainly different folders in `parent`: only one exists, or
 * `parent` lists both. False when neither exists, when either is a symlink (which may lead to the
 * other), when both are one folder (a bind mount, or a mount that ignores the case of names it lists),
 * or when the filesystem won't say. Differing inode numbers alone prove nothing: network and FUSE
 * filesystems can give one folder several.
 */
function differentFolders(parent: string, a: string, b: string): boolean {
  try {
    const [first, second] = [a, b].map((name) => lstatSync(join(parent, name), { throwIfNoEntry: false }));
    if (first?.isSymbolicLink() || second?.isSymbolicLink()) return false;
    if (!first || !second) return !!(first || second);
    if (first.dev === second.dev && first.ino === second.ino) return false;
    const names = readdirSync(parent);
    return names.includes(a) && names.includes(b);
  } catch {
    return false;
  }
}

/**
 * Whether `path` is `root` or inside it, also under another name for the same folder: a Mac reaches every
 * folder through /System/Volumes/Data too, and takes a long s for an s. `path` has its links resolved.
 */
export function withinFolder(path: string, root: string): boolean {
  return insideFolder(path, root) || identities(path).includes(identities(root)[0]!);
}

/** What identifies `path` and each folder above it: its inode, or the closest one there and the missing names below that. */
function identities(path: string): string[] {
  const missing: string[] = [];
  let folder = path;
  while (!inode(folder) && dirname(folder) !== folder) {
    missing.unshift(foldPath(basename(folder).toUpperCase()));
    folder = dirname(folder);
  }
  const all = missing.map((_, i) => [inode(folder), ...missing.slice(0, missing.length - i)].join(sep));
  for (; ; folder = dirname(folder)) {
    all.push(inode(folder));
    if (dirname(folder) === folder) return all;
  }
}

function inode(path: string): string {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return "";
  }
}
