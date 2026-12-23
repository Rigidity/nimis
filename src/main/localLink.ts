import { constants, type Stats } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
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
const MAX_PREVIEW_IMAGE = 8 * 1024 * 1024;

/** What a reply says in place of an image it can't show. None names the path or what the file holds. */
const IMAGE_PROBLEMS = {
  missing: "The file is missing or can't be read. Temporary files are deleted after a while.",
  type: "It isn't a PNG, JPEG, GIF or WebP image.",
  size: `It's larger than ${MAX_PREVIEW_IMAGE / 1024 ** 2} MB.`,
  folder: "Nimis doesn't show images from there, only from your home folder, projects and temporary folders, and never hidden ones.",
  file: "Nimis doesn't show linked, executable or special files.",
  owner: "The file belongs to another user of this computer.",
};

/** Why a file can't be previewed. The message is for text previews; images say more, by `why`. */
class Refused extends Error {
  constructor(readonly why: keyof typeof IMAGE_PROBLEMS, message = BLOCKED) {
    super(message);
  }
}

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

async function readPreview(path: string, lengthFor: (info: Stats) => number, check?: (info: Stats) => void) {
  // Non-blocking, so a pipe or device fails the check rather than hanging the read.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw e.code === "ELOOP" ? new Refused("file") : new Refused("missing", MISSING);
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

/**
 * Whether the temporary folder `path` really is where it says, or behind the link macOS itself has there
 * (/tmp and /var lead into /private). Behind any other link it isn't used.
 */
export function systemTempFolder(path: string, real: string, platform: NodeJS.Platform = process.platform): boolean {
  return real !== sep && (real === path || (platform === "darwin" && real === "/private" + path));
}

/**
 * `own` is the working folder of the thread asking, which its files may be in even where that's hidden.
 * `temp` lists the system's temporary folders. Every user can write there, so only the user's own files count.
 */
type Places = { home: string; worktrees: string; roots: () => string[]; own?: string; temp?: string[] };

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

/** An image in a reply, as a data: URL. A relative path is in the thread's own folder. Failures come back as messages to show the user as they are. */
export async function previewLocalImage(src: unknown, places: Places): Promise<string> {
  try {
    const source = localImageSource(src);
    if (!source) throw new Refused("folder");
    const root = source.base === "thread" ? places.own : source.base === "home" ? places.home : "";
    if (root === undefined) throw new Refused("missing");
    const { real, check } = await checkedPreview(root + source.path, places, canPreviewLocalImage);
    const bytes = await readPreview(real, ({ size }) => {
      if (size > MAX_PREVIEW_IMAGE) throw new Refused("size");
      return size;
    }, check);
    const type = sniffImageType(bytes);
    if (!type) throw new Refused("type");
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch (err) {
    // Neither path nor filesystem errors belong in a message.
    throw new Error(IMAGE_PROBLEMS[err instanceof Refused ? err.why : "missing"]);
  }
}

/** Shared by text and image previews on the Mac and paired devices. Only regular,
 * non-executable files with an allowed name, without symbolic or hard links. */
async function checkedPreview(given: string, places: Places, allowed: (name: string) => boolean) {
  if (!allowed(given)) throw new Refused("type");
  const resolve = (root: string) => realpath(root).catch(() => null);
  const temps: string[] = [];
  let path = given;
  for (const temp of places.temp ?? []) {
    const folder = await resolve(temp);
    if (!folder || !systemTempFolder(temp, folder)) continue;
    temps.push(folder);
    // Past the system's own link to it. Any other link in the path is still refused below.
    const inside = below(temp, given);
    if (inside) path = join(folder, ...inside);
  }
  const real = await resolve(path);
  if (!real) throw new Refused("missing", MISSING);
  // Every check below runs on the real path.
  if (followedLink(path, real)) throw new Refused("file");
  if (!allowed(real)) throw new Refused("type");
  const home = (await resolve(places.home)) ?? places.home;
  const worktrees = await resolve(places.worktrees);
  const inHome = below(home, real);
  const own = places.own === undefined ? null : await resolve(places.own);
  // Not a folder around the home, which would open all of it.
  const inOwn = own !== null && own !== home && !below(own, home) ? below(own, real) : null;
  const visible = (parts: string[] | null) => parts !== null && parts.every((part) => !part.startsWith("."));
  const inTemp = temps.some((temp) => visible(below(temp, real)));
  if (!visible(inOwn) && inHome?.[0].toLowerCase() === "library") throw new Refused("folder");
  // Whether it's only allowed as a temporary file.
  let temporary = false;
  // A project in a hidden folder of the home (~/.config, say) holds credentials; nimis's own
  // worktrees folder, hidden by default, doesn't.
  if (!visible(inOwn) && !visible(inHome) && !(worktrees && visible(below(worktrees, real)))) {
    const roots = inHome ? [] : await Promise.all([...new Set(places.roots())].map(resolve));
    temporary = !roots.some((root) => root && visible(below(root, real)));
    if (temporary && !inTemp) throw new Refused("folder");
  }
  const expected = await lstat(real);
  // Bind the open descriptor to the checked path even if a parent was swapped during open.
  if (await realpath(real) !== real) throw new Refused("file");
  function check(info: Stats) {
    if (info.dev !== expected.dev || info.ino !== expected.ino) throw new Refused("file");
    if (temporary && info.uid !== process.getuid?.()) throw new Refused("owner");
    if (info.isDirectory()) throw new Refused("file", "This is a folder, not a file.");
    if (!info.isFile() || info.mode & 0o111 || info.nlink !== 1) throw new Refused("file");
  }
  return { real, check };
}
