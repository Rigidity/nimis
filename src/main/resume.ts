// Works out how to pick up a turn that was cut off when nimis quit, from the thread's stored events
// and the session's transcript. Kept free of the backend's state so it can be unit tested.

import type { LostTask, MessageAttachment, StoredEvent } from "@shared/types";
import { withAttachments } from "./attachments";

/**
 * Sent, hidden from the timeline, when nimis resumes a turn the session had already started on. The
 * session's last step may have been cut off partway, so Claude is told to check before redoing it.
 */
export const RESUME_NUDGE =
  "nimis, the app running this session, was restarted while you were working, so your last step may have been cut off: " +
  "a tool call may not have finished, or may have finished without you seeing its result. " +
  "Check the current state before repeating anything, then carry on where you left off.";

/** What kind of background task a Claude Code task type is, as the resume note names it. */
function taskKind(type: string | undefined): string {
  if (type === "local_bash") return "background command";
  if (type === "local_agent") return "background sub-agent";
  if (type === "local_workflow") return "workflow";
  return "background task";
}

/**
 * Sent, hidden from the timeline, when nimis resumes a session whose background tasks a restart ended,
 * naming them so Claude can start again the ones still needed. `turnEnded`: no turn was cut off, so
 * this is all the session is told; otherwise it follows RESUME_NUDGE.
 */
export function lostTasksNote(tasks: LostTask[], turnEnded: boolean): string {
  const list = tasks.map((t) => `- ${t.description} (${taskKind(t.type)}, task ${t.id})${t.command ? `: \`${t.command}\`` : ""}`).join("\n");
  return turnEnded
    ? "nimis, the app running this session, was restarted after your last turn ended. That ended the background work this session was running, " +
        `so it won't finish or report back:\n${list}\n` +
        "Check what each was doing or waiting on, and start again any that are still needed. If none are, say so briefly."
    : `${RESUME_NUDGE}\n\nThe restart also ended the background work this session was running, so it won't finish or report back:\n${list}\n` +
        "Check what each was doing or waiting on, and start again any that are still needed.";
}

/**
 * How many times in a row nimis has resumed the thread after a restart only for background tasks the
 * restart ended, with nothing else happening since each: no message of the user's, and no turn but the
 * resumed one (such as one reporting a task it started again). A thread waiting on a watcher it starts
 * again each time is resumed again; one running a dev server nobody waits on would be, every restart.
 */
export function lostTaskResumesInARow(events: StoredEvent[]): number {
  let count = 0;
  let results = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const { event } = events[i];
    if (event.kind === "user") break;
    if (event.kind === "sdk" && (event.message as ResultMessage).type === "result") results++;
    if (event.kind !== "resumed") continue;
    if (!event.turnEnded || results > 1) break;
    count++;
    results = 0;
  }
  return count;
}

/** The command of the Bash call `toolUseId` among the thread's stored events, if it's there. */
export function commandOf(events: StoredEvent[], toolUseId: string): string | undefined {
  for (const { event } of events) {
    if (event.kind !== "sdk") continue;
    const m = event.message as { type?: string; message?: { content?: unknown } };
    if (m.type !== "assistant" || !Array.isArray(m.message?.content)) continue;
    for (const block of m.message.content as { type?: string; id?: string; input?: { command?: unknown } }[]) {
      if (block.type === "tool_use" && block.id === toolUseId && typeof block.input?.command === "string") return block.input.command;
    }
  }
  return undefined;
}

/** A message sent to a session that no result has answered. */
export interface Unanswered {
  uuid: string;
  /** The user's text, or null for a resume nudge. */
  text: string | null;
  /** What the user attached to it, if anything. */
  attachments?: MessageAttachment[];
  /** How many of the user's messages this stands for: 1 for a user message, more for a nudge. */
  userMessages: number;
  /** When nimis last sent it, in milliseconds since the epoch. */
  sentAt: number;
}

export interface ResumePlan {
  /**
   * Messages the session had received but not answered, which a new nudge stands in for. Empty when
   * the session had received none, and then no nudge is needed.
   */
  covers: string[];
  /** How many of the user's messages the nudge stands for. */
  coveredUserMessages: number;
  /** Messages the session never received, to send again as they were. */
  resend: { uuid: string; text: string; attachments?: MessageAttachment[] }[];
}

/** How many of the user's messages these stand for. */
export function userMessageCount(messages: Pick<Unanswered, "userMessages">[]): number {
  return messages.reduce((n, m) => n + m.userMessages, 0);
}

/** When the thread's last result was stored, or 0 if it has none. */
export function lastResultAt(events: StoredEvent[]): number {
  const last = events.findLast(({ event }) => event.kind === "sdk" && (event.message as ResultMessage).type === "result");
  return last?.at ?? 0;
}

type ResultMessage = { type?: string; user_message_uuids?: string[]; user_message_uuid?: string };

/** The messages a result answered, or undefined for an older CLI's result that doesn't say. */
export function answeredUuids(result: ResultMessage): string[] | undefined {
  return result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : undefined);
}

/**
 * Whether the session was partway through a turn it started by itself (to report a background
 * sub-agent or command that finished, say), which answers none of the user's messages: its own
 * output comes after the last turn ended, with a result or an error.
 */
export function inOwnTurn(events: StoredEvent[]): boolean {
  const ended = events.findLastIndex(({ event }) => event.kind === "error" || (event.kind === "sdk" && (event.message as ResultMessage).type === "result"));
  const output = events.findLastIndex(({ event }) => {
    if (event.kind !== "sdk") return false;
    const m = event.message as { type?: string; parent_tool_use_id?: string | null };
    return m.type === "assistant" && !m.parent_tool_use_id;
  });
  return output > ended;
}

/**
 * The messages sent to the thread's session that no result answered, in the order they were last
 * sent, or null when that can't be told (a message stored before nimis recorded uuids, with no
 * result after it).
 *
 * A message counts as answered when a result lists it, or when a turn that ended without a result
 * gave it up. A nudge stands for the messages it covers: they aren't listed on their own, and they're
 * answered when the nudge is. A message sent again by a resume was last sent there, after its nudge.
 */
export function unansweredMessages(events: StoredEvent[]): Unanswered[] | null {
  const answered = new Set<string>();
  const covered = new Set<string>();
  const nudges = new Map<string, string[]>();
  const texts = new Map<string, { text: string; attachments?: MessageAttachment[] }>();
  /** Where each re-sent message was last sent: the index of the resume that sent it. */
  const resentAt = new Map<string, number>();
  let lastResult = -1;
  events.forEach(({ event }, i) => {
    if (event.kind === "sdk") {
      const m = event.message as ResultMessage;
      if (m.type !== "result") return;
      lastResult = i;
      for (const uuid of answeredUuids(m) ?? []) answered.add(uuid);
    } else if (event.kind === "error") {
      for (const uuid of event.closes ?? []) answered.add(uuid);
      // A failed setup never sent the first message; a later turn starts from the user's next one.
      if (event.during === "setup") for (const uuid of texts.keys()) answered.add(uuid);
    } else if (event.kind === "resumed") {
      for (const uuid of event.covers) covered.add(uuid);
      if (event.uuid) nudges.set(event.uuid, event.covers);
      for (const uuid of event.resends ?? []) resentAt.set(uuid, i);
    } else if (event.kind === "user" && event.uuid) {
      texts.set(event.uuid, { text: event.text, attachments: event.attachments });
    }
  });
  const userMessages = (uuid: string): number => {
    const covers = nudges.get(uuid);
    return covers ? covers.reduce((n, c) => n + userMessages(c), 0) : 1;
  };
  const open = (uuid: string) => !answered.has(uuid) && !covered.has(uuid);

  const out: Unanswered[] = [];
  for (let i = 0; i < events.length; i++) {
    const { event, at } = events[i];
    if (event.kind === "user") {
      if (!event.uuid) {
        // Older than uuids: answered if any result follows it, otherwise there's no telling.
        if (i > lastResult) return null;
        continue;
      }
      if (open(event.uuid) && !resentAt.has(event.uuid)) out.push({ uuid: event.uuid, text: event.text, ...withAttachments(event.attachments), userMessages: 1, sentAt: at });
    } else if (event.kind === "resumed") {
      if (event.uuid && open(event.uuid)) out.push({ uuid: event.uuid, text: null, userMessages: userMessages(event.uuid), sentAt: at });
      for (const uuid of event.resends ?? []) {
        if (resentAt.get(uuid) === i && open(uuid)) out.push({ uuid, text: texts.get(uuid)?.text ?? "", ...withAttachments(texts.get(uuid)?.attachments), userMessages: 1, sentAt: at });
      }
    }
  }
  return out;
}

/** What a session's transcript shows about the messages it received. */
export interface Transcript {
  /** The uuids of the user messages in it (nimis's own uuids, as sent). */
  received: ReadonlySet<string>;
  /**
   * When the conversation was last compacted, or null if it never was. The transcript then starts
   * at that compaction's summary, so messages received before it aren't in it.
   */
  compactedAt: number | null;
}

/**
 * Splits the unanswered messages into those the session had received, which a nudge will stand for,
 * and those it never saw, which are sent again. The session takes messages in order, so everything up
 * to the newest one in its transcript was received. A compaction after the oldest unanswered message
 * was sent, and after the last turn ended (`lastResultAt`, when its result was stored), means the turn
 * answering that message was under way, so it was received even though it isn't in the transcript. A
 * nudge the session never received still stands for what it covered.
 */
export function planResume(unanswered: Unanswered[], transcript: Transcript, lastResultAt = 0): ResumePlan {
  const plan: ResumePlan = { covers: [], coveredUserMessages: 0, resend: [] };
  let newestReceived = unanswered.findLastIndex((m) => transcript.received.has(m.uuid));
  // A compaction before the last result belongs to an earlier turn, which says nothing about this one.
  const compactedAt = transcript.compactedAt;
  if (compactedAt !== null && unanswered.length && compactedAt >= unanswered[0].sentAt && compactedAt > lastResultAt) {
    newestReceived = Math.max(newestReceived, 0);
  }
  for (const [i, m] of unanswered.entries()) {
    if (m.text === null || i <= newestReceived) {
      plan.covers.push(m.uuid);
      plan.coveredUserMessages += m.userMessages;
    } else {
      plan.resend.push({ uuid: m.uuid, text: m.text, ...withAttachments(m.attachments) });
    }
  }
  return plan;
}
