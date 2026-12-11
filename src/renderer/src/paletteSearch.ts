// What the command palette shows for what's typed: which commands and threads match, and in what order.
// Kept free of React so it can be tested.

import { defaultFilter } from "cmdk";
import type { Thread } from "@shared/types";

/** What an item is found by: its text, and other words that find it too. */
export interface Searchable {
  text: string;
  keywords?: readonly string[];
}

/**
 * The items matching `query`, best first (ties keep their order), scored by cmdk's own fuzzy match;
 * with no query, all of them in their own order. cmdk's built-in filtering isn't used because it
 * also reorders the groups, which would lift a settled thread above open ones.
 */
export function rankBy<T>(items: readonly T[], query: string, searchable: (item: T) => Searchable): T[] {
  const q = query.trim();
  if (!q) return [...items];
  return items
    .map((item, i) => {
      const { text, keywords = [] } = searchable(item);
      return { item, i, score: defaultFilter(text, q, [...keywords]) };
    })
    .filter((x) => x.score > 0)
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
  const ranked = rankBy(recent, query, (t) => ({ text: t.title, keywords: [projectName(t.projectId)] }));
  const groups: Record<ThreadTier, Thread[]> = { open: [], snoozed: [], settled: [] };
  for (const t of ranked) groups[threadTier(t)].push(t);
  return groups;
}
