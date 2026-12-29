import { type AttachmentInput, type AttachmentUpload, base64Bytes, MAX_IMAGE_BYTES, MAX_INLINE_UPLOAD_BYTES, type NimisApi, UPLOAD_CHUNK_BYTES } from "@shared/types";
import { toast } from "sonner";
import { AlreadyShown, errorText, showError } from "./errors";
import { isPaired } from "./pairedId";

/**
 * The most one message sends inline, in bytes, so its call stays well under remote access's 64 MB
 * (as base64). Files past it are copied in pieces first.
 */
export const MAX_INLINE_MESSAGE_BYTES = 24 * 1024 * 1024;

/** A file to attach: its contents, name and media type (empty if unknown). */
export interface PendingFile {
  blob: Blob;
  name: string;
  mediaType: string;
}

/** What uploading uses of `window.nimis`. */
export interface UploadApi extends Pick<NimisApi, "uploadChunk" | "cancelUpload"> {
  startUpload(size: number): Promise<string>;
  /** Nothing goes inline: a linked computer reads less at once than a message with a file in it takes. */
  pieces?: boolean;
}

export interface PrepareOptions {
  api: UploadApi;
  /** Scales an image too big to send as one down until it fits, or gives it back as is (see fitImage). */
  resize?: (file: PendingFile) => Promise<PendingFile>;
  /** Called as pieces of big files are copied, with the bytes copied and to copy across all of them. */
  onProgress?: (sent: number, total: number) => void;
  /** Bytes the message already sends inline (a queued message's other uploads), counted against MAX_INLINE_MESSAGE_BYTES. */
  inlineBytes?: number;
  /** Stops between files and pieces, deleting what was copied, and rejects with its reason. */
  signal?: AbortSignal;
}

/** How far copying a message's big files has got, in bytes; nothing to copy yet while total is 0. */
export interface UploadProgress {
  sent: number;
  total: number;
}

/**
 * The error to show for a failed send. If the composer was closed and opened again while it was
 * sending (see useComposerSend), the files it held are gone, so it says to attach them again.
 */
export function sendError(err: unknown, files: readonly unknown[], open: { readonly current: boolean }): Error {
  const text = errorText(err);
  // Not when the error already says to attach something again.
  return new Error(files.length && !open.current && !/attach .*again/i.test(text) ? `${text} Attach the files again.` : text);
}

/**
 * Tells the user a send from a composer failed (see sendError), or, if they cancelled it, only that
 * its files need attaching again when the composer that held them was closed meanwhile.
 */
export function showSendFailure(err: unknown, signal: AbortSignal | undefined, files: readonly unknown[], open: { readonly current: boolean }): void {
  if (signal?.aborted && err === signal.reason) {
    if (files.length && !open.current) toast.info("Sending cancelled. Attach the files again to send them.");
    return;
  }
  // The page says it, until the composer it's about is closed.
  if (err instanceof AlreadyShown && open.current) return;
  showError(sendError(err, files, open));
}

/**
 * A send in flight: how far copying its files has got (null until it starts), and whether it can
 * still be cancelled: "available" until its files are ready, "requested" once Cancel is pressed (it
 * stops after the piece being copied), and "too-late" once it's been handed to the backend.
 */
export interface SendState {
  progress: UploadProgress | null;
  cancel: "available" | "requested" | "too-late";
}

/**
 * Sends in flight from each composer (by its draft key). Kept outside the composer, so one opened
 * again while its last send is still copying (the user switched threads and back) shows it, can
 * cancel it, and holds the next send back until that one's done.
 */
export class SendsInFlight {
  private sends = new Map<string, SendState>();
  /** How each send is cancelled while it still can be. */
  private controllers = new Map<string, AbortController>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Undefined when nothing is being sent. A new object on each change, for useSyncExternalStore. */
  get(key: string): SendState | undefined {
    return this.sends.get(key);
  }

  /** Starts a send, or returns false if the last one from this composer hasn't finished. */
  start(key: string): boolean {
    if (this.sends.has(key)) return false;
    this.controllers.set(key, new AbortController());
    this.set(key, { progress: null, cancel: "available" });
    return true;
  }

  /** Aborted when the send is cancelled; copying checks it between pieces. */
  signal(key: string): AbortSignal | undefined {
    return this.controllers.get(key)?.signal;
  }

  /** Cancels the send if it can still be: nothing is sent, and what was copied is deleted. */
  cancel(key: string): void {
    const send = this.sends.get(key);
    if (send?.cancel !== "available") return;
    this.controllers.get(key)?.abort();
    this.set(key, { ...send, cancel: "requested" });
  }

  /** Marks the send as handed to the backend, past cancelling. Returns false if it was cancelled first. */
  commit(key: string): boolean {
    const send = this.sends.get(key);
    if (!send || send.cancel !== "available") return false;
    this.controllers.delete(key);
    this.set(key, { ...send, cancel: "too-late" });
    return true;
  }

  progress(key: string, progress: UploadProgress): void {
    const send = this.sends.get(key);
    if (send) this.set(key, { ...send, progress });
  }

  finish(key: string): void {
    this.controllers.delete(key);
    if (this.sends.delete(key)) this.listeners.forEach((l) => l());
  }

  private set(key: string, value: SendState): void {
    this.sends.set(key, value);
    this.listeners.forEach((l) => l());
  }
}

export const sendsInFlight = new SendsInFlight();

/** Several copies' progress as one: "Preparing" (total 0) only until any of them has something to copy. */
export function totalProgress(progresses: Iterable<UploadProgress>): UploadProgress {
  let sent = 0;
  let total = 0;
  for (const p of progresses) {
    sent += p.sent;
    total += p.total;
  }
  return { sent, total };
}

/** Copies files to the computer that `about`, a thread or a project, is on. */
export const uploadsFor = (about: string): UploadApi => ({
  pieces: isPaired(about),
  startUpload: (size) => window.nimis.startUpload(size, about),
  uploadChunk: (id, offset, data) => window.nimis.uploadChunk(id, offset, data),
  cancelUpload: (id) => window.nimis.cancelUpload(id),
});

/**
 * Files the user attached as uploads (see prepareUploads), with images too big to send as images
 * scaled down.
 */
export function pendingUploads(
  pending: PendingFile[],
  { api, onProgress, inlineBytes, signal }: { api: UploadApi; onProgress?: (progress: UploadProgress) => void; inlineBytes?: number; signal?: AbortSignal },
): Promise<AttachmentUpload[]> {
  return prepareUploads(pending, { api, inlineBytes, signal, resize: fitImage, onProgress: onProgress && ((sent, total) => onProgress({ sent, total })) });
}

/**
 * Sends a message with uploads `prepare` makes. If sending fails, the big files already copied are
 * deleted, since nothing will attach them.
 */
export async function sendWithUploads<T>(api: UploadApi, prepare: () => Promise<AttachmentUpload[]>, send: (uploads: AttachmentUpload[]) => Promise<T>): Promise<T> {
  const uploads = await prepare();
  try {
    return await send(uploads);
  } catch (err) {
    cancelStaged(api, uploads);
    throw err;
  }
}

/** Deletes the uploads among `uploads` that were copied ahead, which won't be attached now. Attached ones are left alone. */
export function cancelStaged(api: UploadApi, uploads: readonly (AttachmentInput | string)[]): void {
  for (const u of uploads) {
    const id = typeof u === "string" ? u : u.kind === "staged" ? u.upload : null;
    if (id) void api.cancelUpload(id).catch(() => {});
  }
}

/** How many bytes `attachments` send inline: their uploads not yet saved. */
export function inlineBytesOf(attachments: readonly AttachmentInput[]): number {
  return attachments.reduce((n, a) => n + (a.kind === "upload" ? base64Bytes(a.data) : 0), 0);
}

/**
 * Turns files the user attached into uploads for `window.nimis`: small ones inline, big ones copied
 * to nimis in pieces first, so a file of any size is never read into memory whole. If anything fails,
 * the pieces already copied are deleted and it throws.
 */
export async function prepareUploads(files: PendingFile[], { api, resize, onProgress, inlineBytes = 0, signal }: PrepareOptions): Promise<AttachmentUpload[]> {
  // One at a time: each holds a decoded image, which for a camera photo is about 100 MB.
  const ready: PendingFile[] = [];
  for (const f of files) {
    // Nothing is copied yet, so a cancel here leaves nothing to delete.
    signal?.throwIfAborted();
    ready.push(resize ? await resize(f) : f);
  }
  let inline = inlineBytes;
  const staged = new Set<PendingFile>();
  for (const f of ready) {
    if (!api.pieces && f.blob.size <= MAX_INLINE_UPLOAD_BYTES && inline + f.blob.size <= MAX_INLINE_MESSAGE_BYTES) inline += f.blob.size;
    else staged.add(f);
  }
  const total = [...staged].reduce((n, f) => n + f.blob.size, 0);
  let sent = 0;
  const started: string[] = [];
  try {
    const uploads: AttachmentUpload[] = [];
    for (const f of ready) {
      signal?.throwIfAborted();
      if (!staged.has(f)) {
        uploads.push({ kind: "upload", name: f.name || "file", mediaType: f.mediaType, data: await blobBase64(f.blob, f.name) });
        continue;
      }
      const id = await api.startUpload(f.blob.size);
      started.push(id);
      onProgress?.(sent, total);
      for (let offset = 0; offset < f.blob.size; offset += UPLOAD_CHUNK_BYTES) {
        signal?.throwIfAborted();
        const piece = f.blob.slice(offset, offset + UPLOAD_CHUNK_BYTES);
        await api.uploadChunk(id, offset, await blobBase64(piece, f.name));
        sent += piece.size;
        onProgress?.(sent, total);
      }
      uploads.push({ kind: "staged", name: f.name || "file", upload: id, size: f.blob.size });
    }
    // Cancelled during the last piece: what was copied is deleted below.
    signal?.throwIfAborted();
    return uploads;
  } catch (err) {
    cancelStaged(api, started);
    throw err;
  }
}

/** The blob that base64 stands for (see blobBase64). */
export function base64Blob(data: string, type: string): Blob {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** A blob's contents as base64. */
export async function blobBase64(blob: Blob, name?: string): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } catch {
    throw new Error(`Couldn't read ${name || "an attachment"}.`);
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The image types fitImage scales down. A GIF may be animated, so it's left as it is. */
const RESIZED = new Set(["image/png", "image/jpeg", "image/webp"]);

/**
 * An image too big to send to the session as an image (over MAX_IMAGE_BYTES), scaled down until it
 * fits, in the same format and under the same name. Anything else, or an image it can't decode or
 * get small enough, comes back as it is (and is attached as a file).
 */
export async function fitImage(file: PendingFile, limit = MAX_IMAGE_BYTES): Promise<PendingFile> {
  if (file.blob.size <= limit || !RESIZED.has(file.mediaType)) return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file.blob);
  } catch {
    return file;
  }
  try {
    // Area shrinks with the square of the scale, and size roughly with area. Also within the
    // Messages API's 8000 pixels a side.
    let scale = Math.min(Math.sqrt(limit / file.blob.size) * 0.9, 8000 / Math.max(bitmap.width, bitmap.height), 1);
    for (let tries = 0; tries < 6; tries++, scale *= 0.75) {
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) return file;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      const blob = await canvas.convertToBlob({ type: file.mediaType, quality: 0.9 });
      // A browser that can't write the format gives a PNG instead.
      if (blob.type !== file.mediaType) return file;
      if (blob.size <= limit) return { ...file, blob };
    }
    return file;
  } catch {
    return file;
  } finally {
    bitmap.close();
  }
}

/** A size in bytes, in words: "820 B", "14 KB", "3.2 MB", "1.4 GB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
