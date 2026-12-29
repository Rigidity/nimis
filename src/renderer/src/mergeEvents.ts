import { changeToolResults } from "@shared/toolResults";
import { type BackendEvent, importedMessage, type NimisApi, type StoredEvent, type ToolResult } from "@shared/types";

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

/** Whether an event is missing some of its tool output. */
function leavesOut(stored: StoredEvent | undefined): boolean {
  const event = stored && importedMessage(stored.event);
  return event?.kind === "tool-results" && event.results.some((result) => result.leftOut);
}

/** What a load returned, but with the page's own copy of an event whose tool output it left out: that has as much or more. */
function withOutputHere(loaded: StoredEvent[], here: StoredEvent[]): StoredEvent[] {
  const bySeq = new Map(here.map((e) => [e.seq, e]));
  return loaded.map((e) => (leavesOut(e) && bySeq.get(e.seq)) || e);
}

/** What timelineSync works with: useThreadEvents passes React's state setters; tests pass plain ones. */
export interface TimelineHost {
  getEvents: NimisApi["getEvents"];
  /** Loads leave out older tool output, for loadOutput to fetch, until loadAll. */
  leaveOutOldOutput: boolean;
  toolOutput: NimisApi["toolOutput"];
  setEvents(events: StoredEvent[]): void;
  /** The timeline has loaded (at least once). */
  loaded(): void;
  /** Why the history isn't shown, when no load has been answered yet; null once one is. */
  missing(err: unknown): void;
  /**
   * Events may be missing after each of these seqs, since the page lost touch there and hasn't caught
   * up: `err` is why. None once it has.
   */
  gaps(after: number[], err: unknown): void;
  /** Another load failed, which leaves the history that's shown. */
  onError(err: unknown): void;
}

/**
 * Keeps a thread's timeline: `load` takes a snapshot (at first, and again after a resync, when events
 * may have been missed), and `onEvent` adds live events, holding them while a load is in flight so
 * the snapshot can't lose them. Loading again says what the page has, so nimis can answer with only the
 * rest. A load that fails keeps what the page has (with what arrived live), so approvals stay
 * answerable, and says where events may be missing. `cancel` stops a load in flight from changing anything.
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
  /**
   * Where the page lost touch: the last event it had, and the first load asked for since. Only that load
   * or a later one is sure to bring what it missed. It shows once that load fails.
   */
  let gaps: { after: number; ask: number; failed: boolean }[] = [];
  let gapError: unknown = null;
  const showGaps = () => host.gaps([...new Set(gaps.filter((gap) => gap.failed).map((gap) => gap.after))], gapError);
  let { leaveOutOldOutput } = host;
  /** The load that brings all output, while it's under way: why it failed, or null. */
  let all: Promise<unknown> | null = null;
  const show = (next: StoredEvent[]) => {
    events = next;
    host.setEvents(next);
  };
  const finish = (snapshot: StoredEvent[]) => {
    if (cancelled) return;
    snapshot = withOutputHere(snapshot, [...events, ...held]);
    // Only the last load in flight lets go of what was held, so an earlier snapshot can't drop an event a later one lacks.
    if (--pending > 0) return show(mergeEvents(snapshot, events));
    const arrived = held;
    held = [];
    show(mergeEvents(snapshot, [...events, ...arrived]));
    host.loaded();
  };
  /** Resolves with why it failed, or null. */
  const load = (): Promise<unknown> => {
    pending++;
    const mine = ++asked;
    // To get what's left out, it asks for everything.
    const had = !leaveOutOldOutput && events.some(leavesOut) ? null : version;
    return host.getEvents(threadId, { version: had, seq: events.at(-1)?.seq ?? 0, count: events.length, ...(leaveOutOldOutput && { leaveOutOldOutput: true }) }).then((answer) => {
      if (cancelled) return null;
      shown = true;
      host.missing(null);
      // A later load was answered first: the page has all of this, and this copy may be from before a change.
      if (mine < answered) return (finish([]), null);
      answered = mine;
      // An older nimis always answers with the whole list.
      const sent = Array.isArray(answer) ? { version: null, events: answer } : answer;
      // One asked for before the page lost touch may still bring some of what followed.
      const last = sent.events.at(-1)?.seq ?? 0;
      gaps = gaps.filter((gap) => gap.ask > mine).map((gap) => ({ ...gap, after: Math.max(gap.after, last) }));
      showGaps();
      // With the version asked with, this may be only the rest of a copy that an earlier load's answer has since replaced.
      version = sent.version === had && version !== had ? null : sent.version;
      finish(sent.events);
      return null;
    }, (err: unknown) => {
      if (cancelled) return null;
      gaps = gaps.map((gap) => (gap.ask === mine ? { ...gap, failed: true } : gap));
      if (gaps.some((gap) => gap.failed)) gapError = err;
      if (!shown) host.missing(err);
      else if (gaps.some((gap) => gap.failed)) showGaps();
      else host.onError(err);
      finish([]);
      return err;
    });
  };
  return {
    load,
    onEvent(e: BackendEvent): void {
      if (e.type === "resync") {
        const after = Math.max(events.at(-1)?.seq ?? 0, held.at(-1)?.seq ?? 0);
        const same = gaps.find((gap) => gap.after === after);
        if (same) same.ask = asked + 1;
        else gaps.push({ after, ask: asked + 1, failed: false });
        return void load();
      }
      if (e.type !== "thread-event" || e.event.threadId !== threadId) return;
      if (pending > 0) held.push(e.event);
      // Linked catch-up delivers a whole page in sequence. Avoid rebuilding
      // a set and sorting the complete history for every new event.
      else if (e.event.seq > (events.at(-1)?.seq ?? 0)) show(events.concat(e.event));
      else show(mergeEvents(events, [e.event]));
    },
    /** Fetches a tool call's output and puts it in the event that left it out. Rejects if it can't. */
    async loadOutput(seq: number, toolId: string): Promise<void> {
      // The change that opened this card may have loadAll called next.
      await null;
      const error = await all;
      if (error) throw error;
      if (cancelled || !leavesOut(events.find((e) => e.seq === seq))) return;
      const text = await host.toolOutput(threadId, seq, toolId);
      if (cancelled) return;
      const add = (result: ToolResult): ToolResult => (result.leftOut && result.toolId === toolId ? { ...result, text, leftOut: undefined } : result);
      show(events.map((e) => (e.seq === seq ? changeToolResults(e, add) : e)));
    },
    /** Loads all tool output from now on, and what was left out so far. */
    loadAll(): void {
      if (!leaveOutOldOutput) return;
      leaveOutOldOutput = false;
      all = load().finally(() => (all = null));
    },
    cancel(): void {
      cancelled = true;
    },
  };
}
