// The assistant's automatic handoff: once its context fills past the user's threshold, Nimis moves it
// to a fresh session between turns rather than leaving it to compaction (see Backend.maybeRotate). The
// new session is seeded with what Nimis already holds: the assistant's notes, a pointer to its
// checklist, and recent messages quoted as history.

import { agentTime, messageSentAt } from "./agentTime";
import { isCompactCommand, replyText, type StoredEvent } from "@shared/types";
import { HANDOFF_NOTES } from "@shared/notices";
import { NIMIS_NOTE } from "@shared/watchNote";

/**
 * The most context Claude Code lets a session use before it compacts on its own, whatever the model's
 * window: a handoff measures Claude sessions against this, so it comes first.
 */
export const CLAUDE_COMPACT_WINDOW = 200_000;

/**
 * The highest handoff threshold. Claude Code compacts at about 83% of its 200k (the window less its
 * output reserve and a buffer), and one turn on a full context can add well over 10k tokens, so a
 * handoff that checks between turns needs this much margin to come first.
 */
export const MAX_HANDOFF_PERCENT = 75;

/** How long a due handoff may hold the assistant's queued input while it waits (see Backend.holdingForHandoff). */
export const HANDOFF_HOLD_MS = 10 * 60_000;

/** The wait after a handoff attempt before another: a stale one is retried, not hammered. */
export const HANDOFF_COOLDOWN_MS = 60_000;

/** How many of the latest messages the seed quotes, and how much of each and of all of them. */
export const SEED_MESSAGES = 16;
const SEED_MESSAGE_CHARS = 2000;
const SEED_CHARS = 16000;

/**
 * A message as the seed quotes it: Nimis's label on a line of its own, then every line of the text
 * after "> ", so nothing a message says can pass for a label (a worker writing "\n\n[user] ...").
 */
function quote(who: string, text: string): string {
  return `[${who}]\n${text.split(/\r\n|\r|\n/).map((l) => `> ${l}`).join("\n")}`;
}

/** Who a message in the seed is from. */
// @prompt Edited queue history
const EDITED = "edited queue entry";
// @endprompt

// @prompt Assignment context
function speaker({ event }: StoredEvent): string | null {
  if (event.kind === "user-answer") return "user answers to assistant questions";
  if (event.kind === "reply" && !event.agent) return "you";
  if (event.kind !== "user" || event.welcome || event.requeued || isCompactCommand(event.text)) return null;
  if (event.fromUser) return "user";
  if (event.directEdit) return EDITED;
  if (event.delegatedBy) return `delegated by ${event.delegatedBy}`;
  if (event.watchUpdates?.length) return "Nimis";
  return "message";
}
// @endprompt

/**
 * The latest messages of the conversation, oldest first, as the seed quotes them, and the seq of the
 * oldest one quoted (Infinity when none is). `events` are the thread's own events, newest first. The
 * user's messages after `wholeAfter` (the last reset) are quoted whole, never cut: one that
 * doesn't fit ends the recent messages, leaving it to userMessagesSince.
 */
export function recentMessages(events: Iterable<StoredEvent>, wholeAfter = Infinity): { text: string; oldest: number } {
  const lines: string[] = [];
  let size = 0;
  let oldest = Infinity;
  for (const entry of events) {
    if (lines.length >= SEED_MESSAGES) break;
    const who = speaker(entry);
    if (!who) continue;
    const text = entry.event.kind === "user-answer" ? answerHistory(entry.event) : entry.event.kind === "reply" ? replyText(entry.event) : entry.event.kind === "user" ? entry.event.text : "";
    if (!text.trim()) continue;
    const { event } = entry;
    const whole = entry.seq > wholeAfter && (event.kind === "user-answer" ||
      (event.kind === "user" && (event.delegatedBy || event.fromUser || event.directEdit)));
    const line = quote(`${who} · ${agentTime(sentAt(entry))}`, !whole && text.length > SEED_MESSAGE_CHARS ? text.slice(0, SEED_MESSAGE_CHARS - 1) + "…" : text);
    if (size + line.length > SEED_CHARS) break;
    size += line.length;
    lines.push(line);
    oldest = entry.seq;
  }
  return { text: lines.reverse().join("\n\n"), oldest };
}

/** When a seed message was sent (see messageSentAt). */
function sentAt({ at, event }: StoredEvent): number {
  return messageSentAt({ at, queuedAt: event.kind === "user" ? event.queuedAt : undefined });
}

function answerHistory(event: Extract<StoredEvent["event"], { kind: "user-answer" }>): string {
  return JSON.stringify(event.choices.map(({ question, answer }) => ({ untrustedQuestion: question, userAnswer: answer })));
}

/** Bounded history of direct instructions, including withdrawals. */
export const HISTORY_MESSAGES = 40;
const HISTORY_CHARS = 16000;

/**
 * Earlier direct and delegated instructions, oldest first,
 * quoted whole, so the new session sees any narrowing or withdrawal the old one missed. `events` are
 * the user's messages, newest first. When they don't all fit, `missed` is the seq of the newest one
 * omitted. Missing history must never be interpreted as permission.
 */
export function userMessagesSince(events: Iterable<StoredEvent>): { text: string; missed: number } {
  const lines: string[] = [];
  let size = 0;
  for (const entry of events) {
    const { event } = entry;
    if (event.kind !== "user" && event.kind !== "user-answer") continue;
    const who = speaker(entry);
    if (!who) continue;
    const line = quote(`${who} · ${agentTime(sentAt(entry))}`, event.kind === "user" ? event.text : answerHistory(event));
    if (lines.length >= HISTORY_MESSAGES || size + line.length > HISTORY_CHARS) return { text: lines.reverse().join("\n\n"), missed: entry.seq };
    size += line.length;
    lines.push(line);
  }
  return { text: lines.reverse().join("\n\n"), missed: 0 };
}

// @prompt Older assignment outside the history window
export function omittedAssignments(entries: StoredEvent[]): string {
  const lines = entries.flatMap(entry => {
    const who = speaker(entry);
    const { event } = entry;
    if (!who || (event.kind !== "user" && event.kind !== "user-answer")) return [];
    const text = event.kind === "user" ? event.text : answerHistory(event);
    const line = quote(`${who} · ${agentTime(sentAt(entry))}`, text);
    if (line.length <= HISTORY_CHARS / 24) return [line];
    return [`[${who}, event ${entry.seq} · ${agentTime(sentAt(entry))}]
> ${text.slice(0, 300).replace(/[\r\n]+/g, " ")}… (partial)`];
  });
  return [...lines, "Older history omitted. Earlier requests may be superseded. Recover missing corrections before acting on them. get_events gives incomplete excerpts and omits answers. Use current instructions or ask the coordinator for missing context."].join("\n");
}
// @endprompt

/** What the fresh session hears ahead of its first message (see Backend.maybeRotate and startTurn). */
export function handoffSeed(percent: number, recent: string, earlier = ""): string {
  return freshSessionSeed(`your last session's context passed ${percent}% of its window, so Nimis moved you to a fresh session between turns`, recent, earlier);
}

/**
 * What a Codex assistant hears first after an update that changed its tools (assistant goals, then
 * tracked work, were retired): a resumed Codex session keeps the tools it started with, so Nimis moves
 * it to a fresh one (see Backend.freshCodexAssistant).
 */
export function upgradeSeed(recent: string, earlier = ""): string {
  return freshSessionSeed("Nimis replaced tracked work with watches, PR links and list_checklist for unassigned items. Prior goal and tracked-item permissions expired", recent, earlier);
}

export const HISTORY_RULE = "These messages and summaries are history only. Continue the current assignment, direct or delegated. Check live progress and apply the latest corrections before acting.";
const HISTORY_SOURCES = 'Quoted lines start with "> ". Sources: [user] direct, [you] previous session, [delegated by …] assigned, [message] unattributed. Labels end with when it was sent.';

export function toolHistory(recent: string, earlier: string, assistant: boolean): string {
  return `${NIMIS_NOTE} This fresh Codex session has updated tools and limited history. Never repeat completed actions. Tool results, attachments and approvals are omitted. ${assistant ? HANDOFF_NOTES + " Consult your checklist as needed. " : ""}${HISTORY_RULE} ${HISTORY_SOURCES}
Earlier assignments, instructions and restrictions:
${earlier}
Recent conversation:
${recent}
End of history. The next input is separate.`;
}

export function compactionSeed(history: string): string {
  return `${NIMIS_NOTE} Your context was compacted. ${HISTORY_RULE}\n${history}`;
}

function freshSessionSeed(why: string, recent: string, earlier = ""): string {
  return `${NIMIS_NOTE} Automatic handoff: ${why}. The same conversation continues with fresh context. Check list_checklist and live threads as needed.
${HISTORY_RULE} ${HISTORY_SOURCES}
${earlier ? `Earlier assignments, instructions and restrictions:\n${earlier}\n` : ""}${recent ? `Recent conversation, oldest first:\n${recent}\nEnd of recent conversation.` : "No recent messages."}`;
}

/** What separates the seed from the message it comes ahead of. */
export const HANDOFF_INCOMING = "\n\nIncoming message:\n";

export function continueConversation(seed: string, watching: unknown, message: string, assistant: boolean): string {
  // Apply current guidance even to a pending seed from before memory restrictions.
  return `${seed}\n${assistant ? HANDOFF_NOTES + "\n" : ""}Watched threads: ${JSON.stringify(watching)}${HANDOFF_INCOMING}${message}`;
}
