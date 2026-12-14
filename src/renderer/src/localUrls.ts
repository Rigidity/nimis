/** Links printed by shell commands, not a claim that the server is still running. */
export function localUrls(output: string): string[] {
  const urls = new Set<string>();
  // Strip terminal colours (e.g. Vite highlights the port), then check the whole
  // authority before URL can normalize unusual IP spellings or discard credentials.
  const plain = output.replace(/\x1b\[[\d;]*m/g, "");
  for (const match of plain.matchAll(/(?:^|[\s("'<>\x60])(?<url>https?:\/\/[^\s"'<>\x60]+)/gi)) {
    const token = match.groups!.url.replace(/[),.]+$/, "");
    if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:[/?#]|$)/i.test(token)) continue;
    if (token.includes("\\") || !URL.canParse(token)) continue;
    const url = new URL(token);
    if (url.port === "0") continue;
    urls.add(url.href);
    if (urls.size === 3) break;
  }
  return [...urls];
}
