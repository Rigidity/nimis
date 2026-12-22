import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/** How a case-insensitive filesystem compares names: ignoring case and Unicode normalization. */
const foldName = (path: string) => path.normalize().toLowerCase();

/**
 * Whether `path` is `root` or inside it, for guards that keep Nimis out of a folder. Both must have
 * their symlinks resolved. Paths that differ only in case or normalization name the same folder on
 * macOS. On Linux that depends on each folder along the way, so they count as the same one unless the
 * filesystem shows otherwise (see differentNames).
 */
export function insideFolder(path: string, root: string, fold = foldName, platform: NodeJS.Platform = process.platform): boolean {
  const child = fold(path);
  const parent = fold(root);
  if (child !== parent && !child.startsWith(parent + sep)) return false;
  if (platform !== "linux") return true;
  // Folding keeps separators, so the parts line up.
  const parts = path.split(sep);
  return !root.split(sep).some((name, i, names) => name !== parts[i] && differentNames(names.slice(0, i).join(sep) || sep, name, parts[i]!));
}

/**
 * Whether two spellings of a name are certainly different entries of `folder`: only one exists, or the
 * folder lists both. Inode numbers wouldn't do: network and FUSE filesystems can give one file several.
 * When neither exists, or the filesystem won't say, this is false.
 */
function differentNames(folder: string, a: string, b: string): boolean {
  try {
    const [hasA, hasB] = [exists(join(folder, a)), exists(join(folder, b))];
    if (hasA !== hasB) return true;
    if (!hasA) return false;
    const names = readdirSync(folder);
    return names.includes(a) && names.includes(b);
  } catch {
    return false;
  }
}

/** Throws for anything but a missing entry, such as a folder that can't be searched. */
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
