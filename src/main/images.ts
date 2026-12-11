// Images from tool results (a browser screenshot, a Read of a picture) and files attached to the
// user's messages, kept beside the database rather than in it, so the timeline can show them without
// the database holding every one. Each thread has a folder, deleted with it.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { IMAGE_EXTENSIONS, isShownImageType } from "@shared/types";

const MEDIA_TYPES = new Map(Object.entries(IMAGE_EXTENSIONS).map(([type, ext]) => [ext, type]));
/** A file name `save` gives out: the data's hash and its extension. Anything else is refused. */
const NAME = new RegExp(`^[0-9a-f]{64}\\.(${[...MEDIA_TYPES.keys()].join("|")})$`);
/** Thread ids are UUIDs; checked so a caller can't reach outside the folder. */
const THREAD_ID = /^[0-9a-zA-Z-]{1,64}$/;

export class ImageFiles {
  constructor(private dir: string) {}

  /**
   * Saves a base64 image for a thread and returns its file name, or null if it isn't a format the
   * timeline shows or can't be written. The same image is saved once per thread.
   */
  save(threadId: string, mediaType: string, base64: string): string | null {
    const ext = isShownImageType(mediaType) ? IMAGE_EXTENSIONS[mediaType] : undefined;
    if (!ext || !base64 || !THREAD_ID.test(threadId)) return null;
    const name = `${createHash("sha256").update(base64).digest("hex")}.${ext}`;
    const dir = join(this.dir, threadId);
    try {
      const file = join(dir, name);
      if (!existsSync(file)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, Buffer.from(base64, "base64"));
      }
      return name;
    } catch (err) {
      console.warn(`[nimis] Couldn't save an image for thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** A saved image as a data: URL, or null if there's no such image. */
  read(threadId: string, name: string): string | null {
    const image = this.readBase64(threadId, name);
    return image && `data:${image.mediaType};base64,${image.data}`;
  }

  /** A saved image's media type and base64 data, or null if there's no such image. */
  readBase64(threadId: string, name: string): { mediaType: string; data: string } | null {
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return null;
    try {
      const data = readFileSync(join(this.dir, threadId, name));
      return { mediaType: MEDIA_TYPES.get(name.split(".")[1])!, data: data.toString("base64") };
    } catch {
      return null;
    }
  }

  /** How long a saved image is as base64, or 0 if there's no such image. */
  base64Length(threadId: string, name: string): number {
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return 0;
    try {
      return 4 * Math.ceil(statSync(join(this.dir, threadId, name)).size / 3);
    } catch {
      return 0;
    }
  }

  /**
   * `path` if it's a file saved for the thread by saveFile and still there, or null. Resolved first,
   * so ".." or a symlink can't lead outside the thread's files.
   */
  attachedFile(threadId: string, path: string): string | null {
    if (!THREAD_ID.test(threadId) || typeof path !== "string") return null;
    try {
      const root = realpathSync(join(this.dir, threadId, "files"));
      const file = realpathSync(path);
      return file.startsWith(root + sep) && statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * Saves a file attached to a message, keeping its name, and returns its path. Each file gets a
   * folder named after its contents, so files of the same name don't overwrite each other. Throws if
   * it can't be written.
   */
  saveFile(threadId: string, name: string, data: Buffer): string {
    if (!THREAD_ID.test(threadId)) throw new Error("Unknown thread.");
    const dir = join(this.dir, threadId, "files", createHash("sha256").update(data).digest("hex").slice(0, 16));
    const file = join(dir, safeFileName(name));
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, data);
    }
    return file;
  }

  /** Deletes a thread's images. Never throws. */
  removeThread(threadId: string): void {
    if (!THREAD_ID.test(threadId)) return;
    try {
      rmSync(join(this.dir, threadId), { recursive: true, force: true });
    } catch (err) {
      console.warn(`[nimis] Couldn't delete the images of thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** A file name that stays in its folder: no path, no leading dots, nothing a filesystem refuses. */
export function safeFileName(name: string): string {
  const base = basename(name.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 200);
  return base || "file";
}
