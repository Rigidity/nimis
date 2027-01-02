import { isOrdinary } from "./privacy";
import { implementations, latestLink, mergeRevision } from "./readyMerges";
import type { Thread, ThreadLink } from "./types";
import { prIdentity } from "./workDecision";

export interface ReviewTarget {
  threadId: string;
  ref: string;
  revision: string;
  afterEdit?: string;
  mark?: number;
  markId?: string;
  /** Sanitized warnings about members handled on a different computer. */
  notReady?: boolean;
  question?: boolean;
}

export function reviewTarget(threadId: string, link: ThreadLink, afterEdit?: string): ReviewTarget {
  return { threadId, ref: prIdentity(link.ref)!, revision: mergeRevision(link), ...(afterEdit && { afterEdit }) };
}

/**
 * What a reply on the dashboard is about, as the user saw it: a PR, a stack from the bottom up, a result, suggested work, or
 * how a thread stands (see followUpVersion). `report` is when the message under it was sent, to quote that.
 */
export type ReplyTarget = ReviewTarget | { stack: ReviewTarget[] } | { outcome: string; revision: number } | { suggestion: string; revision: number } | { version: string; report?: number; conflict?: ReviewTarget };

export interface ReplyInput {
  /** A written instruction can address a blocker. It is quoted for the worker. */
  written?: true;
  target: ReplyTarget;
  /** The user's words. Empty with `choice`. */
  text: string;
  /** A next step its agent offered with a result. */
  choice?: string;
  /** The PR of a stack they had open. */
  viewing?: string;
}

/** What became of a reply. In a `paused` queue it waits for the user to resume that. */
export type ReplySent = "sent" | "queued" | "paused";

export interface Description {
  body: string;
  checkedAt: number;
}

/** Enough to place the request without keeping a second copy of the user's message. */
export interface DashboardAction {
  threadId: string;
  reviews: { ref: string; revision: string }[];
  item?: string;
  ship: boolean;
  /** When the user sent it, from the message itself. Missing while it's being sent. */
  at?: number;
  status: "sending" | "unknown" | ReplySent | "failed" | "stopped" | "unconfirmed";
}

export function dashboardAction(threadId: string, { target, text }: ReplyInput): DashboardAction {
  const prs = "stack" in target ? target.stack : "ref" in target ? [target] : "version" in target && target.conflict ? [target.conflict] : [];
  return {
    threadId, reviews: prs.map(({ ref, revision }) => ({ ref, revision })),
    item: "suggestion" in target ? target.suggestion : "outcome" in target ? target.outcome : undefined,
    ship: ("ref" in target || "stack" in target) && /^(ship it|ship the stack)[.!]?$/i.test(text.trim()), status: "sending",
  };
}

/** A targeted refresh may see a merge before the other workers' copies catch up. */
export function openReviews(threads: readonly Thread[]) {
  const links = implementations(threads);
  for (const t of threads) {
    if (!isOrdinary(t)) continue;
    for (const link of t.links) if (link.kind === "github-pr" && link.state === "merged") links.delete(prIdentity(link.ref)!);
  }
  return links;
}

/** A worker can still have an old escalation after a different worker saw a merge or a new head. */
export function currentConflict(link: ThreadLink, threads: readonly Thread[]) {
  const linked = openReviews(threads).get(prIdentity(link.ref)!);
  if (!linked) return false;
  const latest = latestLink(linked);
  return !!latest.pr?.conflicts && mergeRevision(latest) === mergeRevision(link);
}
