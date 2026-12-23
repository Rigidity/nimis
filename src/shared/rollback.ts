// What rolling a thread back leaves of its conversation. The timeline keeps every event: a
// "rolled-back" event says where the conversation carries on from, and what came between is undone.

import { type FinishedTurn, finishedTurns } from "./forks";
import type { ProviderId } from "./providers";
import type { StoredEvent, ThreadEvent } from "./types";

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

/** undoneRanges for a thread's events. */
export const undoneIn = (events: readonly StoredEvent[]) => undoneRanges(events.flatMap(({ seq, event }) => (event.kind === "rolled-back" ? [{ seq, to: event.to }] : [])));

/** The events that are still part of the thread's conversation. */
export function liveEvents<T extends StoredEvent>(events: readonly T[]): readonly T[] {
  const ranges = undoneIn(events);
  return ranges.length ? events.filter((e) => !isUndone(ranges, e.seq)) : events;
}

/**
 * Events that mean the conversation went on: a message, or a turn that ran or was cut off. Not an error,
 * which can be Nimis's own notice between turns: one that ended a turn follows what started it.
 */
const PROGRESS = new Set<ThreadEvent["kind"]>(["user", "user-answer", "reply", "tool-results", "turn-end", "interrupted", "resumed", "new-session", "handoff"]);

/**
 * The turns a thread can go back to, oldest first: any that finished with a reply (see finishedTurns),
 * whichever provider ran it, and undone ones too. Not the one the conversation is at the end of.
 */
export function rollbackPoints(events: readonly StoredEvent[], provider: ProviderId): FinishedTurn[] {
  const live = liveEvents(events);
  // After a provider switch the conversation is at the start of a new session.
  const last = live.findLast(({ event }) => PROGRESS.has(event.kind) || event.kind === "provider-switched");
  return finishedTurns(events, provider).filter((p) => p.resultSeq !== last?.seq);
}

/**
 * The seq of the thread's last rollback, if it can still be undone: nothing has happened in the
 * conversation since, though the thread may have switched provider, which undoing it undoes too. One that stopped partway and was undone doesn't count, so if it was the Undo of
 * another that stopped, that one can be undone after all.
 */
export function undoableRollback(events: readonly StoredEvent[]): number | null {
  for (let before = Infinity; ; ) {
    const last = events.findLast(({ seq, event }) => seq < before && (event.kind === "rolled-back" || PROGRESS.has(event.kind)));
    if (last?.event.kind !== "rolled-back") return null;
    if (!last.event.undo) return last.seq;
    const { to } = last.event;
    const undid = events.find(({ seq }) => seq === to + 1)?.event;
    if (undid?.kind !== "rolled-back" || !undid.cutShort) return null;
    before = to + 1;
  }
}

/** The seq of the thread's last rollback, if that stopped partway and wasn't undone: its files may be from two turns. */
export function stuckRollback(events: readonly StoredEvent[]): number | null {
  const last = undoableRollback(events);
  const event = last !== null && events.find(({ seq }) => seq === last)?.event;
  return event && event.kind === "rolled-back" && event.cutShort ? last : null;
}
