// Images from tool results (a browser screenshot, a Read of a picture) and files attached to the
// user's messages, kept beside the database rather than in it, so the timeline can show them without
// the database holding every one. Each thread has a folder, deleted with it.

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { UNKNOWN_OWNER } from "./fileOwners";
import { IMAGE_EXTENSIONS, isShownImageType, MAX_ATTACHMENT_BYTES, UPLOAD_CHUNK_BYTES } from "@shared/types";

/** Each shown image format by its file extension. */
export const MEDIA_TYPES = new Map(Object.entries(IMAGE_EXTENSIONS).map(([type, ext]) => [ext, type]));
/** A file name `save` gives out: the data's hash and its extension. Anything else is refused. */
const NAME = new RegExp(`^[0-9a-f]{64}\\.(${[...MEDIA_TYPES.keys()].join("|")})$`);
/** Thread ids are UUIDs; checked so a caller can't reach outside the folder. */
const THREAD_ID = /^[0-9a-zA-Z-]{1,64}$/;
/** Where uploads wait to be attached, in the images folder; not a thread id, so never a thread's folder. */
const UPLOADS = ".uploads";
/** Ends the name of what saveOrigin notes beside an image. */
const ORIGIN = ".from";
/** An upload untouched for this long is deleted, as one nothing will attach. */
export const UPLOAD_TTL_MS = 24 * 60 * 60_000;

interface Upload {
  size: number;
  written: number;
  touched: number;
}

/**
 * Saves `data` as `name` in `dir`, unless it's there already, and returns its path. Written beside it
 * first, so a full disk or Nimis closing can't leave a cut-short file that passes for the whole one. A file
 * of another size is such a leftover from an earlier Nimis, or was changed since, and is replaced.
 */
function writeWhole(dir: string, name: string, data: Buffer): string {
  const file = join(dir, name);
  if (statSync(file, { throwIfNoEntry: false })?.size === data.length) return file;
  mkdirSync(dir, { recursive: true });
  const partial = join(dir, `${randomUUID()}.partial`);
  try {
    writeFileSync(partial, data);
    renameSync(partial, file);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return file;
}

/** Derive the same reference for a pending dashboard preview without writing it yet. */
export function imageName(mediaType: string, base64: string): string | null {
  const ext = isShownImageType(mediaType) ? IMAGE_EXTENSIONS[mediaType] : undefined;
  return ext && base64 ? `${createHash("sha256").update(base64).digest("hex")}.${ext}` : null;
}

export class ImageFiles {
  /** Uploads under way or waiting to be attached, by id. Only these can be attached. */
  private uploads = new Map<string, Upload>();

  /** Deletes what uploads an earlier run left, which nothing can attach now. */
  constructor(private dir: string, private now: () => number = Date.now) {
    rmSync(join(dir, UPLOADS), { recursive: true, force: true });
  }

  /**
   * Saves a base64 image for a thread and returns its file name, or null if it isn't a format the
   * timeline shows or can't be written. The same image is saved once per thread.
   */
  save(threadId: string, mediaType: string, base64: string): string | null {
    const name = imageName(mediaType, base64);
    if (!name || !THREAD_ID.test(threadId)) return null;
    const dir = join(this.dir, threadId);
    try {
      writeWhole(dir, name, Buffer.from(base64, "base64"));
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

  /** Where a saved image is, or null if there's no such image. */
  path(threadId: string, name: string): string | null {
    const file = THREAD_ID.test(threadId) && NAME.test(name) ? join(this.dir, threadId, name) : null;
    return file && existsSync(file) ? file : null;
  }

  /**
   * Notes beside an image, before it's saved, which other threads' files it's copied from: the only record of it, so
   * using the copy again can't lose it. None means the thread has it from somewhere of its own.
   */
  saveOrigin(threadId: string, name: string, from: string[]): void {
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return;
    const note = join(this.dir, threadId, name + ORIGIN);
    if (!from.length) return rmSync(note, { force: true });
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note + ".partial", JSON.stringify([...new Set([...this.origin(threadId, name), ...from])]));
    renameSync(note + ".partial", note);
  }

  /** What saveOrigin noted about an image. */
  origin(threadId: string, name: string): string[] {
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return [];
    try {
      return JSON.parse(readFileSync(join(this.dir, threadId, name + ORIGIN), "utf8")) as string[];
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : [UNKNOWN_OWNER];
    }
  }

  /** The same for a real path, if it's one of these. */
  originOf(path: string): string[] {
    const [name, thread] = path.split(sep).reverse();
    const own = thread ? this.path(thread, name) : null;
    return own && realpathSync.native(own) === path ? this.origin(thread, name) : [];
  }

  /** A real path as one of a thread's images or attached files: which thread's, and the path `path` and `attachedFile` give. */
  kept(real: string): { threadId: string; path: string } | null {
    try {
      const [threadId, ...rest] = relative(realpathSync.native(this.dir), real).split(sep);
      const path = threadId && rest.length === 1 ? this.path(threadId, rest[0]!) : threadId ? this.attachedFile(threadId, real) : null;
      return path ? { threadId: threadId!, path } : null;
    } catch {
      return null;
    }
  }

  /** Deletes one saved image. Never throws. */
  remove(threadId: string, name: string): void {
    if (!THREAD_ID.test(threadId) || !NAME.test(name)) return;
    try {
      for (const path of [name, name + ORIGIN]) rmSync(join(this.dir, threadId, path), { force: true });
    } catch { /* Never return a local path in tool feedback. */ }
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
    return writeWhole(dir, safeFileName(name), data);
  }

  /**
   * Gives a thread files attached to another, which then outlast that one, and returns their paths. Each
   * keeps its name and its folder's. They're hard links, so they take no more space. Leaves out any that's
   * gone or can't be linked.
   */
  shareFiles(fromThreadId: string, threadId: string, paths: string[]): string[] {
    if (!THREAD_ID.test(threadId)) return [];
    return [...new Set(paths)].flatMap((path) => {
      const source = this.attachedFile(fromThreadId, path);
      if (!source) return [];
      const file = join(this.dir, threadId, "files", basename(dirname(source)), basename(source));
      try {
        mkdirSync(dirname(file), { recursive: true });
        if (!existsSync(file)) linkSync(source, file);
        return [file];
      } catch (err) {
        console.warn(`[nimis] Couldn't share an attached file with thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    });
  }

  /** Gives a thread images saved for another, as shareFiles does, noting `from` beside each (see saveOrigin). */
  shareImages(fromThreadId: string, threadId: string, names: string[], from: string[] = []): void {
    if (!THREAD_ID.test(threadId)) return;
    for (const name of names) {
      const source = this.path(fromThreadId, name);
      if (!source || this.path(threadId, name)) continue;
      try {
        mkdirSync(join(this.dir, threadId), { recursive: true });
        this.saveOrigin(threadId, name, [...this.origin(fromThreadId, name), ...from]);
        linkSync(source, join(this.dir, threadId, name));
      } catch (err) {
        console.warn(`[nimis] Couldn't share an image with thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Starts an upload of a file `size` bytes long, for uploadChunk to fill in, and returns its id.
   * Uploads left untouched for a day are deleted first.
   */
  startUpload(size: number): string {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("An upload's size must be a whole number of bytes.");
    if (size > MAX_ATTACHMENT_BYTES) throw new Error("The file is too big to attach.");
    for (const [id, upload] of this.uploads) {
      if (this.now() - upload.touched > UPLOAD_TTL_MS) this.cancelUpload(id);
    }
    const id = randomUUID();
    mkdirSync(join(this.dir, UPLOADS), { recursive: true });
    writeFileSync(this.uploadPath(id), "");
    this.uploads.set(id, { size, written: 0, touched: this.now() });
    return id;
  }

  /** Adds the piece of an upload that starts at `offset`, which must be where the last one ended. */
  uploadChunk(id: string, offset: number, data: Buffer): void {
    const upload = typeof id === "string" ? this.uploads.get(id) : undefined;
    if (!upload) throw new Error("That upload isn't one Nimis has. Attach the file again.");
    if (offset !== upload.written) throw new Error("The upload's pieces came out of order. Attach the file again.");
    if (data.length === 0 || data.length > UPLOAD_CHUNK_BYTES) throw new Error("An upload's piece is the wrong size.");
    if (upload.written + data.length > upload.size) throw new Error("The upload is bigger than it said it would be.");
    appendFileSync(this.uploadPath(id), data);
    upload.written += data.length;
    upload.touched = this.now();
  }

  /** Deletes an upload. Never throws. */
  cancelUpload(id: string): void {
    if (typeof id !== "string" || !this.uploads.delete(id)) return;
    rmSync(this.uploadPath(id), { force: true });
  }

  /** Whether `id` is an upload with all its bytes in, ready to attach. */
  uploadReady(id: unknown): boolean {
    const upload = typeof id === "string" ? this.uploads.get(id) : undefined;
    return !!upload && upload.written === upload.size;
  }

  /** A finished upload's bytes, or null, also when it's over `max` bytes. It can still be attached. */
  readUpload(id: string, max = Infinity): Buffer | null {
    return this.uploadReady(id) && this.uploads.get(id)!.size <= max ? readFileSync(this.uploadPath(id)) : null;
  }

  /**
   * Attaches a finished upload to a thread under `name`, moving it in with the thread's files, and
   * returns its path and size. It can't be attached again. Throws if it isn't ready or can't be moved.
   */
  takeUpload(threadId: string, id: string, name: string): { path: string; size: number } {
    if (!THREAD_ID.test(threadId)) throw new Error("Unknown thread.");
    const upload = this.uploads.get(id);
    if (!upload || upload.written !== upload.size) throw new Error(`${name} didn't finish uploading.`);
    // The upload's id is random, so files of the same name don't overwrite each other.
    const dir = join(this.dir, threadId, "files", id);
    const file = join(dir, safeFileName(name));
    mkdirSync(dir, { recursive: true });
    renameSync(this.uploadPath(id), file);
    this.uploads.delete(id);
    return { path: file, size: upload.size };
  }

  private uploadPath(id: string): string {
    return join(this.dir, UPLOADS, id);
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
    // Paths go in messages, where an @ that starts a word is a mention (see withoutMentions).
    .replace(/(?<![!-~])@/g, "_")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 200);
  return base || "file";
}
