// Works out how to pick up a turn that was cut off when nimis quit, from the thread's stored events
// and the session's transcript. Kept free of the backend's state so it can be unit tested.

import type { LostTask, MessageAttachment, StoredEvent, TaskType, ThreadEvent } from "@shared/types";
import { parseSenderNote } from "@shared/threadRefs";
import { isNimisNote } from "@shared/watchNote";
import { isGithubUpdate } from "@shared/watchUpdate";
import { withAttachments } from "./attachments";

/** Recover restrictions only. A resume note is never itself user consent. */
export function coveredInputs(events: StoredEvent[], covers: string[]) {
  const wanted = new Set(covers);
  const inputs: { uuid: string; text: string; seq: number; scheduled?: true }[] = [];
  for (let i = events.length - 1; i >= 0 && wanted.size; i--) {
    const { event } = events[i];
    if ((event.kind !== "user" && event.kind !== "resumed") || !event.uuid || !wanted.delete(event.uuid)) continue;
    if (event.kind === "user") inputs.push({ uuid: event.uuid, text: event.text, seq: events[i].seq, ...(event.scheduled && { scheduled: true }) });
    else for (const id of event.covers) wanted.add(id);
  }
  return inputs.reverse();
}

/**
 * Sent, hidden from the timeline, when nimis resumes a turn the session had already started on. The
 * session's last step may have been cut off partway, so the agent is told to check before redoing it.
 */
export const RESUME_NUDGE =
  "Nimis, the app running this session, was restarted while you were working, so your last step may have been cut off: " +
  "a tool call may not have finished, or may have finished without you seeing its result. " +
  "Check the current state before repeating anything, then carry on where you left off.";

/**
 * Added to the resume note when the session outlived the restart: the previous nimis didn't stop it,
 * so it kept working unseen until this one stopped it as it started. Its last step may have been cut
 * off anywhere, and it may have done things since the last step the thread shows.
 */
export const LEFTOVER_NOTE =
  "Your previous session also kept running after Nimis quit, until Nimis stopped it on starting again. " +
  "It may have done more than you remember (edited files, committed, pushed, or started processes), and it was stopped without warning, " +
  "so check git status, git log and the branch on the remote, and look for processes it left running, before repeating or undoing anything.";

/** A relaunch a thread asked for with nimis's relaunch tool, kept across the restart (see Backend.relaunchApp). */
export interface RelaunchRecord {
  automatic?: boolean;
  warning?: string;
  /** Passed by the launcher to the app it starts, so a start can tell it's this relaunch (see launchedFor). */
  id: string;
  threadId: string;
  /** What it was to run, for people. */
  label: string;
  /** The launcher's log. */
  log: string;
}

/**
 * Added to the note that resumes the thread that relaunched nimis: what nimis runs now. `fellBack`:
 * the new code didn't start, and the launcher started the code before it again.
 */
export function relaunchedNote(r: RelaunchRecord, fellBack: boolean): string {
  const approval = r.automatic ? "approved automatically in Settings" : "which the user approved";
  const intro = `The restart was the relaunch you asked for with relaunch_nimis, ${approval}.${r.warning ? " " + r.warning : ""}`;
  if (!fellBack) return `${intro} Nimis is now running ${r.label}.`;
  return `${intro} But ${r.label} didn't start, so Nimis started the code it ran before again; the launcher's output is in ${r.log}. Tell the user, and don't relaunch again before finding out why.`;
}

/** What kind of background task a task type is, as the resume note names it. */
function taskKind(type: TaskType | undefined): string {
  if (type === "command") return "background command";
  if (type === "agent") return "background sub-agent";
  if (type === "workflow") return "workflow";
  return "background task";
}

/**
 * Sent, hidden from the timeline, when nimis resumes a session whose background tasks a restart ended,
 * naming them so the agent can start again the ones still needed. `turnEnded`: no turn was cut off, so
 * this is all the session is told; otherwise it follows RESUME_NUDGE.
 */
export function lostTasksNote(tasks: LostTask[], turnEnded: boolean): string {
  const list = tasks.map((t) => `- ${t.description} (${taskKind(t.type)}, task ${t.id})${t.command ? `: \`${t.command}\`` : ""}`).join("\n");
  return turnEnded
    ? "Nimis, the app running this session, was restarted after your last turn ended. That ended the background work this session was running, " +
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
    if (event.kind === "turn-end") results++;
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
    if (event.kind !== "reply") continue;
    for (const block of event.blocks) {
      const command = block.type === "tool" && block.id === toolUseId ? (block.input as { command?: unknown } | null)?.command : undefined;
      if (typeof command === "string") return command;
    }
  }
  return undefined;
}

/** How the record of the project started that older versions added to a briefing's prompt. */
export const BRIEFING_CONTEXT_START = "From Nimis: what it recorded in this project for the briefing.";

/** Work older versions started by themselves and Nimis no longer does, as the reason it isn't resumed. */
export const GONE_WORK = {
  update: "an update from GitHub, which Nimis no longer sends",
  briefing: "a briefing, which Nimis no longer makes",
};
type GoneWork = keyof typeof GONE_WORK;

/**
 * Which of those the message is, if any, or "led" if it was marked as sent because of an update, as a
 * report from a worker or checks one led to is.
 */
function goneWork(event: Extract<ThreadEvent, { kind: "user" }>): GoneWork | "led" | null {
  if (event.fromUser) return null;
  // Not marked by the versions before Dec 23, nor when one was steered into a turn on something else.
  if (event.watchUpdates?.length && event.watchUpdates.every((u) => "github" in u && isGithubUpdate(u.github))) return "update";
  // What Nimis said of the thread's own PR (a conflict to fix, say) had the mark of the turn before it.
  if ("fromUpdates" in event && (event.watchUpdates?.length || !event.fromNimis && !isNimisNote(event.text))) return "led";
  // Anything else may only quote one: the user's answer, another agent's message or a note about it. Threads' first messages didn't say before Dec 21 that a schedule sent them.
  const quotes = !!event.dashboardAnswers || !!event.fromNimis || !!event.watchUpdates?.length || !!event.delegatedBy || !!parseSenderNote(event.text);
  return event.text.includes(BRIEFING_CONTEXT_START) && !event.directEdit && (!!event.scheduled || !quotes) ? "briefing" : null;
}

/**
 * Which of those what a quit cut off was on, its turn (`midTurn`) and its background `tasks`, if on
 * nothing else. Where that can't be told, it's null: the user's own work must never be dropped, and
 * resuming the rest happens only once.
 */
export function onlyGoneWork(events: StoredEvent[], midTurn: boolean, tasks: { toolUseId?: string }[]): GoneWork | null {
  // What the turn under way is on, if one is, or is about to be.
  let turn: GoneWork | "other" | undefined;
  // How many turns, with the one under way, may still report the user's background work that ended: each piece
  // is reported in the turn it ended in or a later one the session starts by itself, and others can come between.
  let due = 0;
  // The other messages no result has answered yet (see unansweredMessages).
  const own = new Set<string>();
  const answer = (uuids: string[] = []) => uuids.filter((uuid) => own.delete(uuid)).length > 0;
  // Whether the user said anything since the last of those. It may be about what that one led to, so that's theirs from then on.
  let spoke = false;
  // What each tool call was made on, if they haven't said anything since, and the call behind each task.
  const calls = new Map<string, GoneWork>();
  const callOf = new Map<string, string | undefined>();
  // The tasks a turn waits for, and those that ended.
  const waitedFor = new Set<string>();
  const over = new Set<string>();
  const madeOn = (toolId?: string) => calls.get(toolId ?? "") ?? "other";
  /** The first of them, if none is the user's. */
  const only = (kinds: (GoneWork | "other" | undefined)[]) => kinds.every((kind) => kind && kind !== "other") ? kinds[0] ?? "other" : "other";
  for (const { event } of events) {
    const gone = event.kind === "user" && goneWork(event);
    if (gone && !(gone === "led" && spoke)) {
      turn ??= gone === "led" ? "update" : gone;
      spoke = false;
    } else if (event.kind === "user" || event.kind === "user-answer" || event.kind === "denied") {
      if (event.kind === "user") own.add(event.uuid ?? "");
      calls.clear();
      spoke = true;
      turn = "other";
    } else if (event.kind === "resumed") {
      if (answer(event.covers) && event.uuid) own.add(event.uuid);
      // It's told of the background work the restart ended, and may be resumed only for that.
      turn = own.size ? "other" : only([...(event.turnEnded ? [] : [turn]), ...(event.lostTasks ?? []).map((t) => madeOn(callOf.get(t.id)))]);
    } else if (event.kind === "rolled-back" || event.kind === "error" && event.during === "setup") {
      own.clear();
      due = 0;
      turn = undefined;
    } else if (event.kind === "turn-end" && !event.agent || event.kind === "error" && (event.cutOff || event.closes)) {
      // Other errors are only notices.
      answer(event.kind === "error" ? event.closes : event.answers);
      if (event.kind === "turn-end") own.delete("");
      if (due) due--;
      turn = own.size || due ? "other" : undefined;
    } else if (event.kind === "task") {
      if (event.change === "started") callOf.set(event.taskId, event.toolId);
      if (event.background === false) waitedFor.add(event.taskId);
      else if (event.background) waitedFor.delete(event.taskId);
      if (event.change !== "ended" && event.status !== "completed" && event.status !== "failed" || over.has(event.taskId)) continue;
      over.add(event.taskId);
      // Nothing is reported later of work that was waited for, stopped or tidied away.
      if (waitedFor.has(event.taskId) || event.status === "stopped" || event.reason) continue;
      const on = madeOn(event.toolId ?? callOf.get(event.taskId));
      if (on === "other") {
        due = Math.max(due, 1) + 1;
        turn = on;
      } else turn ??= on;
    } else if (event.kind === "reply") {
      // A turn that nothing here led to can be one the user had the agent schedule.
      if (!event.agent) turn ??= "other";
      const on = event.agent ? madeOn(event.agent) : turn;
      if (on && on !== "other") for (const block of event.blocks) if (block.type === "tool") calls.set(block.id, on);
    }
  }
  const on = own.size ? "other" : only([...(midTurn ? [turn] : []), ...tasks.map((t) => madeOn(t.toolUseId))]);
  return on === "other" ? null : on;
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
  const last = events.findLast(({ event }) => event.kind === "turn-end");
  return last?.at ?? 0;
}

/**
 * Whether the session was partway through a turn it started by itself (to report a background
 * sub-agent or command that finished, say), which answers none of the user's messages: its own
 * output comes after the last turn ended, with a result or an error.
 */
export function inOwnTurn(events: StoredEvent[]): boolean {
  const ended = events.findLastIndex(({ event }) => event.kind === "error" || event.kind === "turn-end");
  const output = events.findLastIndex(({ event }) => event.kind === "reply" && !event.agent);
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
 * A rollback gives up every message before it.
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
    if (event.kind === "turn-end") {
      lastResult = i;
      for (const uuid of event.answers ?? []) answered.add(uuid);
    } else if (event.kind === "error") {
      for (const uuid of event.closes ?? []) answered.add(uuid);
      // A failed setup never sent the first message; a later turn starts from the user's next one.
      if (event.during === "setup") for (const uuid of texts.keys()) answered.add(uuid);
    } else if (event.kind === "rolled-back") {
      lastResult = i;
      for (const uuid of [...texts.keys(), ...nudges.keys()]) answered.add(uuid);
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
  /** Codex can accept later steers before an earlier one. Only exact IDs prove receipt. */
  codex?: { compactStartedAt?: number; unidentifiedThrough?: number };
}

/**
 * Splits the unanswered messages into those the session had received, which a nudge will stand for,
 * and candidates for resend. Codex requires an exact ID for each input because steers can arrive
 * out of order. Claude takes messages in order, so everything up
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
    if (m.text === null || (transcript.codex ? transcript.received.has(m.uuid) : i <= newestReceived)) {
      plan.covers.push(m.uuid);
      plan.coveredUserMessages += m.userMessages;
    } else {
      plan.resend.push({ uuid: m.uuid, text: m.text, ...withAttachments(m.attachments) });
    }
  }
  return plan;
}
