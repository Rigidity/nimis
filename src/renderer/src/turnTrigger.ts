// What started each of a thread's turns, as the timeline shows it. Anything the user didn't write
// themselves (a schedule, another thread, Nimis's own updates, the session carrying on by itself)
// shows as an event card (see NoticeCard) with a short summary, never as a bare bubble or nothing.

import { githubLink, parseGitHubRef } from "@shared/links";
import { parseSenderNote, PEER_PREFIX } from "@shared/threadRefs";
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
}

export type InputCard =
  /** `sender`: the thread that sent it or set it up, if one did. */
  | ({ kind: "notice"; sender?: string } & Notice)
  /** A message with words of its own: `body` is them, `sender` the thread that sent it, if one did. */
  | { kind: "message"; heading: string; sender?: string; body: string };

/** How a message that started a turn shows: null for the user's own, which stay bubbles. */
export function describeInput(input: InputOrigin): InputCard | null {
  if (input.fromUser || input.directEdit) return null;
  const sent = parseSenderNote(input.text);
  const body = sent?.text ?? input.text;
  if (input.scheduled) {
    // Its first line, with the rest (a briefing's whole context, say) under Details.
    const { name } = input.scheduled;
    return {
      kind: "notice", heading: name ? `Schedule · ${name}` : "Scheduled message",
      rows: [excerpt(body.trim().split("\n")[0] ?? "")], ...(sent && { sender: sent.senderId }),
    };
  }
  // A thread's message ends with the note naming it, so its text can't pass for the lead's.
  if (sent) return { kind: "message", heading: "Message from another thread", sender: sent.senderId, body };
  if (input.text.startsWith(PEER_PREFIX)) {
    return { kind: "message", heading: "Message from the paired desktop lead", body: input.text.slice(PEER_PREFIX.length) };
  }
  // Only what Nimis is known to have written is summarized loosely. Older history has no such mark,
  // and parseNotice takes only an exact note, so an edited one stays the bubble it was.
  const notice = parseNotice(input.text) ?? joinedNotices(input.text) ?? (input.fromNimis ? nimisNote(input.text) : null);
  return notice && { kind: "notice", ...notice };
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
  return card ? `${card.heading} · ${excerpt(card.body)}` : excerpt(input.text);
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
function nimisNote(text: string): Notice | null {
  if (!isNimisNote(text)) return null;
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
