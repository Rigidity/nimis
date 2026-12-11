// Images and files attached to the user's messages: saving what the composer uploads, and turning a
// message with attachments into what the session is sent.

import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ATTACHMENT_LIMIT_TEXT, type AttachmentInput, base64Bytes, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type MessageAttachment } from "@shared/types";
import type { ImageFiles } from "./images";

/**
 * The largest image sent to the session as an image, as base64: the Messages API refuses bigger
 * ones. A bigger image is attached as a file instead, which Claude can read (and Read scales down).
 */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
/**
 * The most image data one message sends as images, as base64, keeping the request well under the
 * Messages API's 32 MB. Images past it are attached as files.
 */
export const MAX_MESSAGE_IMAGES_BASE64 = 20 * 1024 * 1024;

/** A message's content as the session gets it: its text, or content blocks when it has attachments. */
export type MessageContent = SDKUserMessage["message"]["content"];
type ContentBlock = Exclude<MessageContent, string>[number];
/** The image formats the Messages API takes, which are the ones nimis saves (IMAGE_EXTENSIONS). */
type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/**
 * The image format base64 data really is, from its first bytes, or null if it's none the Messages
 * API takes. The type a browser gives a file comes from its name, which can be wrong, and the API
 * refuses an image whose declared type doesn't match.
 */
export function sniffImageType(base64: string): ImageMediaType | null {
  const head = Buffer.from(base64.slice(0, 24), "base64");
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.subarray(0, 6).toString("latin1") === "GIF87a" || head.subarray(0, 6).toString("latin1") === "GIF89a") return "image/gif";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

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
  const uploads = inputs.map((input) => {
    if (input?.kind !== "upload") {
      const kept = current.find((c) => sameAttachment(c, input));
      if (!kept) throw new Error("An attachment isn't one this message has.");
      return kept;
    }
    if (typeof input.name !== "string" || typeof input.mediaType !== "string" || typeof input.data !== "string" || !BASE64.test(input.data)) {
      throw new Error("An attachment couldn't be read.");
    }
    if (base64Bytes(input.data) > MAX_ATTACHMENT_BYTES) throw new Error(`${input.name || "A file"} is too big to attach. ${ATTACHMENT_LIMIT_TEXT.size}`);
    return input;
  });
  // Images the message keeps count against what it can send as images, then new ones in order.
  let imageBudget = MAX_MESSAGE_IMAGES_BASE64 - uploads.reduce((n, a) => n + (a.kind === "image" ? (images.readBase64(threadId, a.file)?.data.length ?? 0) : 0), 0);
  return uploads.map((input): MessageAttachment => {
    if (input.kind !== "upload") return input;
    const name = input.name.trim() || "file";
    // Whatever type it was given: a picture goes as one by what its bytes are, and anything else as a file.
    const mediaType = sniffImageType(input.data);
    if (mediaType && input.data.length <= MAX_IMAGE_BASE64 && input.data.length <= imageBudget) {
      const file = images.save(threadId, mediaType, input.data);
      if (!file) throw new Error(`Couldn't save ${name}.`);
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
}

function sameAttachment(a: MessageAttachment, b: unknown): boolean {
  const o = b as Partial<Record<string, unknown>> | null;
  if (!o || o.kind !== a.kind) return false;
  return a.kind === "image" ? o.file === a.file : o.path === a.path;
}

/**
 * What the session is sent for a message: its text alone when it has no attachments. Otherwise its
 * images as image blocks, then the text, with the files' paths listed after it for Claude to read.
 * An image whose file is gone is mentioned rather than sent.
 */
export function messageContent(text: string, attachments: MessageAttachment[] | undefined, images: ImageFiles | null, threadId: string): MessageContent {
  if (!attachments?.length) return text;
  const blocks: ContentBlock[] = [];
  const files: string[] = [];
  const missing: string[] = [];
  for (const a of attachments) {
    if (a.kind === "file") {
      files.push(a.path);
      continue;
    }
    const image = images?.readBase64(threadId, a.file);
    if (image) blocks.push({ type: "image", source: { type: "base64", media_type: image.mediaType as ImageMediaType, data: image.data } });
    else missing.push(a.name);
  }
  const notes = [
    files.length ? `Attached ${files.length === 1 ? "file" : "files"} (read ${files.length === 1 ? "it" : "them"} from here):\n${files.map((f) => `- ${f}`).join("\n")}` : "",
    missing.length ? `(Attached ${missing.length === 1 ? "an image" : "images"} that nimis no longer has: ${missing.join(", ")}.)` : "",
  ].filter(Boolean);
  const full = [text, ...notes].filter((part) => part.trim()).join("\n\n");
  if (full) blocks.push({ type: "text", text: full });
  return blocks;
}

/** `{ attachments }` when there are any, to spread into a stored event; nothing when there are none. */
export function withAttachments(attachments: MessageAttachment[] | undefined): { attachments?: MessageAttachment[] } {
  return attachments?.length ? { attachments } : {};
}
