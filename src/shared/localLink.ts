/** Only absolute, hostless Mac file URLs. Decode once, without URL's silent
 * normalization of hosts, backslashes, whitespace or dot segments. */
export function localLinkPath(url: unknown): string | null {
  if (typeof url !== "string" || !/^file:\/\/\/(?!\/)/i.test(url) || /[?#]|%2f/i.test(url)) return null;
  try {
    const path = decodeURIComponent(url.slice(7));
    if (/[\\\p{Cs}\p{Cc}\p{Bidi_Control}]/u.test(path) || path.split("/").some((part) => part === "." || part === "..")) return null;
    return path;
  } catch {
    return null;
  }
}

export const canPreviewLocalImage = (path: string) => /\.(?:png|jpe?g|gif|webp)$/i.test(path);

/**
 * Where an image in a reply points on this computer, whatever its extension: reading it says which ones work.
 * Decode once before any URL parser can normalize traversal or protocol-relative paths.
 */
export function localImageSource(src: unknown) {
  if (typeof src !== "string") return null;
  const file = localLinkPath(src);
  if (file) return { base: "absolute", path: file };
  if (/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(src)) return null;
  const base = src.startsWith("/") ? "absolute" : src.startsWith("~/") ? "home" : "thread";
  const path = localLinkPath("file:///" + src.replace(/^[~.]?\//, ""));
  return path ? { base, path } : null;
}

/** Codex reports a filesystem path, not Markdown. Preserve literal %, # and ? through preview decoding. */
export function viewedImageSource(path: unknown): string | null {
  if (typeof path !== "string" || !path || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) return null;
  const src = path.replaceAll("%", "%25").replaceAll("#", "%23").replaceAll("?", "%3F");
  return localImageSource(src) ? src : null;
}

/** Older Codex imageView completions carry just this result alongside the Read call. */
export const VIEWED_IMAGE = "Viewed the image.";

/** Whether a Read's result is such a completion: never an arbitrary Read, or a filename in output. */
export const isViewedImage = (text: string) => text === VIEWED_IMAGE || text === VIEWED_IMAGE + "\n[image]";
