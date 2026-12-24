// Where a thread can be forked from. Shared by the backend, which checks a fork's point and finds
// the session message to cut it at, and the timeline, which offers Fork on those replies.

import type { ProviderId } from "./providers";
import { isUndone, undoneIn } from "./rollback";
import { replyText, type StoredEvent } from "./types";

/** The end of a turn a thread can be forked from. */
export interface ForkPoint {
  /** The seq of the turn's last reply, which the fork continues after. */
  seq: number;
  /** That reply's uuid in its session, where the fork's session is cut off. */
  uuid: string;
  codexTurnId?: string;
  /** The session the reply is in. */
  sessionId: string;
  /** The seq of the turn's result. */
  resultSeq: number;
}

/** The end of a turn, and the provider that ran it. */
export type FinishedTurn = ForkPoint & { provider: ProviderId };

/**
 * The turns a thread can be forked from, oldest first (see finishedTurns). Not one before the last
 * provider switch, unless the thread went back, nor one that was rolled back.
 */
export function forkPoints(events: readonly StoredEvent[], provider: ProviderId = "claude"): ForkPoint[] {
  const undone = undoneIn(events);
  /** Where each provider switch that still stands was. */
  const switches: number[] = [];
  for (const { seq, event } of events) {
    if (event.kind !== "provider-switched" || isUndone(undone, seq)) continue;
    // Back on the session it had, whose replies can be forked again.
    if (event.resumed) switches.pop();
    else switches.push(seq);
  }
  // The earlier replies are in the other provider's sessions, which this one can't fork.
  const since = switches.at(-1) ?? 0;
  // From all the events: an undone switch still tells which provider ran what.
  return finishedTurns(events, provider).flatMap(({ provider: _, ...point }) => (point.seq > since && !isUndone(undone, point.seq) ? [point] : []));
}

/**
 * Every turn whose end a session can be cut off at, oldest first: each that finished successfully with a reply
 * of the agent's own (text, and no tool call) as its last message. A fork's session is cut off just after
 * that reply, so it has the whole turn and nothing after. A turn that failed, was stopped or was cut
 * off by a restart isn't one, nor one whose last message is a tool call, since cutting there would
 * leave the call without its result. `current` is the provider the thread runs on now.
 */
export function finishedTurns(events: readonly StoredEvent[], current: ProviderId): FinishedTurn[] {
  const points: FinishedTurn[] = [];
  let provider = current;
  for (const { event } of events) {
    if ((event.kind !== "provider-switched" && event.kind !== "rolled-back") || !event.from) continue;
    provider = event.from.provider;
    break;
  }
  let reply: Omit<ForkPoint, "resultSeq"> | null = null;
  for (const { seq, event } of events) {
    switch (event.kind) {
      // Each of these starts a turn or cuts one off, so a reply before it doesn't end a fork point.
      case "user":
      case "error":
      case "interrupted":
      case "resumed":
        reply = null;
        break;
      case "setup":
      case "denied":
      case "auto-answered":
      case "usage":
      case "linked":
      case "auto-settled":
      case "worktree-removed":
        break;
      case "provider-switched":
      case "rolled-back":
        provider = event.provider ?? provider;
        reply = null;
        break;
      case "new-session":
      case "handoff":
      case "session":
      case "compacted":
      case "task":
      case "tool-results":
        break;
      case "reply":
        // A sub-agent's traffic isn't the thread's conversation.
        if (event.agent) break;
        if (event.blocks.some((b) => b.type === "tool")) reply = null;
        else if (provider === "codex") {
          if (event.blocks.some((b) => b.type === "text")) {
            reply = event.phase === "final_answer" && replyText(event).trim() && event.id && event.sessionId && event.codexTurnId
              ? { seq, uuid: event.id, sessionId: event.sessionId, codexTurnId: event.codexTurnId }
              : null;
          }
        } else if (replyText(event).trim() && event.id && event.sessionId) reply = { seq, uuid: event.id, sessionId: event.sessionId };
        // Thinking alone leaves the reply before it standing.
        break;
      case "turn-end":
        if (event.agent) break;
        if (reply && event.ok && (provider !== "codex" || reply.codexTurnId === event.codexTurnId)) points.push({ ...reply, resultSeq: seq, provider });
        reply = null;
        break;
      case "user-answer":
      case "imported":
      case "import-end":
        break;
      default: {
        const unhandled: never = event;
        void unhandled;
      }
    }
  }
  return points;
}
