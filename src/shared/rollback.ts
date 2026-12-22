// What rolling a thread back leaves of its conversation. The timeline keeps every event: a
// "rolled-back" event says where the conversation carries on from, and what came between is undone.

import { finishedTurns, type ForkPoint } from "./forks";
import type { ProviderId } from "./providers";
import type { StoredEvent, ThreadEvent } from "./types";

type RolledBack = Extract<ThreadEvent, { kind: "rolled-back" }>;

/**
 * The stretches of a thread that rollbacks undid, newest first: the events after `after` and before
 * `before` aren't part of its conversation. `rollbacks` are its rolled-back events, in any order. One
 * that was itself undone (by a later rollback, or by Undo, which goes back to just before it) counts for nothing.
 */
export function undoneRanges(rollbacks: readonly { seq: number; to: number }[]): { after: number; before: number }[] {
  const ranges: { after: number; before: number }[] = [];
  let live = Infinity;
  for (const { seq, to } of [...rollbacks].sort((a, b) => b.seq - a.seq)) {
    if (seq > live) continue;
    ranges.push({ after: to, before: seq });
    live = to;
  }
  return ranges;
}

/** Whether a rollback undid the event `seq`, given undoneRanges. */
export const isUndone = (ranges: readonly { after: number; before: number }[], seq: number) => ranges.some((r) => seq > r.after && seq < r.before);

/** Those of a thread's events (oldest first). */
const rollbacksIn = (events: readonly StoredEvent[]) => events.flatMap(({ seq, event }) => (event.kind === "rolled-back" ? [{ seq, to: event.to }] : []));

/** The events that are still part of the thread's conversation. */
export function liveEvents<T extends StoredEvent>(events: readonly T[]): readonly T[] {
  const ranges = undoneRanges(rollbacksIn(events));
  return ranges.length ? events.filter((e) => !isUndone(ranges, e.seq)) : events;
}

/** The seqs of the events that rollbacks undid. */
export function undoneSeqs(events: readonly StoredEvent[]): ReadonlySet<number> {
  const ranges = undoneRanges(rollbacksIn(events));
  return new Set(ranges.length ? events.flatMap(({ seq }) => (isUndone(ranges, seq) ? [seq] : [])) : []);
}

/** Events that mean the conversation went on: a message, or a turn that ran or was cut off. */
const PROGRESS = new Set<ThreadEvent["kind"]>(["user", "user-answer", "reply", "tool-results", "turn-end", "error", "interrupted", "resumed", "provider-switched", "new-session", "handoff"]);

/** A turn the thread can go back to, and the provider that ran it. */
export type RollbackPoint = ForkPoint & { provider: ProviderId };

/**
 * The turns a thread can go back to, oldest first: any that finished with a reply (see finishedTurns),
 * whichever provider ran it, and undone ones too. Not the one the conversation is at the end of.
 */
export function rollbackPoints(events: readonly StoredEvent[], provider: ProviderId): RollbackPoint[] {
  const live = liveEvents(events);
  const last = live.findLast(({ event }) => PROGRESS.has(event.kind));
  return finishedTurns(events, provider).filter((p) => p.resultSeq !== last?.seq);
}

/** The thread's last rollback, if it can still be undone: nothing has happened in the conversation since. */
export function undoableRollback(events: readonly StoredEvent[]): { seq: number; event: RolledBack } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const { seq, event } = events[i]!;
    if (event.kind === "rolled-back") return event.undo ? null : { seq, event };
    if (PROGRESS.has(event.kind)) return null;
  }
  return null;
}
