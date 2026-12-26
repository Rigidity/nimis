import { mergeRevision } from "./readyMerges";
import type { ThreadLink } from "./types";
import { prIdentity } from "./workDecision";

export interface ReviewTarget {
  threadId: string;
  ref: string;
  revision: string;
}

export function reviewTarget(threadId: string, link: ThreadLink): ReviewTarget {
  return { threadId, ref: prIdentity(link.ref)!, revision: mergeRevision(link) };
}

/**
 * What a reply on the dashboard is about, as the user saw it: a PR, a stack from the bottom up, a result, suggested work, or
 * how a thread stands (see followUpVersion). `report` is when the message under it was sent, to quote that.
 */
export type ReplyTarget = ReviewTarget | { stack: ReviewTarget[] } | { outcome: string; revision: number } | { suggestion: string; revision: number } | { version: string; report?: number };

export interface ReplyInput {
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
