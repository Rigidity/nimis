import type { AttachmentUpload } from "@shared/types";

/**
 * A file the composer holds (read as a data: URL) as an upload for `window.nimis`. Throws if it
 * couldn't be read, which leaves its URL a blob: one.
 */
export function uploadFromDataUrl(url: string, name: string | undefined, mediaType: string | undefined): AttachmentUpload {
  const match = /^data:([^;,]*)(?:;[^;,]*)*;base64,(.*)$/s.exec(url);
  if (!match) throw new Error(`Couldn't read ${name || "an attachment"}.`);
  return { kind: "upload", name: name || "file", mediaType: mediaType || match[1] || "", data: match[2] };
}

/** Reads a file the user picked, pasted or dropped as an upload. */
export function readUpload(file: File): Promise<AttachmentUpload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        resolve(uploadFromDataUrl(String(reader.result), file.name, file.type));
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name || "an attachment"}.`));
    reader.readAsDataURL(file);
  });
}

/** A size in bytes, in words: "820 B", "14 KB", "3.2 MB", "1.4 GB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
