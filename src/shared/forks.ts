// Where a thread can be forked from. Shared by the backend, which checks a fork's point and finds
// the session message to cut it at, and the timeline, which offers Fork on those replies.

import { resultFailed, type StoredEvent } from "./types";

/** The end of a turn a thread can be forked from. */
export interface ForkPoint {
  /** The seq of the turn's last reply, which the fork continues after. */
  seq: number;
  /** That reply's uuid in its session, where the fork's session is cut off. */
  uuid: string;
  /** The session the reply is in. */
  sessionId: string;
  /** The seq of the turn's result. */
  resultSeq: number;
}

type Block = { type?: unknown; text?: unknown };
type Message = { type?: unknown; uuid?: unknown; session_id?: unknown; parent_tool_use_id?: unknown; message?: { content?: unknown } };

/**
 * The turns a thread can be forked from, oldest first: each that finished successfully with a reply
 * of Claude's own (text, and no tool call) as its last message. A fork's session is cut off just after
 * that reply, so it has the whole turn and nothing after. A turn that failed, was stopped or was cut
 * off by a restart isn't one, nor one whose last message is a tool call, since cutting there would
 * leave the call without its result.
 */
export function forkPoints(events: readonly StoredEvent[]): ForkPoint[] {
  const points: ForkPoint[] = [];
  let reply: Omit<ForkPoint, "resultSeq"> | null = null;
  for (const { seq, event } of events) {
    if (event.kind === "user" || event.kind === "error" || event.kind === "interrupted" || event.kind === "resumed") {
      reply = null;
      continue;
    }
    if (event.kind !== "sdk") continue;
    const m = event.message as Message;
    // A sub-agent's traffic isn't the thread's conversation.
    if (typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id) continue;
    if (m.type === "assistant") {
      const content = Array.isArray(m.message?.content) ? (m.message.content as Block[]) : [];
      if (content.some((b) => b?.type === "tool_use")) reply = null;
      else if (content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim()) && typeof m.uuid === "string" && typeof m.session_id === "string") {
        reply = { seq, uuid: m.uuid, sessionId: m.session_id };
      }
      // Thinking alone leaves the reply before it standing.
    } else if (m.type === "result") {
      if (reply && !resultFailed(m as { subtype?: unknown; is_error?: unknown })) points.push({ ...reply, resultSeq: seq });
      reply = null;
    }
  }
  return points;
}
