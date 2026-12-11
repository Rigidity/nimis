// Images from tool results (a browser screenshot, a Read of a picture), kept as files beside the
// database rather than in it, so the timeline can show them without the database holding every one.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SHOWN_IMAGE_TYPES } from "@shared/types";

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MEDIA_TYPES = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));
/** A file name `save` gives out: the data's hash and its extension. Anything else is refused. */
const NAME = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
/** Thread ids are UUIDs; checked so a caller can't reach outside the folder. */
const THREAD_ID = /^[0-9a-zA-Z-]{1,64}$/;

export class ImageFiles {
  constructor(private dir: string) {}

  /**
   * Saves a base64 image for a thread and returns its file name, or null if it isn't a format the
   * timeline shows or can't be written. The same image is saved once per thread.
   */
  save(threadId: string, mediaType: string, base64: string): string | null {
    const ext = SHOWN_IMAGE_TYPES.has(mediaType) ? EXTENSIONS[mediaType] : undefined;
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
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return null;
    try {
      const data = readFileSync(join(this.dir, threadId, name));
      return `data:${MEDIA_TYPES[name.split(".")[1]]};base64,${data.toString("base64")}`;
    } catch {
      return null;
    }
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
