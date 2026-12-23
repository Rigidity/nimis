import { joinMessage } from "@shared/plainNames";
import { withoutMentions } from "@shared/mentions";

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
  return withoutMentions(`${quoteLabel(quote)}\n${fence}\n${code}\n${fence}`);
}

export function reviewComments(pending: { source: string; quotes: DiffQuote[]; body: string }[]) {
  return joinMessage(["Review comments", ...pending.map(p =>
    joinMessage([p.source, ...p.quotes.map(quoteBlock), { text: p.body }], "\n"))]);
}

// A native selection spans rendered rows, potentially crossing sides and hunks.
// Explicit gutter ranges instead address a continuous interval in one file.
export interface SelectedRow {
  line: number;
  removed: boolean;
  text: string;
}
export function diffQuotes(rows: SelectedRow[], path: string, oldPath?: string | null) {
  const quotes: DiffQuote[] = [];
  for (const { line, removed, text } of rows) {
    const last = quotes.at(-1);
    // Both copies of split context can contribute to the same drag.
    if (last && last.removed === removed && last.start + last.lines.length - 1 === line) continue;
    if (last && last.removed === removed && last.start + last.lines.length === line) last.lines.push(text);
    else quotes.push({ path: removed ? (oldPath ?? path) : path, start: line, removed, lines: [text] });
  }
  return quotes;
}
