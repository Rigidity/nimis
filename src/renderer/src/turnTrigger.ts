// Agent messages use attributed bubbles. Automation and recovery use event cards.

import { ownWords } from "@shared/messageRefs";
import { githubLink, parseGitHubRef } from "@shared/links";
import { parseSenderNote, PEER_PREFIX } from "@shared/threadRefs";
import type { DashboardReply } from "@shared/dashboard";
import type { ScheduledInput } from "@shared/types";
import { isNimisNote, NIMIS_NOTE, watchNoteLines } from "@shared/watchNote";
import { parseNotice, type Notice } from "./parseNotice";

/** The fields of a stored message that say where it came from. */
export interface InputOrigin {
  text: string;
  fromUser?: true;
  directEdit?: true;
  scheduled?: ScheduledInput;
  fromNimis?: true;
  delegatedBy?: string;
  /** The answers it carries that the user gave on question cards. */
  dashboardAnswers?: DashboardReply[];
  restored?: true;
  /** From an imported session, so nothing in it is taken for Nimis's or another thread's. */
  imported?: true;
}

export type InputDisplay =
  /** `sender`: the thread that sent it or set it up, if one did. */
  | ({ kind: "notice"; sender?: string } & Notice)
  /** A message with words of its own: `body` is them, `sender` the thread that sent it, if one did. */
  | { kind: "message" | "restored"; heading: string; sender?: string; body: string };

/** How a message that started a turn shows: null for ordinary unattributed bubbles. */
export function describeInput(input: InputOrigin): InputDisplay | null {
  const restored = input.restored ? { kind: "restored" as const, heading: "Restored message", body: input.text } : null;
  if (input.fromUser || input.directEdit || input.imported) return restored;
  if (input.dashboardAnswers?.length) return { kind: "notice", ...answersNotice(input.dashboardAnswers) };
  const sent = parseSenderNote(input.text);
  const body = sent?.text ?? input.text;
  if (input.scheduled) {
    // Its first line, with the rest (a briefing's whole context, say) under Details.
    const { name } = input.scheduled;
    return {
      kind: "notice", heading: name ? `Schedule · ${name}` : "Scheduled message",
      rows: [excerpt(ownWords(body).trim().split("\n")[0] ?? "")], ...(sent && { sender: sent.senderId }),
    };
  }
  const kind = input.restored ? "restored" : "message";
  if (input.delegatedBy === "paired desktop") return { kind, heading: "Message from the paired desktop lead", body: input.text };
  // Paired steering can quote a sender note. Otherwise a thread message can quote the prefix.
  if (!input.fromNimis && (!sent || input.delegatedBy === "peer") && input.text.startsWith(PEER_PREFIX)) {
    return { kind, heading: "Message from the paired desktop lead", body: input.text.slice(PEER_PREFIX.length) };
  }
  if (!input.fromNimis && sent) return { kind, heading: "Message from another thread", sender: sent.senderId, body };
  // Only what Nimis is known to have written is summarized loosely. Older history has no such mark,
  // and parseNotice takes only an exact note, so an edited one stays the bubble it was.
  const notice = parseNotice(input.text) ?? joinedNotices(input.text) ?? (input.fromNimis ? nimisNote(input.text) : null);
  return notice ? { kind: "notice", ...notice } : restored;
}

/** What the user said on question cards. The rest of the message, under Details, is for the agent. */
export function answersNotice(answers: DashboardReply[]): Notice {
  return {
    heading: answers.every((a) => a.kind === "chat") ? "Answered in another thread" : answers.length > 1 ? "Your answers" : answers[0]!.kind === "ask-back" ? "Your question back" : "Your answer",
    rows: answers.map((a) => `${a.question} → ${a.kind === "ask-back" ? "You asked: " : ""}${a.answer}`),
  };
}

/** Several PRs' activity in one message (see Backend.sendNimisNote): one card, every PR's rows. */
function joinedNotices(text: string): Notice | null {
  const parts = text.split(/\n(?=From Nimis: )/);
  if (parts.length < 2) return null;
  const notices = parts.map(parseNotice);
  if (notices.some(notice => !notice || notice.heading !== notices[0]!.heading)) return null;
  return { heading: notices[0]!.heading, rows: notices.flatMap(notice => notice!.rows), warning: notices.some(notice => notice!.warning) || undefined };
}

/** A one-line account of a message, for a card that refers back to it. */
export function inputSummary(input: InputOrigin): string {
  const card = describeInput(input);
  if (card?.kind === "notice") return card.rows.length === 1 ? `${card.heading} · ${card.rows[0]}` : card.heading;
  return card ? `${card.heading} · ${excerpt(ownWords(card.body))}` : excerpt(ownWords(input.text));
}

function excerpt(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

function prUrl(ref: string): string {
  const parsed = parseGitHubRef(ref);
  return parsed ? githubLink(parsed.repo, "github-pr", parsed.number).url : ref;
}

/** Nimis's notes parseNotice doesn't rebuild exactly: recognized by their first line, else summarized by it. */
function nimisNote(text: string): Notice {
  if (!isNimisNote(text)) return { heading: "Note from Nimis", rows: [excerpt(text)] };
  // Updates whose rows the structured reader couldn't take apart: each row in full, as written.
  const lines = watchNoteLines(text);
  if (lines) {
    return { heading: `${lines.length} ${lines.length === 1 ? "update" : "updates"}`, rows: lines.map(line => line.slice(2)) };
  }
  const body = text.slice(NIMIS_NOTE.length).trim();
  const conflict = /^PR (\S+) now conflicts with its base branch\. Attempt (\d+)\/(\d+)\./.exec(body);
  if (conflict) {
    return { heading: "Merge conflict", rows: [`${prUrl(conflict[1])} now conflicts with its base branch · attempt ${conflict[2]} of ${conflict[3]}`], warning: true };
  }
  const followUp = /^(\S+#\d+) at ([\da-f]+) — (.+?)\.\n/.exec(body);
  if (followUp) return { heading: "PR follow-up", rows: [`${prUrl(followUp[1])} · ${followUp[3]}`], warning: true };
  const desktop = /^(Paired desktop .+?)\. Check desktop_work\b/s.exec(body);
  if (desktop) return { heading: "Paired desktop", rows: [excerpt(desktop[1])] };
  const change = /^Private change request for (\S+) at ([\da-f]+)\./.exec(body);
  if (change) return { heading: "Private change request", rows: [`${prUrl(change[1])} · ${change[2].slice(0, 7)}`] };
  return { heading: "Note from Nimis", rows: [excerpt(body.split("\n")[0])] };
}
