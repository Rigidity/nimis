import type { BackendEvent, StoredEvent } from "@shared/types";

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

/** What timelineSync works with: useThreadEvents passes React's state setters; tests pass plain ones. */
export interface TimelineHost {
  getEvents(): Promise<StoredEvent[]>;
  setEvents(update: (events: StoredEvent[]) => StoredEvent[]): void;
  /** The timeline has loaded (at least once). */
  loaded(): void;
  onError(err: unknown): void;
}

/**
 * Keeps a thread's timeline: `load` takes a snapshot (at first, and again after a resync, when events
 * may have been missed), and `onEvent` adds live events, holding them while a load is in flight so
 * the snapshot can't lose them. A load that fails keeps what the page has (with what arrived live),
 * so approvals stay answerable. `cancel` stops a load in flight from changing anything.
 */
export function timelineSync(threadId: string, host: TimelineHost) {
  let pending = 0;
  let cancelled = false;
  let held: StoredEvent[] = [];
  const finish = (snapshot: StoredEvent[]) => {
    if (cancelled) return;
    // Only the last load in flight lets go of what was held, so an earlier snapshot can't drop an event a later one lacks.
    if (--pending > 0) return host.setEvents((es) => mergeEvents(snapshot, es));
    const arrived = held;
    held = [];
    host.setEvents((es) => mergeEvents(snapshot, [...es, ...arrived]));
    host.loaded();
  };
  const load = (): void => {
    pending++;
    host.getEvents().then(finish, (err: unknown) => {
      if (cancelled) return;
      host.onError(err);
      finish([]);
    });
  };
  return {
    load,
    onEvent(e: BackendEvent): void {
      if (e.type === "resync") return load();
      if (e.type !== "thread-event" || e.event.threadId !== threadId) return;
      if (pending > 0) held.push(e.event);
      else host.setEvents((es) => mergeEvents(es, [e.event]));
    },
    cancel(): void {
      cancelled = true;
    },
  };
}
