// Images and files attached to the user's messages: saving what the composer uploads, and turning a
// message with attachments into what the session is sent.

import { type AttachmentInput, base64Bytes, MAX_ATTACHMENTS, MAX_IMAGE_BYTES, MAX_INLINE_UPLOAD_BYTES, type MessageAttachment } from "@shared/types";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { ImageFiles } from "./images";
import { withoutMentions } from "@shared/mentions";
import type { AgentInput } from "./runner";

/**
 * The largest image sent to the session as an image, as base64: the Messages API refuses bigger
 * ones. A bigger image is attached as a file instead, which Claude can read (and Read scales down).
 */
export const MAX_IMAGE_BASE64 = (MAX_IMAGE_BYTES * 4) / 3;
/**
 * The most image data one message sends as images, as base64, keeping the request well under the
 * Messages API's 32 MB. Images past it are attached as files.
 */
export const MAX_MESSAGE_IMAGES_BASE64 = 20 * 1024 * 1024;

/** The image formats the Messages API takes, which are the ones nimis saves (IMAGE_EXTENSIONS). */
export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** First 12 bytes as a binary string. Clipboard MIME labels can be wrong. */
function imageTypeFromHeader(header: string): ImageMediaType | null {
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.startsWith("WEBP", 8)) return "image/webp";
  return null;
}

/**
 * The image format the data really is, from its first bytes, or null if it's none the Messages
 * API takes. The type a browser gives a file comes from its name, which can be wrong, and the API
 * refuses an image whose declared type doesn't match.
 */
export function sniffImageType(data: string | Buffer): ImageMediaType | null {
  const head = typeof data === "string" ? Buffer.from(data.slice(0, 24), "base64") : data;
  return imageTypeFromHeader(head.toString("latin1", 0, 12));
}

export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Saves a message's attachments for the thread and returns them as kept. Uploads are saved: images
 * the session can take as images, the rest as files. Attachments already kept are only accepted if
 * they're among `current` (the message's own, when a queued message is edited), so a caller can't
 * point a message at a file of its choosing. Throws, saving nothing more, on anything it refuses.
 */
export function saveAttachments(images: ImageFiles | null, threadId: string, inputs: AttachmentInput[] | undefined, current: MessageAttachment[] = []): MessageAttachment[] {
  if (!inputs?.length) return [];
  if (!Array.isArray(inputs)) throw new Error("Attachments must be a list.");
  if (inputs.length > MAX_ATTACHMENTS) throw new Error(`A message can have at most ${MAX_ATTACHMENTS} attachments.`);
  if (!images) throw new Error("Attachments can't be saved here.");
  // Checked before anything is written, so a refused message leaves nothing behind.
  const staged = new Set<string>();
  const uploads = inputs.map((input) => {
    if (input?.kind === "staged") {
      if (typeof input.name !== "string" || !images.uploadReady(input.upload)) throw new Error(`${typeof input.name === "string" && input.name ? input.name : "A file"} didn't finish uploading. Attach it again.`);
      if (staged.has(input.upload)) throw new Error("The same upload is attached twice.");
      staged.add(input.upload);
      return input;
    }
    if (input?.kind !== "upload") {
      const kept = current.find((c) => sameAttachment(c, input));
      if (!kept) throw new Error("An attachment isn't one this message has.");
      return kept;
    }
    if (typeof input.name !== "string" || typeof input.mediaType !== "string" || typeof input.data !== "string" || !BASE64.test(input.data)) {
      throw new Error("An attachment couldn't be read.");
    }
    // Bigger files come in pieces, as staged uploads.
    if (base64Bytes(input.data) > MAX_INLINE_UPLOAD_BYTES) throw new Error(`${input.name || "A file"} is too big to send in one piece.`);
    return input;
  });
  // Images the message keeps count against what it can send as images, then new ones in order.
  let imageBudget = MAX_MESSAGE_IMAGES_BASE64 - uploads.reduce((n, a) => n + (a.kind === "image" ? images.base64Length(threadId, a.file) : 0), 0);
  const saved = uploads.map((input): MessageAttachment | null => {
    // Staged uploads are taken last (below), so if saving another attachment fails they're still
    // uploads, for the composer to delete, not files left in the thread's folder.
    if (input.kind === "staged") return null;
    if (input.kind !== "upload") return input;
    const name = input.name.trim() || "file";
    // Whatever type it was given: a picture goes as one by what its bytes are, and anything else as a file.
    const mediaType = sniffImageType(input.data);
    if (mediaType && input.data.length <= MAX_IMAGE_BASE64 && input.data.length <= imageBudget) {
      const file = images.save(threadId, mediaType, input.data);
      if (!file) throw new Error(`Couldn't save ${name}.`);
      // Given by the user, whoever's files the same image came from before.
      images.saveOrigin(threadId, file, []);
      imageBudget -= input.data.length;
      return { kind: "image", name, mediaType, file };
    }
    const data = Buffer.from(input.data, "base64");
    try {
      return { kind: "file", name, size: data.length, path: images.saveFile(threadId, name, data) };
    } catch (err) {
      throw new Error(`Couldn't save ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const taken: string[] = [];
  try {
    return uploads.map((input, i): MessageAttachment => {
      if (input.kind !== "staged") return saved[i]!;
      const name = input.name.trim() || "file";
      try {
        const file = images.takeUpload(threadId, input.upload, name);
        taken.push(file.path);
        return { kind: "file", name, ...file };
      } catch (err) {
        throw new Error(`Couldn't save ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  } catch (err) {
    // Nothing will refer to the ones already moved.
    for (const path of taken) rmSync(dirname(path), { recursive: true, force: true });
    throw err;
  }
}

function sameAttachment(a: MessageAttachment, b: unknown): boolean {
  const o = b as Partial<Record<string, unknown>> | null;
  if (!o || o.kind !== a.kind) return false;
  return a.kind === "image" ? o.file === a.file : o.path === a.path;
}

/**
 * What the session is sent for a message: its text, and its images. The attached files' paths are
 * listed after the text for the agent to read; an image whose file is gone is mentioned rather than sent.
 */
export function agentInput(text: string, attachments: MessageAttachment[] | undefined, images: ImageFiles | null, threadId: string): AgentInput {
  if (!attachments?.length) return { text, images: [] };
  const sent: AgentInput["images"] = [];
  const files: string[] = [];
  const missing: string[] = [];
  for (const a of attachments) {
    if (a.kind === "file") {
      files.push(a.path);
      continue;
    }
    const image = images?.readBase64(threadId, a.file);
    if (image) sent.push({ mediaType: image.mediaType, data: image.data });
    else missing.push(withoutMentions(a.name));
  }
  const notes = [
    files.length ? `Attached ${files.length === 1 ? "file" : "files"} (read ${files.length === 1 ? "it" : "them"} from here):\n${files.map((f) => `- ${f}`).join("\n")}` : "",
    missing.length ? `(Attached ${missing.length === 1 ? "an image" : "images"} that Nimis no longer has: ${missing.join(", ")}.)` : "",
  ].filter(Boolean);
  return { text: [text, ...notes].filter((part) => part.trim()).join("\n\n"), images: sent };
}

/** `{ attachments }` when there are any, to spread into a stored event; nothing when there are none. */
export function withAttachments(attachments: MessageAttachment[] | undefined): { attachments?: MessageAttachment[] } {
  return attachments?.length ? { attachments } : {};
}
