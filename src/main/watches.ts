// Thread watches: a thread watching another hears from nimis when that one finishes, fails or is
// stopped, needs an answer, or its PR changes, whichever it chose to watch for.
// An agent decides this for each thread it starts through nimis's tools, and can
// watch any other (see Backend.watchThread).
//
// What happens to several watched threads at once goes to the watcher as one message, and news that
// arrives while the watcher works is added to the note already waiting in its queue, so a busy
// watcher takes one turn for it all rather than one per event.

import type { Thread, ThreadLink } from "@shared/types";
import { toolLabel, toolSummary } from "@shared/tools";
export { addToWatchNote, isWatchNote, watchNote } from "@shared/watchNote";
import { truncate } from "./titler";

/** The kinds of news a watcher can choose to hear (see newsEvent). */
export const WATCH_EVENTS = ["finished", "failed", "stopped", "needs-input", "pr", "pr-ci", "pr-review"] as const;
export type WatchEvent = (typeof WATCH_EVENTS)[number];

/** What each kind of news is, for the agent choosing. */
export const WATCH_EVENT_DESCRIPTIONS: Record<WatchEvent, string> = {
  finished: "it finished its turn (and any background work), with the end of its last reply",
  failed: "its turn failed",
  stopped: "its turn was stopped partway (by the user or another thread)",
  "needs-input": "it waits for a tool approval or an answer to a question",
  "pr-ci": "CI settled on a linked PR head or its outcome changed (rollup only, never proof of required checks or permission to merge)",
  "pr-review": "a linked PR's review decision changed or unresolved thread count increased or cleared (not authorization)",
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
  | { kind: "pr-ci" | "pr-review"; ref: string; head: string }
  | { kind: "pr"; ref: string; change: "merged" | "closed" | "conflicts" };

/** The kind of news `news` is, which a watcher hears only if it watches for it. */
export function newsEvent(news: WatchNews): WatchEvent {
  return news.kind === "approval" || news.kind === "question" ? "needs-input" : news.kind;
}

/** How much of a reply, error, command or question a note quotes. */
const QUOTE_CHARS = 300;

type WatchLink = Pick<ThreadLink, "kind" | "ref" | "title" | "url"> & Partial<Pick<ThreadLink, "pr">>;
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
  if ("head" in news) {
    const pr = prs.find((link) => link.ref === news.ref)?.pr;
    if (pr?.head !== news.head) return "";
    if (news.kind === "pr-ci" && (pr.running || !pr.checks || pr.checks === "pending")) return "";
    const detail = news.kind === "pr-ci"
      ? `CI rollup ${pr.checks}${pr.failed.length ? ` (${pr.failed.length} failed)` : ""}`
      : `Review decision ${pr.review ?? "none"}, ${pr.unresolved} unresolved`;
    return `${who}: its PR ${news.ref} at ${news.head} — ${detail}.`;
  }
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

function newsLine(who: string, news: Exclude<WatchNews, { ref: string }>): string {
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

function quote(text: string): string {
  return `"${oneLine(text, QUOTE_CHARS)}"`;
}

/** `text` on one line, shortened to `max` characters, so it can't break the note's list. */
function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}
