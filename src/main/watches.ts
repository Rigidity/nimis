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
export { addToWatchNote, watchNote } from "@shared/watchNote";
import { truncate } from "./titler";

/** The kinds of news a watcher can choose to hear (see newsEvent). */
export const WATCH_EVENTS = ["finished", "failed", "stopped", "needs-input", "pr", "pr-ci", "pr-review"] as const;
export type WatchEvent = (typeof WATCH_EVENTS)[number];

/** What each kind of news is, for the agent choosing. */
export const WATCH_EVENT_DESCRIPTIONS: Record<WatchEvent, string> = {
  finished: "it finished its turn (and any background work), with a short preview (get_thread for the report)",
  failed: "its turn failed",
  stopped: "its turn was stopped partway (by the user or another thread)",
  "needs-input": "it waits for a tool approval or an answer to a question",
  "pr-ci": "CI settled on a linked PR head or its outcome changed (rollup only, never proof of required checks or permission to merge)",
  "pr-review": "a linked PR's review decision changed or unresolved thread count increased or cleared (not authorization)",
  pr: "a PR it's implementing was merged or closed, started to conflict, or delegated follow-up stalled",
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
  | { kind: "pr"; ref: string; change: "merged" | "closed" | "conflicts" | "stalled" };

/** The kind of news `news` is, which a watcher hears only if it watches for it. */
export function newsEvent(news: WatchNews): WatchEvent {
  return news.kind === "approval" || news.kind === "question" ? "needs-input" : news.kind;
}

/** How much of a reply, error, command or question a note quotes. */
const QUOTE_CHARS = 300;

type WatchLink = Pick<ThreadLink, "kind" | "ref" | "title" | "url" | "role"> & Partial<Pick<ThreadLink, "pr">>;
type WatchThread = Pick<Thread, "id" | "title"> & { links?: WatchLink[] };

/** Keep the repository and number even when GitHub hasn't supplied a title yet. */
function prLabel(pr: WatchLink): string {
  const ref = pr.url ? `[${pr.ref}](${pr.url})` : pr.ref;
  return pr.title?.trim() ? `${quote(pr.title, 160)} ${ref}` : ref;
}

/** One line of a note about `thread`. */
export function watchLine(thread: WatchThread, news: WatchNews, project?: string): string {
  const location = project?.trim() ? ` in ${quote(project, 80)}` : "";
  const who = `Thread ${quote(thread.title, 80)}${location} (${thread.id})`;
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
    const change = news.change === "stalled" ? "needs follow-up" : news.change === "conflicts" ? "now conflicts with its base branch" : `was ${news.change}`;
    return `${who}: its PR ${label} ${change}.`;
  }

  let line = newsLine(who, news);
  if ("settled" in news && news.settled) line += " Settled.";
  // Only the PRs the thread works on, which is what its watcher follows; and short even for threads with many.
  const own = prs.filter((link) => link.role === "implementing");
  if (own.length) {
    const shown = own.slice(-3);
    line += ` Linked PRs: ${shown.map(prLabel).join(", ")}${own.length > shown.length ? `, plus ${own.length - shown.length} more` : ""}.`;
  }
  return line;
}

function newsLine(who: string, news: Exclude<WatchNews, { ref: string }>): string {
  switch (news.kind) {
    case "finished":
      return news.lastReply ? `${who} finished: ${quote(news.lastReply)}${news.lastReply.length > QUOTE_CHARS ? " Read the full report with get_thread." : ""}` : `${who} finished.`;
    case "failed":
      return news.error ? `${who} failed: ${quote(news.error)}` : `${who} failed.`;
    case "stopped":
      return `${who} stopped.`;
    case "approval": {
      const summary = toolSummary(news.input);
      return `${who} is waiting for approval ${news.approvalId} to use ${toolLabel(news.toolName)}${summary ? `: ${quote(summary)}` : "."}`;
    }
    case "question":
      return `${who} asks ${news.approvalId}: ${quote(news.question)}`;
  }
}

/** JSON quoting keeps arbitrary titles and excerpts inside their own fields. */
function quote(text: string, max = QUOTE_CHARS): string {
  return JSON.stringify(truncate(text.replace(/\s+/g, " ").trim(), max));
}
