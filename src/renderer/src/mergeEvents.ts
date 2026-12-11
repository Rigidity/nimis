import type { StoredEvent } from "@shared/types";

/**
 * A thread's timeline from a snapshot of it (`loaded`) and the events the page already had or got
 * while the snapshot loaded (`extra`): each event once, in order. A thread's events are only ever
 * added, so the snapshot holds every one the page had, and whatever it lacks arrived after it.
 */
export function mergeEvents(loaded: StoredEvent[], extra: StoredEvent[]): StoredEvent[] {
  const seen = new Set(loaded.map((e) => e.seq));
  const added = extra.filter((e) => !seen.has(e.seq) && seen.add(e.seq));
  return added.length === 0 ? loaded : [...loaded, ...added].sort((a, b) => a.seq - b.seq);
}
