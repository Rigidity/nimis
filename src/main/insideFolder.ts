import { lstatSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/** A path as a case-insensitive filesystem compares it: ignoring case and Unicode normalization. */
export const foldPath = (path: string) => path.normalize().toLowerCase();

/**
 * Whether `path` is `root` or inside it, for guards that keep Nimis out of a folder. Resolve symlinks
 * in both first. Off Linux, paths that differ only by `fold` name the same folder. On Linux that
 * depends on each folder along the way, so they still do unless the filesystem shows otherwise (see
 * differentFolders).
 */
export function insideFolder(path: string, root: string, fold = foldPath, platform: NodeJS.Platform = process.platform): boolean {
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
 * `parent` lists both. Inode numbers wouldn't do: network and FUSE filesystems can give one file
 * several. False when neither exists, when either is a symlink (which may lead to the other), or when
 * the filesystem won't say.
 */
function differentFolders(parent: string, a: string, b: string): boolean {
  try {
    const [first, second] = [a, b].map((name) => lstatSync(join(parent, name), { throwIfNoEntry: false }));
    if (first?.isSymbolicLink() || second?.isSymbolicLink()) return false;
    if (!first || !second) return !!first !== !!second;
    const names = readdirSync(parent);
    return names.includes(a) && names.includes(b);
  } catch {
    return false;
  }
}
