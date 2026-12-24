import type { BackendEvent, NimisApi, StoredEvent } from "@shared/types";

/**
 * A thread's timeline from what a load returned (`loaded`: all of it, or only what the page lacked) and
 * the events the page already had or got meanwhile (`extra`): each event once, in order. Where both have
 * one, the loaded one counts.
 */
export function mergeEvents(loaded: StoredEvent[], extra: StoredEvent[]): StoredEvent[] {
  const seen = new Set(loaded.map((e) => e.seq));
  const added = extra.filter((e) => !seen.has(e.seq) && seen.add(e.seq));
  return added.length === 0 ? loaded : [...loaded, ...added].sort((a, b) => a.seq - b.seq);
}

/** What timelineSync works with: useThreadEvents passes React's state setters; tests pass plain ones. */
export interface TimelineHost {
  getEvents: NimisApi["getEvents"];
  setEvents(events: StoredEvent[]): void;
  /** The timeline has loaded (at least once). */
  loaded(): void;
  /** Why the history isn't shown, when no load has been answered yet; null once one is. */
  missing(err: unknown): void;
  /** A later load failed, which leaves the history that's shown. */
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
  let shown = false;
  let held: StoredEvent[] = [];
  let events: StoredEvent[] = [];
  let version: string | null = null;
  /** Loads asked for, and the latest that was answered. */
  let asked = 0;
  let answered = 0;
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
    const mine = ++asked;
    const had = version;
    host.getEvents(threadId, { version, seq: events.at(-1)?.seq ?? 0, count: events.length }).then((answer) => {
      if (cancelled) return;
      shown = true;
      host.missing(null);
      // A later load was answered first: the page has all of this, and this copy may be from before a change.
      if (mine < answered) return finish([]);
      answered = mine;
      // An older nimis always answers with the whole list.
      const sent = Array.isArray(answer) ? { version: null, events: answer } : answer;
      // With the version asked with, this may be only the rest of a copy that an earlier load's answer has since replaced.
      version = sent.version === had && version !== had ? null : sent.version;
      finish(sent.events);
    }, (err: unknown) => {
      if (cancelled) return;
      if (shown) host.onError(err);
      else host.missing(err);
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
