import type { Settings } from "@shared/types";
import { type Item, dayStarts, timelineRows } from "./timelineItems";

/** How many of a thread's latest timeline rows are mounted when it opens. */
export const FIRST_ROWS = 40;
/** Count displayed rows when paging. Many progress messages can fold into one. */
const PAGE = 16;
const KEEP = PAGE * 6;

/** Raw item indices, with an open end for live events. */
export type HistoryWindow = { from: number; to?: number };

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

/** Compute the display boundaries lazily, once per timeline. Opening the
 * latest page doesn't need to group or date the whole history. */
export function historyPages(items: Item[], liveAfter: number | null, mode: Settings["intermediateText"]) {
  let starts: number[] | undefined;
  return (current: HistoryWindow, target: "earlier" | "later" | number) => {
    if (!starts) {
      const indices = new Map(items.map((item, i) => [item.key, i]));
      starts = timelineRows(items, 0, liveAfter, mode, dayStarts(items)).map(row => indices.get(row.key)!);
    }
    return pageHistory(starts, current, target);
  };
}

/** Cut only between displayed rows so a folded match and its disclosure stay together. */
function pageHistory(starts: number[], current: HistoryWindow, target: "earlier" | "later" | number): HistoryWindow {
  const row = (item: number) => starts.findLastIndex(start => start <= item);
  let first = row(current.from);
  let end = current.to === undefined ? starts.length : row(current.to - 1) + 1;
  if (target === "earlier") {
    first = Math.max(0, first - PAGE);
    end = Math.min(end, first + KEEP);
  } else if (target === "later") {
    end = Math.min(starts.length, end + PAGE);
    first = Math.max(first, end - KEEP);
  } else {
    const hit = row(target);
    first = hit - PAGE;
    end = hit + PAGE + 1;
  }
  return { from: starts[Math.max(0, first)] ?? 0, to: starts[end] };
}
