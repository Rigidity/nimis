// The assistant's automatic handoff: once its context fills past HANDOFF_PERCENT, Nimis moves it
// to a fresh session between turns rather than leaving it to compaction (see Backend.maybeRotate). The
// new session is seeded with what Nimis already holds: the assistant's notes, a pointer to its
// checklist, and recent messages quoted as history.

import { agentTime, eventSentAt } from "./agentTime";
import { importedMessage, isCompactCommand, replyText, shortCommit, type StoredEvent, type Thread, type ThreadChanges } from "@shared/types";
import { providerLabel, type ProviderId } from "@shared/providers";
import { HANDOFF_NOTES } from "@shared/notices";
import { NIMIS_NOTE } from "@shared/watchNote";
import { ownWords, shortQuotes } from "@shared/messageRefs";
import { truncate } from "./titler";

/**
 * The most context Claude Code lets a session use before it compacts on its own, whatever the model's
 * window: a handoff measures Claude sessions against this, so it comes first.
 */
export const CLAUDE_COMPACT_WINDOW = 200_000;

/**
 * How full the assistant's context gets before it hands off. Claude Code compacts at about 83% of its 200k (the window less its
 * output reserve and a buffer), and one turn on a full context can add well over 10k tokens, so a
 * handoff that checks between turns needs this much margin to come first.
 */
export const HANDOFF_PERCENT = 75;

/** How long a due handoff may hold the assistant's queued input while it waits (see Backend.holdingForHandoff). queueHint names it. */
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
  if (event.kind === "imported") {
    // From a transcript on disk, so it never counts as an instruction or as the user's own words here.
    if (event.message.kind === "user") return isCompactCommand(event.message.text) ? null : "imported session history, its user (unverified)";
    return event.message.kind === "reply" ? "imported session history, its agent" : null;
  }
  if (event.kind === "reply" && !event.agent) return "you";
  if (event.kind !== "user" || event.welcome || event.requeued || isCompactCommand(event.text)) return null;
  if (event.fromUser) return "user";
  if (event.dashboardAnswers) return "user answers on the dashboard to your questions";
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
    const { event } = entry;
    const said = importedMessage(event);
    const text = said.kind === "reply" ? replyText(said) : said.kind === "user" || said.kind === "user-answer" ? userText(said) : "";
    if (!text.trim()) continue;
    const whole = entry.seq > wholeAfter && (event.kind === "user-answer" ||
      (event.kind === "user" && (event.delegatedBy || event.fromUser || event.directEdit || event.dashboardAnswers)));
    const line = quote(label(entry, who), !whole && text.length > SEED_MESSAGE_CHARS ? truncate(shortQuotes(text), SEED_MESSAGE_CHARS) : text);
    if (size + line.length > SEED_CHARS) break;
    size += line.length;
    lines.push(line);
    oldest = entry.seq;
  }
  return { text: lines.reverse().join("\n\n"), oldest };
}

/** A quoted message's label: who sent it and when. */
function label(entry: StoredEvent, who: string): string {
  return `${who} · ${agentTime(eventSentAt(entry))}`;
}

/** A message, or the user's answers: only those are their words, not the questions or what Nimis put around them. */
function userText(event: Extract<StoredEvent["event"], { kind: "user" | "user-answer" }>): string {
  const quoted = ({ question, answer }: { question: string; answer: string }) => ({ untrustedQuestion: question, userAnswer: answer });
  if (event.kind === "user-answer") return JSON.stringify(event.choices.map(quoted));
  if (!event.dashboardAnswers) return event.text;
  const answers = JSON.stringify(event.dashboardAnswers.map((a) => ({ itemId: a.itemId, said: a.kind, ...quoted(a) })));
  // One the user edited in the queue says more than the answers it carried.
  return event.directEdit ? `${answers}\n${event.text}` : answers;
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
    const line = quote(label(entry, who), userText(event));
    if (lines.length >= HISTORY_MESSAGES || size + line.length > HISTORY_CHARS) return { text: lines.reverse().join("\n\n"), missed: entry.seq };
    size += line.length;
    lines.push(line);
  }
  return { text: lines.reverse().join("\n\n"), missed: 0 };
}

// @prompt Messages a stop discarded, left out of history
/** What stands in for them. One can have narrowed an earlier request that is quoted. */
export function discardedNote(messages: Pick<StoredEvent, "at" | "event">[]): string {
  const last = agentTime(Math.max(...messages.map(eventSentAt)));
  return `${messages.length === 1 ? `A message sent ${last} isn't quoted, as a stop discarded it before you read it. It` : `${messages.length} messages, the last sent ${last}, aren't quoted, as a stop discarded them before you read them. They`} may have narrowed or withdrawn an earlier request. Unless a message sent after that settles it, ask before doing anything hard to undo.`;
}
// @endprompt

// @prompt Older assignment outside the history window
export function omittedAssignments(entries: StoredEvent[]): string {
  const lines = entries.flatMap(entry => {
    const who = speaker(entry);
    const { event } = entry;
    if (!who || (event.kind !== "user" && event.kind !== "user-answer")) return [];
    const text = userText(event);
    // What it quotes mustn't crowd out the instruction itself.
    const line = quote(label(entry, who), shortQuotes(text));
    if (line.length <= HISTORY_CHARS / 24) return [line];
    return [`[${label(entry, `${who}, event ${entry.seq}`)}]
> ${(ownWords(text) || text).slice(0, 300).replace(/[\r\n]+/g, " ")}… (partial)`];
  });
  return [...lines, "Older history omitted. Earlier requests may be superseded. Recover missing corrections before acting on them. get_events gives incomplete excerpts and omits answers. Use current instructions or ask the coordinator for missing context."].join("\n");
}
// @endprompt

/** What the fresh session hears ahead of its first message (see Backend.maybeRotate and startTurn). */
export function handoffSeed(recent: string, earlier = ""): string {
  return freshSessionSeed(`Automatic handoff: your last session's context passed ${HANDOFF_PERCENT}% of its window, so Nimis moved you to a fresh session between turns.`, recent, earlier);
}

/**
 * What a Codex assistant hears first after an update that changed its tools (assistant goals, then
 * tracked work, were retired): a resumed Codex session keeps the tools it started with, so Nimis moves
 * it to a fresh one (see Backend.freshCodexAssistant).
 */
export function upgradeSeed(recent: string, earlier = ""): string {
  return freshSessionSeed("Automatic handoff: Nimis replaced tracked work with watches, PR links and list_checklist for unassigned items. Prior goal and tracked-item permissions expired.", recent, earlier);
}

/**
 * What a thread's first session on another provider hears ahead of the next message (see
 * Backend.switchProvider): the conversation as a handoff quotes it, and where the work stands. It's
 * built without a model, so it works while the provider it leaves is out of usage.
 */
export function providerSeed(from: ProviderId, to: ProviderId, state: string, recent: string, earlier = ""): string {
  return freshSessionSeed(`Provider switch: this thread moved from ${providerLabel(from)} to ${providerLabel(to)}, in the same folder and branch. ` +
    "Tool results, attachments and approvals are omitted. Its last turn may have been cut off, so check for half-done work.", recent, earlier) + "\n" + state;
}

/** What a thread's new Claude session hears ahead of the next message once Claude Code has deleted the one it had (see Backend.withSession). */
export function lostSessionSeed(state: string, recent: string, earlier = ""): string {
  return freshSessionSeed("New session: Claude Code no longer has this thread's previous one. The folder and branch are the same. " +
    "Tool results, attachments and approvals are omitted. Files may have changed since, and its last turn may have been cut off, so check for half-done work.", recent, earlier) + "\n" + state;
}

const STATE_ITEMS = 20;

function some(items: string[]): string {
  return items.slice(0, STATE_ITEMS).map((item) => `\n> ${truncate(item.replace(/\s+/g, " "), 200)}`).join("") + (items.length > STATE_ITEMS ? `\n(${items.length - STATE_ITEMS} more)` : "");
}

/** Where a thread's work stands, for providerSeed. `changes` is null outside a repository, or when git couldn't be read. */
export function workState(thread: Pick<Thread, "cwd" | "branch">, changes: ThreadChanges | null, commits: string[]): string {
  const lines = [`Folder: ${thread.cwd}`];
  if (thread.branch) lines.push(`Branch: ${thread.branch}${changes?.head ? ` at ${shortCommit(changes.head)}` : ""}`);
  if (commits.length) lines.push(`Commits since ${changes?.base?.ref ?? "the base"}, newest first:${some(commits)}`);
  if (changes) lines.push(changes.uncommitted.length ? `Uncommitted files:${some(changes.uncommitted.map((f) => `${f.status} ${f.path}`))}` : "No uncommitted files.");
  return `State at the switch:\n${lines.join("\n")}`;
}

/**
 * What a thread hears ahead of its next message after it was rolled back (see rollback.ts): its session
 * knows nothing of the turns that were undone. `commits` are the titles of those made in them.
 */
export function rollbackNote(commits: string[], left: string[]): string {
  const lines = [`${NIMIS_NOTE} The user rolled this thread back to here. Later turns were undone, and the folder's files were put back to how they were. What was done outside the folder, such as pushes, PRs and comments, still stands. Files may have been edited since.`];
  if (commits.length) lines.push(`Commits made since stay on the branch, so the files undo them as uncommitted changes. Committing everything reverts them:${some(commits)}`);
  if (left.length) lines.push(`Not put back, so check before relying on them:${some(left)}`);
  return lines.join("\n");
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
  return `${NIMIS_NOTE} ${why} The same conversation continues with fresh context. Check list_checklist and live threads as needed.
${HISTORY_RULE} ${HISTORY_SOURCES}
${earlier ? `Earlier assignments, instructions and restrictions:\n${earlier}\n` : ""}${recent ? `Recent conversation, oldest first:\n${recent}\nEnd of recent conversation.` : "No recent messages."}`;
}

/** What separates the seed from the message it comes ahead of. */
export const HANDOFF_INCOMING = "\n\nIncoming message:\n";

export function continueConversation(seed: string, watching: unknown, message: string, assistant: boolean): string {
  // Apply current guidance even to a pending seed from before memory restrictions.
  return `${seed}\n${assistant ? HANDOFF_NOTES + "\n" : ""}Watching: ${JSON.stringify(watching)}${HANDOFF_INCOMING}${message}`;
}
