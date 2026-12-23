// Reviewing and merging a linked PR from the Changes panel, as the user's own gh login. Only the user
// does these, from the app: no agent tool reaches them.

export const REVIEW_EVENTS = ["comment", "approve", "request-changes"] as const;
export type ReviewEvent = (typeof REVIEW_EVENTS)[number];

/** A line of the PR's diff, numbered in the file before the PR ("old") or after it. */
export interface DiffLine {
  side: "old" | "next";
  line: number;
}

/** A comment on a line of the PR's diff, or a range of them (`start` and `end` can be the same). */
export interface LineComment {
  /** The file's path in the PR's head commit, or before it for a deleted one. */
  path: string;
  start: DiffLine;
  end: DiffLine;
  body: string;
}

export interface PrReview {
  event: ReviewEvent;
  /** The PR's head commit the user was looking at, which the lines are numbered in. */
  head: string;
  body: string;
  comments: LineComment[];
}

/** What a review still needs before GitHub takes it, or null. */
export function reviewProblem({ event, body, comments }: Pick<PrReview, "event" | "body" | "comments">): string | null {
  if (comments.some((c) => !c.body.trim())) return "Write something in every comment, or discard it.";
  if (event === "request-changes" && !body.trim()) return "Say what should change in the summary.";
  if (event === "comment" && !body.trim() && !comments.length) return "Write a summary, or select lines in the diff to comment on.";
  return null;
}

/**
 * Where a review ended up: posted now, or "already" there from an earlier try whose answer was lost.
 * That one is "older" if the review has been edited since or its verdict no longer stands, so not all of it is there.
 */
export interface PostedReview {
  url: string | null;
  was: "posted" | "already" | "older";
}

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** Whether a PR can merge right now, as GitHub says. */
export interface PrMergeStatus {
  title: string;
  head: string;
  base: string;
  /** The methods the repository allows, and the one to offer first. */
  methods: MergeMethod[];
  method: MergeMethod;
  /** The base branch merges through a queue, which picks the method. */
  queue: boolean;
  /** Why it can't merge now, or null if it can. */
  blocked: string | null;
  /** Why auto-merge (or the queue) can't be turned on, or null if it can. */
  autoBlocked: string | null;
  /** Whether it's already set to merge by itself, or in the queue. */
  auto: "auto-merge" | "queued" | null;
  /** What doesn't stop it but is worth knowing first. */
  warnings: string[];
}

export interface MergeRequest {
  /** The PR's head commit the user was looking at; nothing else is merged. */
  head: string;
  /** The branch they were told it merges into. */
  base: string;
  method: MergeMethod;
  /** Once GitHub's requirements are met, rather than now. */
  auto: boolean;
}

/** Where a merge left the PR. */
export type MergeOutcome = "merged" | "auto-merge" | "queued";
