export const PREVIEW_BYTES = 64 * 1024;

export function canPreviewText(name: string): boolean {
  return /\.(txt|md|markdown)$/i.test(name);
}

export interface TextPreview {
  text: string;
  truncated: boolean;
}

/** Read one extra byte to distinguish a full preview from a truncated one. */
export function decodePreview(bytes: Uint8Array): TextPreview {
  const truncated = bytes.length > PREVIEW_BYTES;
  // Leave an incomplete UTF-8 character buffered at the cutoff.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, PREVIEW_BYTES), { stream: truncated });
  if (text.includes("\0")) throw new Error("Not a text file.");
  return { text, truncated };
}
