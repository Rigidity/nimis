import { isUtf8 } from "node:buffer";
import type { ReviewFile } from "@shared/types";
import { sniffImageType } from "./attachments";

// Both sides travel in a single reviewFile response. A GitHub blob also has
// to fit, base64-encoded and wrapped in JSON, in gh's 8 MiB output buffer.
export const MAX_REVIEW_IMAGE = 5 * 1024 * 1024;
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

export function reviewPair(before: ReviewSide, after: ReviewSide): ReviewFile {
  const modes = { oldMode: before.mode, mode: after.mode };
  if (!before.preview && !after.preview) return { ...modes, before: before.text, after: after.text };
  // Never interpret the text side of a type change as a URL.
  const side = (s: ReviewSide) => s.preview ?? (s.mode === "000000" ? "" : "Not an image.");
  return { ...modes, binary: true, before: side(before), after: side(after) };
}
