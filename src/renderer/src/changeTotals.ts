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

function start() {
  if (started) return;
  started = true;
  // Threads whose totals arrived while this loaded have newer ones than it.
  const live = new Set<string>();
  window.nimis.onEvent((e) => {
    if (e.type === "thread-deleted") {
      const { [e.threadId]: _gone, ...rest } = totals;
      set(rest);
      return;
    }
    if (e.type !== "changes-updated") return;
    live.add(e.threadId);
    const { [e.threadId]: _old, ...rest } = totals;
    set(e.totals ? { ...rest, [e.threadId]: e.totals } : rest);
  });
  void window.nimis.changeTotals().then((loaded) => {
    const merged: Record<string, ChangeTotals> = {};
    for (const [id, t] of Object.entries(loaded)) if (!live.has(id)) merged[id] = t;
    set({ ...merged, ...Object.fromEntries(Object.entries(totals).filter(([id]) => live.has(id))) });
  });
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
