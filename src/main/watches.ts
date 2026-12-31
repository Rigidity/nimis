// Thread watches: a thread watching another hears from nimis when that one finishes, fails or is
// stopped, needs an answer, or its PR changes, whichever it chose to watch for.
// An agent decides this for each thread it starts through nimis's tools, and can
// watch any other (see Watching.watchThread).
//
// What happens to several watched threads at once goes to the watcher as one message, and news that
// arrives while the watcher works is added to the note already waiting in its queue, so a busy
// watcher takes one turn for it all rather than one per event.

import type { WorkerUpdate } from "@shared/watchUpdate";
import type { Thread, ThreadLink } from "@shared/types";
import { toolLabel, toolSummary } from "@shared/tools";
export { addToWatchNote, watchNote } from "@shared/watchNote";
import { WAITS_ON_DASHBOARD } from "./dashboardText";
import { reportableFailures } from "./prActivity";
import { truncate } from "./titler";

export const ASSISTANT_UNWATCHED = "Other threads can't watch the assistant.";
export const WATCH_CIRCLE = "That thread already hears about this one (directly or through threads it watches), so watching it would send news round in a circle.";

/** The kinds of news a watcher can choose to hear (see newsEvent). */
export const WATCH_EVENTS = ["finished", "failed", "stopped", "needs-input", "pr", "pr-ci", "pr-review"] as const;
export type WatchEvent = (typeof WATCH_EVENTS)[number];

/** Finishing a one-off review must not suspend a subscription to the PR's future updates. */
export function watchesReview(watch: { events: readonly WatchEvent[]; verbosePr?: string }, refs: string[]): boolean {
  return (watch.events.includes("pr-ci") || watch.events.includes("pr-review"))
    && refs.some(ref => !watch.verbosePr || watch.verbosePr === ref);
}

/** What each kind of news is, for the agent choosing. */
export const WATCH_EVENT_DESCRIPTIONS: Record<WatchEvent, string> = {
  finished: "it finished its turn (and any background work, except a command still running minutes later), with a short preview (get_thread for the report)",
  failed: "its turn failed",
  stopped: "its turn was stopped partway (by the user or another thread)",
  "needs-input": "it waits for a tool approval or an answer to a question",
  "pr-ci": "CI settled on a linked PR head or its outcome changed (rollup only, never proof of required checks)",
  "pr-review": "a linked PR's review decision changed or unresolved thread count increased or cleared",
  pr: "a PR it's implementing was merged or closed, started to conflict, or delegated follow-up stalled",
};

export function isWatchEvent(value: unknown): value is WatchEvent {
  return (WATCH_EVENTS as readonly unknown[]).includes(value);
}

/** A question the thread has waiting on the user's dashboard: its item's id, and what it asks. */
interface DashboardQuestion { id: string; question: string }

/** Something a watched thread did that its watchers hear about. */
export type WatchNews =
  /** `commandRunning`: a command it left in the background, a server say, hasn't ended. `asked`: some of `asks` are from this turn. */
  | { kind: "finished"; lastReply: string | null; settled?: boolean; commandRunning?: true; asks?: DashboardQuestion[]; asked?: true }
  | { kind: "failed"; error: string | null; settled?: boolean }
  | { kind: "stopped"; settled?: boolean; commandRunning?: true; asks?: DashboardQuestion[] }
  | { kind: "approval"; approvalId: string; toolName: string; input: Record<string, unknown> }
  | { kind: "question"; approvalId: string; question: string }
  | { kind: "pr-ci" | "pr-review"; ref: string; head: string }
  /** `unrepaired`: Nimis was to resolve the conflict but can't, so the coordinator it kept this from hears after all. */
  | { kind: "pr"; ref: string; change: "merged" | "closed" | "conflicts" | "stalled"; conflictLimit?: true; unrepaired?: true };

/** The kind of news `news` is, which a watcher hears only if it watches for it. */
export function newsEvent(news: WatchNews): WatchEvent {
  return news.kind === "approval" || news.kind === "question" ? "needs-input" : news.kind;
}

/** How much of a reply, error, command or question a note quotes. */
const QUOTE_CHARS = 300;

type WatchLink = Pick<ThreadLink, "kind" | "ref" | "title" | "url" | "role"> & Partial<Pick<ThreadLink, "pr">>;
type WatchThread = Pick<Thread, "id" | "title"> & { links?: WatchLink[] };

/** Keep the repository and number even when GitHub hasn't supplied a title yet. */
function prLabel(pr: WatchLink, display = false): string {
  const ref = pr.url ? `[${pr.ref}](${pr.url})` : pr.ref;
  if (!pr.title?.trim()) return ref;
  const title = excerpt(pr.title, 160);
  return (display ? `"${title}"` : JSON.stringify(title)) + " " + ref;
}

/** One line of a note about `thread`. */
export function watchLine(thread: WatchThread, news: WatchNews, project?: string): string {
  return watchReport(thread, news, project)?.line ?? "";
}

/** Capture just the bounded display fields. Never store tool inputs or full replies. `unread`: how many of the watcher's messages a stop left unread. */
export function watchReport(thread: WatchThread, news: WatchNews, project?: string, unread?: number) {
  const title = excerpt(thread.title, 80);
  const location = project?.trim() ? excerpt(project, 80) : undefined;
  const who = `Thread ${JSON.stringify(title)}${location ? " in " + JSON.stringify(location) : ""} (${thread.id})`;
  function report(body: string, fields: Omit<WorkerUpdate, "id" | "title" | "project" | "body">) {
    const update: WorkerUpdate = { id: thread.id, title, project: location, body, ...fields };
    return { line: who + body, update };
  }
  const prs = thread.links?.filter((link) => link.kind === "github-pr") ?? [];
  if ("head" in news) {
    const pr = prs.find((link) => link.ref === news.ref)?.pr;
    if (pr?.head !== news.head) return;
    if (news.kind === "pr-ci" && (pr.running || !pr.checks || pr.checks === "pending")) return;
    const failures = reportableFailures(pr);
    const onlyCancelled = news.kind === "pr-ci" && failures.length > 0 && failures.every(c => c.cancelled);
    const cancelledRollup = onlyCancelled && !pr.incompleteChecks;
    let detail = `Review decision ${pr.review ?? "none"}, ${pr.unresolved} unresolved`;
    if (news.kind === "pr-ci") {
      detail = `CI rollup ${pr.checks}`;
      if (onlyCancelled) detail = cancelledRollup ? "CI rollup cancelled" : "CI rollup failing (incomplete details)";
      else if (failures.length) detail += ` (${failures.length} failed)`;
    }
    const result = report(`: its PR ${news.ref} at ${news.head} — ${detail}.`, {
      status: detail, rollup: { ref: news.ref, head: news.head, kind: news.kind === "pr-ci" ? "ci" : "review" },
      warning: news.kind === "pr-ci" ? pr.checks === "failing" || pr.failed.length > 0
        : pr.review === "changes-requested" || pr.unresolved > 0,
    });
    return { ...result, cancelledRollup };
  }
  if (news.kind === "pr") {
    const pr = prs.find((link) => link.ref.toLowerCase() === news.ref.toLowerCase());
    const label = pr ? prLabel(pr) : news.ref;
    const change = news.change === "stalled" ? "needs follow-up" : news.change === "conflicts" ? "now conflicts with its base branch" : `was ${news.change}`;
    return report(`: its PR ${label} ${change}.`, {
      pr: pr ? prLabel(pr, true) : label, status: { merged: "Merged", closed: "Closed", stalled: "Needs follow-up", conflicts: "Conflicts" }[news.change],
      warning: news.change === "stalled" || news.change === "conflicts",
    });
  }

  const own = prs.filter(link => link.role === "implementing");
  const labels = (display: boolean) => own.slice(-3).map(link => prLabel(link, display)).join(", ") +
    (own.length > 3 ? `, plus ${own.length - 3} more` : "");
  const pr = own.length ? labels(true) : undefined;
  const asks = "asks" in news && news.asks?.length
    ? ` ${WAITS_ON_DASHBOARD}: ${news.asks.map((a) => `${quote(a.question, 160)} (item ${a.id})`).join("; ")}.` : "";
  const suffix = asks + ("commandRunning" in news && news.commandRunning ? " A background command is still running." : "") + ("settled" in news && news.settled ? " Settled." : "") + (pr ? ` Linked PRs: ${labels(false)}.` : "");
  switch (news.kind) {
    case "finished": {
      const detail = news.lastReply ? `: ${quote(news.lastReply)}${news.lastReply.length > QUOTE_CHARS ? " Read the full report with get_thread." : ""}` : ".";
      return report(" finished" + detail + suffix, { status: asks ? "Waits for your answer" : "Finished", routine: true, pr });
    }
    case "failed":
      return report(" failed" + (news.error ? ": " + quote(news.error) : ".") + suffix,
        { status: "Failed", warning: true, error: news.error ? excerpt(news.error) : undefined, pr });
    case "stopped":
      return report(" stopped." + (unread ? ` It never read ${unread === 1 ? "a message" : `${unread} messages`} you sent, marked notRead in get_events. The user can send ${unread === 1 ? "it" : "them"} again, and may have by now.` : "") + suffix, { status: unread ? `Stopped · ${unread === 1 ? "Message" : `${unread} messages`} not read` : "Stopped", routine: true, pr });
    case "approval": {
      const summary = toolSummary(news.input);
      const tool = toolLabel(news.toolName);
      const request = tool + (summary ? `: "${excerpt(summary)}"` : ".");
      return report(` is waiting for approval ${news.approvalId} to use ${tool}${summary ? ": " + quote(summary) : "."}` + suffix,
        { status: "Needs approval", approvalId: news.approvalId, request, pr });
    }
    case "question":
      return report(` asks ${news.approvalId}: ${quote(news.question)}` + suffix,
        { status: "Needs answer", approvalId: news.approvalId, request: excerpt(news.question), pr });
  }
}

function excerpt(text: string, max = QUOTE_CHARS): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

function quote(text: string, max = QUOTE_CHARS): string {
  return JSON.stringify(excerpt(text, max));
}
