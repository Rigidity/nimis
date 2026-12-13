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
