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

/** A saved page ending at the current row count stays open to live updates. */
export function restoredWindow(rows: number, saved: "bottom" | HistoryWindow | undefined): HistoryWindow {
  const to = saved && saved !== "bottom" ? saved.to : undefined;
  return { from: firstShownRow(rows, saved), to: to && to < rows ? to : undefined };
}

/** Cached linked sessions deliver missed pages as live events. Leave room for
 * ordinary appends, then keep the reader's page or advance the live end. */
export function windowAfterGrowth(pinned: { range: HistoryWindow; rows: number }, rows: number, following: boolean): HistoryWindow {
  const { range } = pinned;
  const limit = pinned.rows + FIRST_ROWS;
  if (range.to !== undefined || rows <= limit) return range;
  return following ? restoredWindow(rows, "bottom") : { from: range.from, to: limit };
}

/** Match the first data-seq anchor. A reply's reasoning or tools can be on the previous page. */
export function rowOfMessage(items: readonly Item[], seq: number): number {
  return items.findIndex(item => (item.kind === "user" || item.kind === "assistant-text") && Number.parseInt(item.key, 10) === seq);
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
  if (typeof target === "number") {
    const hit = row(target);
    return { from: starts[Math.max(0, hit - PAGE)] ?? 0, to: starts[hit + PAGE + 1] };
  }
  let first = row(current.from);
  let end = current.to === undefined ? starts.length : row(current.to - 1) + 1;
  if (target === "earlier") {
    first = Math.max(0, first - PAGE);
    end = Math.min(end, first + KEEP);
  } else {
    end = Math.min(starts.length, end + PAGE);
    first = Math.max(first, end - KEEP);
  }
  return { from: starts[Math.max(0, first)] ?? 0, to: starts[end] };
}
