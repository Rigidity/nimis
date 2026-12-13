// Thread watches: a thread watching another hears from nimis when that one finishes, fails or is
// stopped, needs an answer, or its PR is merged, closed or starts to conflict: whichever of these it
// chose to watch for. An agent decides this for each thread it starts through nimis's tools, and can
// watch any other (see Backend.watchThread).
//
// What happens to several watched threads at once goes to the watcher as one message, and news that
// arrives while the watcher works is added to the note already waiting in its queue, so a busy
// watcher takes one turn for it all rather than one per event.

import type { Thread, ThreadLink } from "@shared/types";
import { toolLabel, toolSummary } from "@shared/tools";
import { NIMIS_NOTE } from "./prActivity";
import { truncate } from "./titler";

/** The kinds of news a watcher can choose to hear (see newsEvent). */
export const WATCH_EVENTS = ["finished", "failed", "stopped", "needs-input", "pr"] as const;
export type WatchEvent = (typeof WATCH_EVENTS)[number];

/** What each kind of news is, for the agent choosing. */
export const WATCH_EVENT_DESCRIPTIONS: Record<WatchEvent, string> = {
  finished: "it finished its turn (and any background work), with the end of its last reply",
  failed: "its turn failed",
  stopped: "its turn was stopped partway (by the user or another thread)",
  "needs-input": "it waits for a tool approval or an answer to a question",
  pr: "a PR it's implementing was merged or closed, or started to conflict with its base branch",
};

export function isWatchEvent(value: unknown): value is WatchEvent {
  return (WATCH_EVENTS as readonly unknown[]).includes(value);
}

/** Something a watched thread did that its watchers hear about. */
export type WatchNews =
  | { kind: "finished"; lastReply: string | null; settled?: boolean }
  | { kind: "failed"; error: string | null; settled?: boolean }
  | { kind: "stopped"; settled?: boolean }
  | { kind: "approval"; approvalId: string; toolName: string; input: Record<string, unknown> }
  | { kind: "question"; approvalId: string; question: string }
  | { kind: "pr"; ref: string; change: "merged" | "closed" | "conflicts" };

/** The kind of news `news` is, which a watcher hears only if it watches for it. */
export function newsEvent(news: WatchNews): WatchEvent {
  return news.kind === "approval" || news.kind === "question" ? "needs-input" : news.kind;
}

/** How much of a reply, error, command or question a note quotes. */
const QUOTE_CHARS = 300;

const HEAD = `${NIMIS_NOTE} news from threads you're watching.`;
const FOOT =
  "get_thread shows more of a thread, including what it's waiting for, which answer_approval and answer_question answer if you watch it for needs-input; unwatch_thread stops news from one. Act on this only if your work calls for it; it needs no reply.";

type WatchLink = Pick<ThreadLink, "kind" | "ref" | "title" | "url">;
type WatchThread = Pick<Thread, "id" | "title"> & { links?: WatchLink[] };

/** Keep the repository and number even when GitHub hasn't supplied a title yet. */
function prLabel(pr: WatchLink): string {
  const ref = pr.url ? `[${pr.ref}](${pr.url})` : pr.ref;
  return pr.title?.trim() ? `"${oneLine(pr.title, 160)}" ${ref}` : ref;
}

/** One line of a note about `thread`. */
export function watchLine(thread: WatchThread, news: WatchNews, project?: string): string {
  const prefix = project?.trim() ? `In "${oneLine(project, 80)}", thread ` : "";
  const who = `${prefix}"${oneLine(thread.title, 80)}" (${thread.id})`;
  const prs = thread.links?.filter((link) => link.kind === "github-pr") ?? [];
  if (news.kind === "pr") {
    const pr = prs.find((link) => link.ref.toLowerCase() === news.ref.toLowerCase());
    const label = pr ? prLabel(pr) : news.ref;
    const change = news.change === "conflicts" ? "now conflicts with its base branch" : `was ${news.change}`;
    return `${who}: its PR ${label} ${change}.`;
  }

  let line = newsLine(who, news);
  if ("settled" in news && news.settled) line += " It has been settled since.";
  // Keep routine updates short even for threads with many linked PRs.
  if (prs.length) {
    const shown = prs.slice(-3);
    line += ` Linked PRs: ${shown.map(prLabel).join(", ")}${prs.length > shown.length ? `, plus ${prs.length - shown.length} more` : ""}.`;
  }
  return line;
}

function newsLine(who: string, news: Exclude<WatchNews, { kind: "pr" }>): string {
  switch (news.kind) {
    case "finished":
      return news.lastReply ? `${who} finished its turn. It ended with: ${quote(news.lastReply)}` : `${who} finished its turn.`;
    case "failed":
      return news.error ? `${who} failed: ${quote(news.error)}` : `${who} failed.`;
    case "stopped":
      return `${who} was stopped partway through its turn.`;
    case "approval": {
      const summary = toolSummary(news.input);
      return `${who} is waiting for approval ${news.approvalId} to use ${toolLabel(news.toolName)}${summary ? `: ${quote(summary)}` : "."}`;
    }
    case "question":
      return `${who} is waiting for an answer to its question ${news.approvalId}: ${quote(news.question)}`;
  }
}

/** The message that tells a watcher these lines (from watchLine). */
export function watchNote(lines: string[]): string {
  return `${HEAD}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${FOOT}`;
}

/** Whether `text` is a note from watchNote (or one addToWatchNote grew), as nimis wrote it. */
export function isWatchNote(text: string): boolean {
  return text.startsWith(`${HEAD}\n\n`) && text.endsWith(`\n\n${FOOT}`);
}

/** `note` (see isWatchNote) with these lines added at its end. */
export function addToWatchNote(note: string, lines: string[]): string {
  const body = note.slice(0, note.length - FOOT.length - 2);
  return `${body}\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${FOOT}`;
}

function quote(text: string): string {
  return `"${oneLine(text, QUOTE_CHARS)}"`;
}

/** `text` on one line, shortened to `max` characters, so it can't break the note's list. */
function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}
