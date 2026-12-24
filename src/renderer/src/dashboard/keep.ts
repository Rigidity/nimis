import { useState } from "react";
import { flushSync } from "react-dom";

/** What's folded and which card is open, kept while the page is away (a thread is open), so coming back finds it as it was. */
const kept = new Map<string, unknown>();

/** useState whose value outlives the component, by `key`, until the window reloads. */
export function useKept<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, set] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial));
  return [value, (next) => {
    kept.set(key, next);
    set(next);
  }];
}

/** Where the page was scrolled to when it was last open. */
export const keptScroll = { top: 0 };

/** Marks the page's scrolling element for keepPlace. */
export const SCROLLER = "data-dashboard-scroll";

/**
 * Makes `change` without moving `row` under the finger that tapped it, as when opening one report closes
 * a longer one above. A row scrolled out at the top comes back into view.
 */
export function keepPlace(row: HTMLElement | null, change: () => void): void {
  const scroller = row?.closest<HTMLElement>(`[${SCROLLER}]`);
  if (!row || !scroller) return change();
  const top = () => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const before = top();
  flushSync(change);
  if (row.isConnected) scroller.scrollTop += top() - Math.max(before, 8);
  else if (before < 0) scroller.scrollTop += before - 8;
}
