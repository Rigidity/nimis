export interface DiffQuote {
  path: string;
  start: number;
  removed: boolean;
  lines: string[];
}

export function quoteLabel({ path, start, lines, removed }: DiffQuote) {
  return `${path}:${start}-${start + lines.length - 1}${removed ? " (removed)" : ""}`;
}

export function quoteBlock(quote: DiffQuote) {
  const code = quote.lines.join("\n");
  let length = 3;
  for (const [run] of code.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
  const fence = "`".repeat(length);
  return `${quoteLabel(quote)}\n${fence}\n${code}\n${fence}`;
}

/** Expand the selected character interval [start, end) to whole lines on each side of each hunk. */
export function diffQuotes(body: string, start: number, end: number, path: string, oldPath?: string): DiffQuote[] {
  const quotes: DiffQuote[] = [];
  let before = 0;
  let after = 0;
  let offset = 0;
  let current: DiffQuote | undefined;
  for (const row of body.split("\n")) {
    if (offset >= end) break;
    const selected = offset + row.length >= start;
    offset += row.length + 1;
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (header) {
      before = Number(header[1]);
      after = Number(header[2]);
      current = undefined;
      continue;
    }
    if (!/^[ +-]/.test(row)) continue;
    const removed = row.startsWith("-");
    const line = removed ? before : after;
    if (!row.startsWith("+")) before++;
    if (!removed) after++;
    if (!selected || !line) continue;
    if (!current || current.removed !== removed) {
      current = { path: removed ? oldPath ?? path : path, start: line, removed, lines: [] };
      quotes.push(current);
    }
    current.lines.push(row.slice(1));
  }
  return quotes;
}
