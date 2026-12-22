// Background images on this device: fetched from nimis once, kept in IndexedDB so a phone shows its own at
// once and without a connection, and scaled down before one picked here is sent.

import { MAX_THEME_IMAGE_BYTES, MAX_THEME_IMAGE_SIDE } from "@shared/theme";

const DATABASE = "nimis-theme-images";
const STORE = "images";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function images<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = indexedDB.open(DATABASE, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  const db = await request(open);
  try {
    return await request(run(db.transaction(STORE, mode).objectStore(STORE)));
  } finally {
    db.close();
  }
}

/** An image as a blob: URL, from this device or from nimis; null if nimis no longer has it, or if it isn't `wanted` by the time it's here. */
export async function loadThemeImage(file: string, wanted: () => boolean): Promise<string | null> {
  // A browser that refuses storage (a private window) fetches it each time.
  const saved = await images<Blob | undefined>("readonly", (store) => store.get(file)).catch(() => undefined);
  if (saved) return URL.createObjectURL(saved);
  const data = await window.nimis.themeImage(file);
  if (!data || !wanted()) return null;
  const blob = dataBlob(data);
  // Only the one shown is kept, so switching themes doesn't fill the device.
  await images("readwrite", (store) => (store.clear(), store.put(blob, file))).catch(() => {});
  return URL.createObjectURL(blob);
}

/** Forgets what this device kept: its theme has no image now, or it isn't paired any more. */
export function forgetThemeImages(): void {
  try {
    indexedDB.deleteDatabase(DATABASE);
  } catch {
    // It never had storage to forget.
  }
}

/** A base64 data: URL's contents. Not by fetching it, which the page's Content-Security-Policy refuses. */
function dataBlob(url: string): Blob {
  const [head, data] = url.split(",", 2);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: head.slice("data:".length).split(";")[0] });
}

/**
 * A picked image as a JPEG small enough to be a background, on `backdrop` where it's see-through. Drawing
 * it again also leaves out what the file says about where and when it was taken.
 */
export async function fitThemeImage(file: Blob, backdrop: string): Promise<Blob> {
  if (file.type && !file.type.startsWith("image/")) throw new Error("Choose an image.");
  if (file.type === "image/svg+xml" || file.type === "image/gif") throw new Error("Choose a still PNG, JPEG or WebP image.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("This browser can't read that image. Choose a PNG, JPEG or WebP image.");
  }
  try {
    const fit = Math.min(1, MAX_THEME_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    for (const [scale, quality] of [[1, 0.88], [1, 0.75], [0.75, 0.75], [0.5, 0.7], [0.35, 0.6]]) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * fit * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * fit * scale));
      const context = canvas.getContext("2d");
      if (!context) break;
      context.fillStyle = backdrop;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
      if (blob?.type === "image/jpeg" && blob.size <= MAX_THEME_IMAGE_BYTES) return blob;
    }
    throw new Error("That image couldn't be made small enough. Try another.");
  } finally {
    bitmap.close();
  }
}
