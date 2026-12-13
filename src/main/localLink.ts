import { lstat } from "node:fs/promises";
import { localLinkPath } from "@shared/localLink";

/** No path is ever dispatched to its associated application. Quick Look
 * previews the file and Finder selects the directory in its parent. */
export async function viewLocalLink(url: unknown, actions: { preview(path: string): void; reveal(path: string): void }): Promise<void> {
  const path = localLinkPath(url)?.replace(/\/+$/, "");
  if (!path) throw new Error("Invalid local link.");
  const info = await lstat(path).catch(() => null);
  if (!info) throw new Error("Can't find or access this item on your Mac.");
  if (info.isDirectory() && !/\.app$/i.test(path)) return actions.reveal(path);
  if (info.isFile() && !(info.mode & 0o111) && /\.(?:jpe?g|png|gif|webp|heic|tiff?|bmp|avif)$/i.test(path)) {
    return actions.preview(path);
  }
  throw new Error("Only folders and supported images can be viewed. Apps, executables and symbolic links are blocked.");
}
