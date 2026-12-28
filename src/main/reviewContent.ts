import { isUtf8 } from "node:buffer";
import type { ReviewFile } from "@shared/types";
import { sniffImageType } from "./attachments";

// Both sides travel in a single reviewFile response. A GitHub blob also has
// to fit, base64-encoded and wrapped in JSON, in gh's 8 MiB output buffer.
export const MAX_REVIEW_IMAGE = 5 * 1024 * 1024;
export const REVIEW_LIMIT = new Error("File exceeds the 64 MiB diff limit.");
export const TOO_LARGE = "Too large to preview (5 MiB limit).";

export interface ReviewSide {
  mode: string;
  text: string;
  preview?: string;
}

export function reviewContent(mode: string, bytes: Buffer, binary = bytes.includes(0)): ReviewSide {
  const type = mode.startsWith("100") && sniffImageType(bytes);
  if (!binary && (!type || isUtf8(bytes))) return { mode, text: bytes.toString("utf8") };
  const preview = !type ? "Unsupported binary file."
    : bytes.length > MAX_REVIEW_IMAGE ? TOO_LARGE
    : `data:${type};base64,${bytes.toString("base64")}`;
  return { mode, text: "", preview };
}

// Keep a good image if only its counterpart failed. Text diffs must still
// reject incomplete reads rather than presenting them as adds or deletions.
export async function reviewPair(old: Promise<ReviewSide>, next: Promise<ReviewSide>): Promise<ReviewFile> {
  const [a, b] = await Promise.allSettled([old, next]);
  const unavailable = (error: unknown) => ({
    mode: "", text: "", preview: error === REVIEW_LIMIT ? REVIEW_LIMIT.message : "Image unavailable. Refresh to retry.",
  });
  if (a.status === "rejected" && (b.status === "rejected" || !b.value.preview)) throw a.reason;
  if (b.status === "rejected" && (a.status === "rejected" || !a.value.preview)) throw b.reason;
  const before = a.status === "fulfilled" ? a.value : unavailable(a.reason);
  const after = b.status === "fulfilled" ? b.value : unavailable(b.reason);
  const modes = { oldMode: before.mode, mode: after.mode };
  if (!before.preview && !after.preview) return { ...modes, before: before.text, after: after.text };
  // Never interpret the text side of a type change as a URL.
  const side = (s: ReviewSide) => s.preview ?? (s.mode === "000000" ? "" : "Not an image.");
  return { ...modes, binary: true, before: side(before), after: side(after) };
}
