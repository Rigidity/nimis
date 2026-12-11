// What the command palette shows for what's typed: which commands and threads match, and in what order.
// Kept free of React so it can be tested.

import type { Thread } from "@shared/types";

/**
 * How well `query` matches `text`, higher being better, or null if it doesn't. Case is ignored. The
 * whole query as one piece of the text beats its letters spread out, a piece starting a word beats one
 * inside a word, and a match near the start beats one further in. An empty query matches everything, as 0.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();

  const at = t.indexOf(q);
  if (at !== -1) {
    // A later word start beats an earlier mid-word hit ("set" in "Reset settings" counts as "settings").
    const wordAt = wordStartIndex(t, q);
    return wordAt !== -1 ? 1200 - Math.min(wordAt, 100) : 1000 - Math.min(at, 100);
  }

  // Letters in order, each one as soon as possible, with a bonus for starting a word and a cost for gaps.
  let score = 0;
  let from = 0;
  let last = -1;
  for (const ch of q) {
    if (ch === " ") continue;
    const i = t.indexOf(ch, from);
    if (i === -1) return null;
    if (i === 0 || !isWordChar(t[i - 1])) score += 10;
    if (last !== -1) score -= Math.min(i - last - 1, 10);
    last = i;
    from = i + 1;
  }
  return score;
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}]/u.test(ch);
}

/** Where `q` first appears at the start of a word in `t`, or -1. */
function wordStartIndex(t: string, q: string): number {
  for (let i = t.indexOf(q); i !== -1; i = t.indexOf(q, i + 1)) {
    if (i === 0 || !isWordChar(t[i - 1])) return i;
  }
  return -1;
}

/** The best score over several texts (a name and its keywords, say), or null if none matches. */
export function bestScore(query: string, texts: readonly string[]): number | null {
  let best: number | null = null;
  for (const text of texts) {
    const s = fuzzyScore(query, text);
    if (s !== null && (best === null || s > best)) best = s;
  }
  return best;
}

/** The items matching `query`, best first; with no query, all of them in their own order. */
export function rankBy<T>(items: readonly T[], query: string, texts: (item: T) => readonly string[]): T[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, i) => ({ item, i, score: bestScore(query, texts(item)) }))
    .filter((x): x is { item: T; i: number; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.item);
}

/** Which of the palette's thread groups a thread goes in. */
export type ThreadTier = "open" | "snoozed" | "settled";

export function threadTier(t: Thread): ThreadTier {
  if (t.settledAt !== null) return "settled";
  if (t.snoozedUntil !== null) return "snoozed";
  return "open";
}

/**
 * The threads matching `query` by title (or their project's name), in three groups: open threads,
 * then snoozed, then settled. Within each, the best match comes first, and with no query the most
 * recently updated.
 */
export function rankThreads(
  threads: readonly Thread[],
  query: string,
  projectName: (projectId: string) => string,
): Record<ThreadTier, Thread[]> {
  const recent = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
  const ranked = rankBy(recent, query, (t) => [t.title, `${projectName(t.projectId)} ${t.title}`]);
  const groups: Record<ThreadTier, Thread[]> = { open: [], snoozed: [], settled: [] };
  for (const t of ranked) groups[threadTier(t)].push(t);
  return groups;
}
