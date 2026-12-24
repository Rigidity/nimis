import type { BackendEvent, EventsAnswer, EventsHeld, StoredEvent } from "@shared/types";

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
  getEvents(held: EventsHeld): Promise<EventsAnswer | StoredEvent[]>;
  setEvents(events: StoredEvent[]): void;
  /** The timeline has loaded (at least once). */
  loaded(): void;
  onError(err: unknown): void;
}

/**
 * Keeps a thread's timeline: `load` takes a snapshot (at first, and again after a resync, when events
 * may have been missed), and `onEvent` adds live events, holding them while a load is in flight so
 * the snapshot can't lose them. Loading again says what the page has, so nimis can answer with only the
 * rest. A load that fails keeps what the page has (with what arrived live), so approvals stay
 * answerable. `cancel` stops a load in flight from changing anything.
 */
export function timelineSync(threadId: string, host: TimelineHost) {
  let pending = 0;
  let cancelled = false;
  let held: StoredEvent[] = [];
  let events: StoredEvent[] = [];
  let version: string | null = null;
  const show = (next: StoredEvent[]) => {
    events = next;
    host.setEvents(next);
  };
  const finish = (snapshot: StoredEvent[]) => {
    if (cancelled) return;
    // Only the last load in flight lets go of what was held, so an earlier snapshot can't drop an event a later one lacks.
    if (--pending > 0) return show(mergeEvents(snapshot, events));
    const arrived = held;
    held = [];
    show(mergeEvents(snapshot, [...events, ...arrived]));
    host.loaded();
  };
  const load = (): void => {
    pending++;
    host.getEvents({ version, seq: events.at(-1)?.seq ?? 0, count: events.length }).then((answer) => {
      // An older nimis always answers with the whole list.
      const { whole, events: sent } = Array.isArray(answer) ? { whole: true, events: answer } : answer;
      // What the page has is now this answer's, whatever a load that overlapped it gave.
      if (whole) version = Array.isArray(answer) ? null : answer.version;
      finish(whole ? sent : mergeEvents(events, sent));
    }, (err: unknown) => {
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
      else show(mergeEvents(events, [e.event]));
    },
    cancel(): void {
      cancelled = true;
    },
  };
}
