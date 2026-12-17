/** The image formats the Messages API takes, which are the ones nimis saves (IMAGE_EXTENSIONS). */
export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** First 12 bytes as a binary string. Clipboard MIME labels can be wrong. */
export function imageTypeFromHeader(header: string): ImageMediaType | null {
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.startsWith("WEBP", 8)) return "image/webp";
  return null;
}
