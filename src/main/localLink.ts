import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import { localLinkPath } from "@shared/localLink";
import { canPreviewLocalText, decodePreview, PREVIEW_BYTES, type TextPreview } from "@shared/textPreview";

/** Only the primary renderer has the Mac preview capability, never its
 * subframes or a page running alongside it in the browser panel. */
export function localLinkSender(
  platform: NodeJS.Platform,
  contents: { mainFrame: object },
  event: { sender: object; senderFrame: object | null },
): boolean {
  return platform === "darwin" && event.sender === contents && event.senderFrame === contents.mainFrame;
}

/** Keep ordinary external links separate from local previews. Electron
 * supplies a serialized absolute URL for each new-window request. */
export function externalLinkAllowed(url: string): boolean {
  return /^(?:https?|mailto|tel|ircs?|xmpp):/i.test(url);
}

/** No path is ever dispatched to its associated application. Quick Look
 * previews the file and Finder selects the directory in its parent. */
export async function viewLocalLink(url: unknown, actions: { preview(path: string): void; reveal(path: string): void }): Promise<void> {
  const path = localLinkPath(url)?.replace(/\/+$/, "");
  if (!path) throw new Error("Invalid local link.");
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error("Can't find or access this item on your Mac.");
  if (info.isDirectory() && !/\.app$/i.test(path)) return actions.reveal(path);
  if (info.isFile() && !(info.mode & 0o111) && /\.(?:jpe?g|png|gif|webp|heic|tiff?|bmp|avif)$/i.test(path)) {
    return actions.preview(path);
  }
  throw new Error("Only folders and supported images can be viewed. Apps, executables and symbolic links are blocked.");
}

const BLOCKED = "This file can't be previewed. Only text files in your home folder or your projects open, never hidden, secret-looking, executable or linked ones.";
const MISSING = "Can't find or access this file on the Mac.";
const NOT_TEXT = "This file isn't UTF-8 text.";

/**
 * A bounded UTF-8 prefix of a file, opened without following a symlink in its last component.
 * `check` sees the open file's stats before anything is read. Failures come back as messages to
 * show the user as they are.
 */
export async function readTextPreview(path: string, check?: (info: Stats) => void): Promise<TextPreview> {
  // Non-blocking, so a pipe or device fails the check rather than hanging the read.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw new Error(e.code === "ELOOP" ? BLOCKED : MISSING);
  });
  try {
    check?.(await handle.stat());
    const buffer = Buffer.alloc(PREVIEW_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer.subarray(length));
      if (!bytesRead) break;
      length += bytesRead;
    }
    try {
      return decodePreview(buffer.subarray(0, length));
    } catch {
      throw new Error(NOT_TEXT);
    }
  } finally {
    await handle.close();
  }
}

/** `path` below `root`, as its parts, or null when it isn't inside it. */
function below(root: string, path: string): string[] | null {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) return null;
  return rel.split(sep);
}

/** How macOS compares names by default: ignoring case and Unicode normalization. */
const folded = (path: string) => path.normalize("NFC").toLowerCase();

/**
 * The start of a text file a message links to, for the Mac and for paired devices. The file must
 * be a regular, non-executable file with a text extension and no secret-looking name
 * (canPreviewLocalText), reached without symlinks, inside the home folder, the worktrees folder or
 * one of `roots` (projects and threads' folders) with no hidden folder or file below it. Below the
 * home folder, only the worktrees folder may be inside a hidden one, and nothing may be in
 * ~/Library, which holds keychains, cookies and app data. A hard link is refused too, since it can
 * give a secret file an innocent name.
 */
export async function previewLocalFile(url: unknown, places: { home: string; worktrees: string; roots: string[] }): Promise<TextPreview> {
  const path = localLinkPath(url);
  if (!path) throw new Error("Invalid local link.");
  if (!canPreviewLocalText(path)) throw new Error(BLOCKED);
  const real = await realpath(path).catch(() => null);
  if (!real) throw new Error(MISSING);
  // A symlink along the way changes the real path. The filesystem's own spelling of a name (its
  // case or Unicode form) doesn't count, and every check below runs on the real path.
  if (folded(real) !== folded(path) || !canPreviewLocalText(real)) throw new Error(BLOCKED);
  const resolve = (root: string) => realpath(root).catch(() => null);
  const home = (await resolve(places.home)) ?? places.home;
  const worktrees = await resolve(places.worktrees);
  const inHome = below(home, real);
  if (inHome?.[0].toLowerCase() === "library") throw new Error(BLOCKED);
  const visible = (parts: string[] | null) => parts !== null && parts.every((part) => !part.startsWith("."));
  // A project in a hidden folder of the home (~/.config, say) holds credentials; nimis's own
  // worktrees folder, hidden by default, doesn't.
  if (inHome && !visible(inHome) && !(worktrees && visible(below(worktrees, real)))) throw new Error(BLOCKED);
  const roots = await Promise.all([...new Set([places.worktrees, ...places.roots])].map(resolve));
  if (!visible(inHome) && !roots.some((root) => root && visible(below(root, real)))) throw new Error(BLOCKED);
  return readTextPreview(real, (info) => {
    if (info.isDirectory()) throw new Error("This is a folder, not a file.");
    if (!info.isFile() || info.mode & 0o111 || info.nlink > 1) throw new Error(BLOCKED);
  });
}
