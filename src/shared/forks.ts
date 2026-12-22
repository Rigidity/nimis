// Where a thread can be forked from. Shared by the backend, which checks a fork's point and finds
// the session message to cut it at, and the timeline, which offers Fork on those replies.

import type { ProviderId } from "./providers";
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

/**
 * The turns a thread can be forked from, oldest first: each that finished successfully with a reply
 * of the agent's own (text, and no tool call) as its last message. A fork's session is cut off just after
 * that reply, so it has the whole turn and nothing after. A turn that failed, was stopped or was cut
 * off by a restart isn't one, nor one whose last message is a tool call, since cutting there would
 * leave the call without its result.
 */
export function forkPoints(events: readonly StoredEvent[], provider: ProviderId = "claude"): ForkPoint[] {
  let points: ForkPoint[] = [];
  /** The points before the last provider switch: its session's again if the thread goes back to it. */
  let before: ForkPoint[] = [];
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
        // The earlier replies are in the other provider's sessions, which this one can't fork.
        [points, before] = event.resumed ? [before, []] : [[], points];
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
        if (reply && event.ok && (provider !== "codex" || reply.codexTurnId === event.codexTurnId)) points.push({ ...reply, resultSeq: seq });
        reply = null;
        break;
      case "user-answer":
        break;
      default: {
        const unhandled: never = event;
        void unhandled;
      }
    }
  }
  return points;
}
