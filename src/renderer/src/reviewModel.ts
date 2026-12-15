import { diffArrays, diffWordsWithSpace } from "diff";
import type { ReviewFile } from "@shared/types";

export interface ModelInput extends ReviewFile {
  viewed: string | null;
  since: boolean;
  ignore: boolean;
}
export interface Row {
  old?: number;
  next?: number;
  change: boolean;
}
export interface Model {
  old: string[];
  next: string[];
  rows: Row[];
  hunks: number[][];
  fallback: boolean;
}

const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
export function reviewModel({ before, after, viewed, since, ignore }: ModelInput): Model {
  const old = lines(since && viewed !== null ? viewed : before),
    next = lines(after);
  const normalize = (a: string[]) => (ignore ? a.map((l) => l.replace(/[^\S\n]/g, "")) : a);
  const changes = diffArrays(normalize(old), normalize(next), { timeout: 900 });
  let a = 0,
    b = 0;
  const rows: Row[] = [];
  const hunks: number[][] = [];
  // On a pathological rewrite, keep every line and show the entire replacement.
  const parts = changes ?? [
    { removed: true, added: false, count: old.length },
    { added: true, removed: false, count: next.length },
  ];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      for (let j = 0; j < part.count; j++) rows.push({ old: ++a, next: ++b, change: false });
      continue;
    }
    const removed = part.removed ? part.count : 0;
    const added = part.added ? part.count : parts[i + 1]?.added ? parts[++i].count : 0;
    const start = rows.length;
    for (let j = 0; j < Math.max(removed, added); j++) rows.push({ old: j < removed ? ++a : undefined, next: j < added ? ++b : undefined, change: true });
    const prev = hunks.at(-1);
    if (prev && prev[1] + 6 >= start) prev[1] = rows.length;
    else hunks.push([start, rows.length]);
  }
  return { old, next, rows, hunks, fallback: !changes };
}

export function contextRanges(model: Model, full: boolean, extra: Record<number, number>) {
  const ranges = model.hunks.map(([start, end], i) => [
    Math.max(0, start - 3 - (extra[i * 2] ?? 0)),
    Math.min(model.rows.length, end + 3 + (extra[i * 2 + 1] ?? 0)),
  ]);
  if (full) return [[0, model.rows.length]];
  // Divide any overlap at the next change so no row is repeated or lost.
  for (let i = 1; i < ranges.length; i++) {
    ranges[i - 1][1] = Math.min(ranges[i - 1][1], model.hunks[i][0]);
    ranges[i][0] = Math.max(ranges[i][0], ranges[i - 1][1]);
  }
  return ranges;
}

export function wordRanges(old: string, next: string) {
  const ranges: { old: number[][]; next: number[][] } = { old: [], next: [] };
  let a = 0,
    b = 0;
  for (const p of diffWordsWithSpace(old, next, { maxEditLength: 150 }) ?? []) {
    const n = p.value.length;
    if (p.added) ranges.next.push([b, b + n]);
    if (p.removed) ranges.old.push([a, a + n]);
    if (!p.added) a += n;
    if (!p.removed) b += n;
  }
  return ranges;
}

export const generated = (path: string) =>
  /(^|\/)(?:[^/]*\.lock|(?:package-lock|composer\.lock|npm-shrinkwrap|pnpm-lock|bun\.lockb|go\.sum)(?:\..*)?|generated|dist|vendor|__generated__)(?:\/|$)|\.(?:min|generated|g|pb)\.|\.map$/i.test(
    path,
  );
