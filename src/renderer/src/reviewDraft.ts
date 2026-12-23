// The user's review of a PR while they write it: kept out of the Changes panel, which closes when they
// go to the chat, and saved like the composers' drafts, so neither a failed post nor a restart loses it.
// No React, so it can be tested on its own; PrReview.tsx renders it.

import { type DiffLine, type LineComment, type PostedReview, type PrReview, REVIEW_EVENTS, type ReviewEvent, reviewProblem } from "@shared/prActions";
import { type DiffHunk, type FileChange, type NimisApi, shortCommit } from "@shared/types";
import { type DiffQuote, quoteLabel } from "./diffQuotes";
import { drafts, type DraftStore, prReviewDraftKey } from "./drafts";
import { errorText } from "./errors";

export interface DraftComment extends LineComment {
  /** "src/a.ts:3-5", and the lines themselves, to show with it. */
  label: string;
  code: string;
  /** GitHub has no diff of the file for Nimis to check the lines against, so it may refuse them. */
  unchecked?: true;
}

export interface ReviewDraft {
  event: ReviewEvent;
  body: string;
  /** The commit the comments' lines are numbered in; null without any. */
  head: string | null;
  comments: DraftComment[];
  /** The commit on show when the user chose to approve, so it's never another one they approve. */
  approves: string | null;
  /** Every send GitHub didn't confirm, refused ones too. Some may have arrived, so they're looked up before anything is posted. */
  tried: PrReview[];
  /** Set once an earlier try turns out to be on GitHub, but not as the draft is now: its page there. */
  found: string | null;
}

interface ReviewState {
  draft: ReviewDraft;
  busy: boolean;
  error: string;
}

const EMPTY: ReviewDraft = { event: "comment", body: "", head: null, comments: [], approves: null, tried: [], found: null };
export const isEmpty = (d: ReviewDraft) => d.event === "comment" && !d.body && !d.comments.length && !d.tried.length;

function read(raw: string): ReviewDraft {
  try {
    const d = JSON.parse(raw) as ReviewDraft;
    if (REVIEW_EVENTS.includes(d.event) && typeof d.body === "string" && Array.isArray(d.comments) && Array.isArray(d.tried)) return d;
  } catch {
    // Nothing saved, or by a version that kept it differently.
  }
  return EMPTY;
}

export class ReviewDrafts {
  private states = new Map<string, ReviewState>();
  private listeners = new Set<() => void>();

  constructor(private store: DraftStore = drafts) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get(threadId: string, ref: string): ReviewState {
    const key = prReviewDraftKey(threadId, ref);
    let state = this.states.get(key);
    if (!state) this.states.set(key, (state = { draft: read(this.store.get(key)), busy: false, error: "" }));
    return state;
  }

  private set(threadId: string, ref: string, change: Partial<ReviewState>) {
    const key = prReviewDraftKey(threadId, ref);
    const state = { ...this.get(threadId, ref), ...change };
    this.states.set(key, state);
    if (change.draft) this.store.set(key, isEmpty(change.draft) ? "" : JSON.stringify(change.draft));
    for (const listener of this.listeners) listener();
  }

  /** Changes the draft, unless it's being posted. */
  edit(threadId: string, ref: string, change: Partial<ReviewDraft>) {
    const { draft, busy } = this.get(threadId, ref);
    if (busy) return;
    const next = { ...draft, ...change };
    // Once it's emptied, what's written next is another review.
    this.set(threadId, ref, { draft: { ...next, head: next.comments.length ? next.head : null, found: isEmpty(next) ? null : next.found }, error: "" });
  }

  add(threadId: string, ref: string, head: string, comment: DraftComment) {
    this.edit(threadId, ref, { head, comments: [...this.get(threadId, ref).draft.comments, comment] });
  }

  /** Empties the draft, forgetting earlier tries too. Returns an undo, which won't replace a review written since. */
  discard(threadId: string, ref: string): () => boolean {
    const { draft } = this.get(threadId, ref);
    this.edit(threadId, ref, EMPTY);
    return () => {
      if (!isEmpty(this.get(threadId, ref).draft)) return false;
      this.edit(threadId, ref, draft);
      return true;
    };
  }

  /**
   * Posts the draft, which is cleared once GitHub has it and kept, with the reason, if that fails. `viewed`
   * is the commit on show. Null if it wasn't posted.
   */
  async post(threadId: string, ref: string, viewed: string | null, send: NimisApi["submitPrReview"]): Promise<PostedReview | null> {
    const { draft, busy } = this.get(threadId, ref);
    const head = draft.event === "approve" ? draft.approves : (draft.head ?? viewed);
    if (busy || !head || notReady(draft, viewed)) return null;
    const review: PrReview = { event: draft.event, head, body: draft.body, comments: draft.comments.map(({ path, start, end, body }) => ({ path, start, end, body })) };
    // Saved before it's sent, so quitting meanwhile doesn't lose track of it either.
    const same = (r: PrReview) => JSON.stringify(r) === JSON.stringify(review);
    this.set(threadId, ref, { busy: true, error: "", draft: { ...draft, tried: [...draft.tried.filter((r) => !same(r)), review] } });
    try {
      const posted = await send(threadId, ref, review, draft.tried);
      if (posted.was === "older") this.set(threadId, ref, { busy: false, draft: { ...draft, tried: [], found: posted.url } });
      else this.set(threadId, ref, { busy: false, draft: EMPTY });
      return posted.was === "older" ? null : posted;
    } catch (e) {
      this.set(threadId, ref, { busy: false, error: errorText(e) });
      return null;
    }
  }
}

export const reviewDrafts = new ReviewDrafts();

export const PUSHED = "New commits were pushed to this PR. Refresh to see them first.";

/** Why the draft can't be posted yet, or null if it can. `viewed` is the commit on show, null after a push until it's refreshed. */
export function notReady(draft: ReviewDraft, viewed: string | null): string | null {
  const { event, head, approves } = draft;
  // Comments already written can still go on the commit they're for.
  if (viewed === null && (event === "approve" || head === null)) return PUSHED;
  if (event === "approve" && approves !== viewed) return "New commits were pushed since you chose Approve. Look at them, then choose it again.";
  if (event === "approve" && head !== null && head !== viewed) return `Your line comments are on an older commit (${shortCommit(head)}). Post them as a comment first, then approve.`;
  return reviewProblem(draft);
}

/**
 * The selected lines as a comment GitHub takes, or why it wouldn't: they have to be in one hunk of its
 * own diff. `viewed` is the commit on show.
 */
export function lineComment(quotes: DiffQuote[], files: FileChange[], viewed: string | null, draft: ReviewDraft): DraftComment | string {
  if (viewed === null) return PUSHED;
  if (draft.comments.length && draft.head !== viewed) return `Your other comments for GitHub are on an older commit (${shortCommit(draft.head ?? "")}). Post or discard those first.`;
  if (quotes.some((q) => q.sinceViewed)) return "These lines were removed since you viewed the file. Turn off Since viewed to comment on the PR’s own.";
  const [first, last] = [quotes[0], quotes.at(-1)];
  const file = first && files.find((f) => f.path === first.path || (first.removed && f.oldPath === first.path));
  if (!first || !last || !file) return "Select lines of one of the PR’s files.";
  const start = { side: first.removed ? ("old" as const) : ("next" as const), line: first.start };
  const end = { side: last.removed ? ("old" as const) : ("next" as const), line: last.start + last.lines.length - 1 };
  if (start.side === "next" && end.side === "old") return "Select lines on one side of the diff.";
  const within = ({ side, line }: DiffLine, hunk: DiffHunk) => line >= hunk[side][0] && line <= hunk[side][1];
  if (file.hunks && !file.hunks.some((h) => within(start, h) && within(end, h))) return "GitHub only takes comments on changed lines and the three around them, in one place at a time.";
  return { path: file.path, start, end, body: "", label: quotes.map(quoteLabel).join(", "), code: quotes.flatMap((q) => q.lines.map((l) => (q.removed ? "−" : " ") + l)).join("\n"), ...(!file.hunks && { unchecked: true }) };
}
