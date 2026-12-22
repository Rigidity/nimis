// Background images themes use: checked by what the file holds rather than its name, and kept beside the
// database, named after their contents. Nothing here decodes pixels; browsers do that in their sandbox.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageTypeFromHeader } from "@shared/imageType";
import { MAX_THEME_IMAGE_BYTES, MAX_THEME_IMAGE_SIDE, type ThemeImage } from "@shared/theme";
import { IMAGE_EXTENSIONS } from "@shared/types";

/** The folder they're in, in Nimis's data folder. */
export const THEME_IMAGES_DIR = "theme-images";
const NAME = /^[0-9a-f]{64}\.(png|jpg|webp)$/;
const WANTED = "Use a still PNG, JPEG or WebP image";
const BROKEN = "That image file is damaged or incomplete.";

type Size = { width: number; height: number };

function pngSize(data: Buffer): Size {
  if (data.toString("latin1", 12, 16) !== "IHDR") throw new Error(BROKEN);
  // To the end, so one that was only partly downloaded isn't taken.
  for (let at = 8; at + 12 <= data.length; at += 12 + data.readUInt32BE(at)) {
    const chunk = data.toString("latin1", at + 4, at + 8);
    if (chunk === "acTL") throw new Error(`${WANTED}, not an animated one.`);
    if (chunk === "IEND") return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  throw new Error(BROKEN);
}

function jpegSize(data: Buffer): Size {
  for (let at = 2; at + 9 < data.length; ) {
    if (data[at] !== 0xff) throw new Error(BROKEN);
    const marker = data[at + 1];
    // Padding between segments.
    if (marker === 0xff) at++;
    // A start of frame: any of them but the tables sharing the range (DHT, JPG, DAC).
    else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      // The end marker, somewhere after the picture starts (a camera may write more behind it).
      if (data.lastIndexOf(Buffer.from([0xff, 0xd9])) < at) throw new Error(BROKEN);
      return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
    }
    else {
      const length = data.readUInt16BE(at + 2);
      if (length < 2) throw new Error(BROKEN);
      at += 2 + length;
    }
  }
  throw new Error(BROKEN);
}

function webpSize(data: Buffer): Size {
  if (data.length < 30 || data.readUInt32LE(4) + 8 > data.length) throw new Error(BROKEN);
  const kind = data.toString("latin1", 12, 16);
  if (kind === "VP8X") {
    if (data[20] & 0x02) throw new Error(`${WANTED}, not an animated one.`);
    return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
  }
  if (kind === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  if (kind === "VP8L") {
    const bits = data.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  throw new Error(BROKEN);
}

/** Refuses a file too big to be a background, before anything reads it. */
export function checkThemeImageSize(bytes: number): void {
  if (bytes > MAX_THEME_IMAGE_BYTES) throw new Error(`The image is ${(bytes / 1e6).toFixed(1)} MB. Scale it down to ${MAX_THEME_IMAGE_BYTES / 1e6} MB or less.`);
}

/** What an image is, or why it can't be a background. */
export function checkThemeImage(data: Buffer): Size & { extension: string } {
  const type = imageTypeFromHeader(data.toString("latin1", 0, 12));
  if (!type || type === "image/gif") throw new Error(`${WANTED}. SVG, GIF and other formats can't be backgrounds: export a PNG instead.`);
  checkThemeImageSize(data.length);
  let size: Size;
  try {
    size = type === "image/png" ? pngSize(data) : type === "image/jpeg" ? jpegSize(data) : webpSize(data);
  } catch (err) {
    throw err instanceof RangeError ? new Error(BROKEN) : err;
  }
  if (!size.width || !size.height) throw new Error(BROKEN);
  if (Math.max(size.width, size.height) > MAX_THEME_IMAGE_SIDE) {
    throw new Error(`The image is ${size.width}×${size.height}. Scale it down to ${MAX_THEME_IMAGE_SIDE} pixels or less on its longer side.`);
  }
  return { ...size, extension: IMAGE_EXTENSIONS[type] };
}

export class ThemeImages {
  constructor(private dir: string) {}

  /** Checks an image and keeps it; the same image is kept once. */
  save(data: Buffer): ThemeImage {
    const { width, height, extension } = checkThemeImage(data);
    const file = `${createHash("sha256").update(data).digest("hex")}.${extension}`;
    mkdirSync(this.dir, { recursive: true });
    // Whole or not at all, under a name that says what's in it.
    const partial = join(this.dir, `.${file}.partial`);
    writeFileSync(partial, data);
    renameSync(partial, join(this.dir, file));
    return { file, width, height };
  }

  /** A kept image as a data: URL, or null if there's no such image. */
  read(file: unknown): string | null {
    if (typeof file !== "string" || !NAME.test(file)) return null;
    try {
      const type = Object.entries(IMAGE_EXTENSIONS).find(([, extension]) => file.endsWith(`.${extension}`))![0];
      return `data:${type};base64,${readFileSync(join(this.dir, file), "base64")}`;
    } catch {
      return null;
    }
  }

  /** Deletes the images no theme uses. Never throws: one left over is only disk space until the next time. */
  keepOnly(files: Iterable<string>): void {
    const kept = new Set(files);
    try {
      for (const name of readdirSync(this.dir)) if (!kept.has(name)) rmSync(join(this.dir, name), { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[nimis] Couldn't clean up theme images: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
