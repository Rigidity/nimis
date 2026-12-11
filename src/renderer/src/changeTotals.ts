import { useSyncExternalStore } from "react";
import type { ChangeTotals } from "@shared/types";

// Every worktree thread's change totals, shared by the sidebar rows and the thread header. Loaded on
// first use, then kept current from changes-updated events.

let totals: Readonly<Record<string, ChangeTotals>> = {};
const listeners = new Set<() => void>();
let started = false;

function set(next: Readonly<Record<string, ChangeTotals>>) {
  totals = next;
  for (const listener of listeners) listener();
}

type Totals = Readonly<Record<string, ChangeTotals>>;

/**
 * The totals once the first load arrives: what it loaded, except for threads whose totals arrived
 * live while it loaded (`live`), which are newer. `current` holds those, less any cleared since.
 */
export function mergeLoaded(loaded: Totals, current: Totals, live: ReadonlySet<string>): Totals {
  const merged: Record<string, ChangeTotals> = {};
  for (const [id, t] of Object.entries(loaded)) if (!live.has(id)) merged[id] = t;
  return { ...merged, ...current };
}

function onlyLive(current: Totals, live: ReadonlySet<string>): Totals {
  return Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id)));
}

function start() {
  if (started) return;
  started = true;
  // Threads whose totals arrived while this loaded have newer ones than it.
  const live = new Set<string>();
  // A deleted thread's totals are cleared by a changes-updated event too.
  // Loaded again after a resync, when updates may have been missed: then only the totals that arrive
  // while it loads are newer than it, not the rest of what's shown.
  const load = (resync: boolean) => {
    live.clear();
    void window.nimis.changeTotals().then((loaded) => set(mergeLoaded(loaded, resync ? onlyLive(totals, live) : totals, live)));
  };
  window.nimis.onEvent((e) => {
    if (e.type === "resync") return load(true);
    if (e.type !== "changes-updated") return;
    live.add(e.threadId);
    const { [e.threadId]: _old, ...rest } = totals;
    set(e.totals ? { ...rest, [e.threadId]: e.totals } : rest);
  });
  load(false);
}

function subscribe(listener: () => void) {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The thread's last counted change totals, or null before they're counted (or for a thread without a worktree). */
export function useChangeTotals(threadId: string): ChangeTotals | null {
  return useSyncExternalStore(subscribe, () => totals[threadId] ?? null);
}
