import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import { sniffImageType } from "./attachments";
import { checkThemeImageSize } from "./themeImages";
import { foldPath } from "./insideFolder";
import { canPreviewLocalImage, localLinkPath, localImageSource } from "@shared/localLink";
import { canPreviewLocalText, decodePreview, PREVIEW_BYTES, type TextPreview } from "@shared/textPreview";

/** Only the primary renderer on the `required` platform has its local link capability,
 * never its subframes or a page running alongside it in the browser panel. */
export function localLinkSender(
  platform: NodeJS.Platform,
  contents: { mainFrame: object },
  event: { sender: object; senderFrame: object | null },
  required: "darwin" | "linux" = "darwin",
): boolean {
  return platform === required && event.sender === contents && event.senderFrame === contents.mainFrame;
}

/** Keep ordinary external links separate from local previews. Electron
 * supplies a serialized absolute URL for each new-window request. */
export function externalLinkAllowed(url: string): boolean {
  return /^(?:https?|mailto|tel|ircs?|xmpp):/i.test(url);
}

const localItemPath = (url: unknown): string => {
  const path = localLinkPath(url)?.replace(/\/+$/, "");
  if (!path) throw new Error("Invalid local link.");
  return path;
};

/**
 * On Linux: selects a file or folder in the file manager, without opening it. Electron's request to the
 * desktop portal opens the item for reading, which follows a link, waits on a pipe, and shows the wrong
 * folder when it fails. So only regular files and folders the user can read get that far.
 */
export async function revealLocalLink(url: unknown, reveal: (path: string) => void): Promise<void> {
  const path = localItemPath(url);
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error("Can't find or access this item.");
  if (!info.isFile() && !info.isDirectory()) throw new Error("Only files and folders can be shown, not symbolic links or devices.");
  await access(path, constants.R_OK).catch(() => {
    throw new Error("You don't have permission to read this item.");
  });
  reveal(path);
}

/** No path is ever dispatched to its associated application. Quick Look
 * previews the file and Finder selects the directory in its parent. */
export async function viewLocalLink(url: unknown, actions: { preview(path: string): void; reveal(path: string): void }): Promise<void> {
  const path = localItemPath(url);
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error("Can't find or access this item on this computer.");
  if (info.isDirectory() && !/\.app$/i.test(path)) return actions.reveal(path);
  if (info.isFile() && !(info.mode & 0o111) && /\.(?:jpe?g|png|gif|webp|heic|tiff?|bmp|avif)$/i.test(path)) {
    return actions.preview(path);
  }
  throw new Error("Only folders and supported images can be viewed. Apps, executables and symbolic links are blocked.");
}

const BLOCKED = "This file can't be previewed. Only text files in your home folder or your projects open, never hidden, secret-looking, executable or linked ones.";
const MISSING = "Can't find or access this file on the computer running Nimis.";
const NOT_TEXT = "This file isn't UTF-8 text.";

/**
 * A bounded UTF-8 prefix of a file, opened without following a symlink in its last component.
 * `check` sees the open file's stats before anything is read. Failures come back as messages to
 * show the user as they are.
 */
export async function readTextPreview(path: string, check?: (info: Stats) => void): Promise<TextPreview> {
  const bytes = await readPreview(path, () => PREVIEW_BYTES + 1, check);
  try {
    return decodePreview(bytes);
  } catch {
    throw new Error(NOT_TEXT);
  }
}

export async function readPreview(path: string, lengthFor: (info: Stats) => number, check?: (info: Stats) => void) {
  // Non-blocking, so a pipe or device fails the check rather than hanging the read.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw new Error(e.code === "ELOOP" ? BLOCKED : MISSING);
  });
  try {
    const info = await handle.stat();
    check?.(info);
    const buffer = Buffer.alloc(lengthFor(info));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer.subarray(length));
      if (!bytesRead) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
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

/**
 * Whether resolving `path` to `real` followed a symlink, rather than only finding the filesystem's own
 * spelling of a name (its case or Unicode form), as macOS does. Linux keeps the spelling it's given, so
 * any difference there is a link, even from Notes.md to notes.md.
 */
export function followedLink(path: string, real: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" ? real !== path : foldPath(real) !== foldPath(path);
}

/** `own` is the working folder of the thread asking, which its files may be in even where that's hidden. */
type Places = { home: string; worktrees: string; roots: () => string[]; own?: string };

export async function previewLocalFile(url: unknown, places: Places): Promise<TextPreview> {
  const path = localLinkPath(url);
  if (!path) throw new Error("Invalid local link.");
  const { real, check } = await checkedPreview(path, places, canPreviewLocalText);
  return readTextPreview(real, check);
}

/** An image for a theme's background, from where previews may read or the asking thread's own folder. Only its name, place and size are checked here; what it holds is by themeImages.ts. */
export async function readThemeImage(path: string, places: Places): Promise<Buffer> {
  const full = path.startsWith("~/") ? places.home + path.slice(1) : path;
  if (!full.startsWith("/")) throw new Error("Give the image's absolute path.");
  if (!canPreviewLocalImage(full)) throw new Error("Give a PNG, JPEG or WebP file.");
  try {
    const { real, check } = await checkedPreview(full, places, canPreviewLocalImage);
    return await readPreview(real, ({ size }) => {
      checkThemeImageSize(size);
      return size;
    }, check);
  } catch (err) {
    if (err instanceof Error && err.message === BLOCKED) throw new Error("Nimis can't use that file. Put a copy of the image in your working folder or the home folder, not hidden, linked or executable.");
    throw err;
  }
}

export const MAX_PREVIEW_IMAGE = 8 * 1024 * 1024;
export const TOO_LARGE = `It's larger than ${MAX_PREVIEW_IMAGE / 1024 ** 2} MB.`;
export const NOT_IMAGE = "It isn't a PNG, JPEG, GIF or WebP image.";

// Automatic reads from a linked HTML document also obey the stricter file preview policy.
async function imagePath(src: unknown, home: string | Places, cwd?: string) {
  if (typeof home !== "string") {
    const path = localLinkPath(src);
    if (!path) throw new Error(BLOCKED);
    return checkedPreview(path, home, canPreviewLocalImage);
  }
  const source = localImageSource(src);
  const root = source?.base === "thread" ? cwd : source?.base === "home" ? home : "";
  if (!source || root === undefined) throw new Error(BLOCKED);
  return { real: await realpath(root + source.path), check: undefined };
}

/**
 * An image in a reply, as a data: URL, from any path the user can read. A relative one is in `cwd`, the
 * thread's folder. Its contents say whether it's an image. Fails with a message to show as it is.
 */
export async function previewLocalImage(src: unknown, home: string | Places, cwd?: string): Promise<string> {
  const { mediaType, data } = await readLocalImage(src, home, cwd);
  return `data:${mediaType};base64,${data}`;
}

export const readLocalImage = (src: unknown, home: string | Places, cwd?: string) => readImage(() => imagePath(src, home, cwd));

/** The same for a real path (see realpath), rather than as Markdown writes it. */
export const readImageFile = (real: string) => readImage(async () => ({ real, check: undefined }));

async function readImage(locate: () => ReturnType<typeof imagePath>) {
  let problem = "The file is missing or can't be read. If it was temporary, it may have been deleted.";
  try {
    const { real, check } = await locate();
    const bytes = await readPreview(real, ({ size }) => size, (info) => {
      check?.(info);
      if (info.isFile() && info.size <= MAX_PREVIEW_IMAGE) return;
      problem = info.isFile() ? TOO_LARGE : NOT_IMAGE;
      throw new Error(problem);
    });
    const type = sniffImageType(bytes);
    if (type) return { mediaType: type, data: bytes.toString("base64") };
    problem = NOT_IMAGE;
  } catch {
    // Neither path nor filesystem errors belong in a message.
  }
  throw new Error(problem);
}

/** Shared by text previews and theme images, on the Mac and paired devices. Only regular,
 * non-executable files with an allowed name, without symbolic or hard links. */
async function checkedPreview(path: string, places: Places, allowed: (name: string) => boolean) {
  if (!allowed(path)) throw new Error(BLOCKED);
  const real = await realpath(path).catch(() => null);
  if (!real) throw new Error(MISSING);
  // Every check below runs on the real path.
  if (followedLink(path, real) || !allowed(real)) throw new Error(BLOCKED);
  const resolve = (root: string) => realpath(root).catch(() => null);
  const home = (await resolve(places.home)) ?? places.home;
  const worktrees = await resolve(places.worktrees);
  const inHome = below(home, real);
  const own = places.own === undefined ? null : await resolve(places.own);
  // Not a folder around the home, which would open all of it.
  const inOwn = own !== null && own !== home && !below(own, home) ? below(own, real) : null;
  const visible = (parts: string[] | null) => parts !== null && parts.every((part) => !part.startsWith("."));
  if (!visible(inOwn) && inHome?.[0].toLowerCase() === "library") throw new Error(BLOCKED);
  // A project in a hidden folder of the home (~/.config, say) holds credentials; nimis's own
  // worktrees folder, hidden by default, doesn't.
  if (!visible(inOwn) && !visible(inHome) && !(worktrees && visible(below(worktrees, real)))) {
    if (inHome) throw new Error(BLOCKED);
    const roots = await Promise.all([...new Set(places.roots())].map(resolve));
    if (!roots.some((root) => root && visible(below(root, real)))) throw new Error(BLOCKED);
  }
  const expected = await lstat(real);
  // Bind the open descriptor to the checked path even if a parent was swapped during open.
  if (await realpath(real) !== real) throw new Error(BLOCKED);
  function check(info: Stats) {
    if (info.dev !== expected.dev || info.ino !== expected.ino) throw new Error(BLOCKED);
    if (info.isDirectory()) throw new Error("This is a folder, not a file.");
    if (!info.isFile() || info.mode & 0o111 || info.nlink !== 1) throw new Error(BLOCKED);
  }
  return { real, check };
}
