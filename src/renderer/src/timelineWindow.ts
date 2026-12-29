import type { Item } from "./timelineItems";

/** How many of a thread's latest timeline rows are mounted when it opens. */
export const FIRST_ROWS = 40;
/** How many earlier rows are mounted each time the reader scrolls up near the first one shown. */
export const EARLIER_ROWS = 40;

/**
 * The first row to mount when a thread opens: the one it had when it was left scrolled up (so the
 * saved scroll position lands on the same content), else enough to show the latest FIRST_ROWS.
 */
export function firstShownRow(rows: number, saved: "bottom" | { from: number } | undefined): number {
  if (saved && saved !== "bottom") return Math.min(saved.from, Math.max(0, rows - 1));
  return Math.max(0, rows - FIRST_ROWS);
}

/**
 * The row a stored message starts in: the first whose key is its event's seq (a message with
 * several blocks has keys like "12.0", "12.1"). -1 when it isn't in the timeline.
 */
export function rowOfMessage(items: readonly { key: string }[], seq: number): number {
  return items.findIndex((item) => Number.parseInt(item.key, 10) === seq);
}

/** A folded activity is keyed by its first entry. Mount the possible group together
 * so prepending an earlier page won't replace the matched text and its Range. */
export function searchWindowStart(items: readonly Item[], row: number): number {
  if (items[row]?.kind !== "assistant-text") return row;
  while (row > 0 && ["assistant-text", "reasoning", "tools"].includes(items[row - 1].kind)) row--;
  return row;
}
