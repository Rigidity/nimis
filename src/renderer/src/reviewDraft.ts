// The user's review of a PR while they write it: kept out of the Changes panel, which closes when they
// go to the chat, and saved like the composers' drafts, so neither a failed post nor a restart loses it.
// No React, so it can be tested on its own; PrReview.tsx renders it.

import type { LineComment, PostedReview, PrReview, ReviewEvent } from "@shared/prActions";
import { shortCommit } from "@shared/prActions";
import type { FileChange } from "@shared/types";
import { type DiffQuote, quoteLabel } from "./diffQuotes";
import { drafts, type DraftStore, prReviewDraftKey } from "./drafts";
import { errorText } from "./errors";

export interface DraftComment extends LineComment {
  /** "src/a.ts:3-5", and the lines themselves, to show with it. */
  label: string;
  code: string;
}

export interface ReviewDraft {
  event: ReviewEvent;
  body: string;
  /** The commit the comments' lines are numbered in; null without any. */
  head: string | null;
  comments: DraftComment[];
}

interface ReviewState {
  draft: ReviewDraft;
  busy: boolean;
  error: string;
}

const EMPTY: ReviewDraft = { event: "comment", body: "", head: null, comments: [] };
const isEmpty = (d: ReviewDraft) => d.event === "comment" && !d.body && !d.comments.length;

function read(raw: string): ReviewDraft {
  try {
    const d = JSON.parse(raw) as ReviewDraft;
    if (["comment", "approve", "request-changes"].includes(d.event) && typeof d.body === "string" && Array.isArray(d.comments)) return d;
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
    this.set(threadId, ref, { draft: next.comments.length ? next : { ...next, head: null }, error: "" });
  }

  add(threadId: string, ref: string, head: string, comment: DraftComment) {
    this.edit(threadId, ref, { head, comments: [...this.get(threadId, ref).draft.comments, comment] });
  }

  /** Posts the draft, which is cleared once GitHub has it and kept, with the reason, if that fails. `viewed` is the commit on show. */
  async post(threadId: string, ref: string, viewed: string, send: (review: PrReview) => Promise<PostedReview>): Promise<PostedReview | null> {
    const { draft, busy } = this.get(threadId, ref);
    if (busy) return null;
    this.set(threadId, ref, { busy: true, error: "" });
    try {
      const comments = draft.comments.map(({ path, start, end, body }) => ({ path, start, end, body }));
      const posted = await send({ event: draft.event, head: draft.head ?? viewed, body: draft.body, comments });
      this.set(threadId, ref, { busy: false, draft: EMPTY });
      return posted;
    } catch (e) {
      this.set(threadId, ref, { busy: false, error: errorText(e) });
      return null;
    }
  }
}

export const reviewDrafts = new ReviewDrafts();

/** Why the draft can't be posted yet, or null if it can. `viewed` is the commit on show, `own` whether the user opened the PR. */
export function notReady({ event, body, head, comments }: ReviewDraft, viewed: string, own: boolean): string | null {
  if (own && event !== "comment") return "GitHub doesn’t let you approve or request changes on your own PR.";
  if (comments.some((c) => !c.body.trim())) return "Write something in every comment, or discard it.";
  if (event === "request-changes" && !body.trim()) return "Say what should change in the summary.";
  if (event === "comment" && !body.trim() && !comments.length) return "Write a summary, or select lines in the diff to comment on.";
  if (event === "approve" && head !== null && head !== viewed) return `Your line comments are on an older commit (${shortCommit(head)}). Post them as a comment first, then approve.`;
  return null;
}

/**
 * The selected lines as a comment GitHub takes, or why it wouldn't: they have to be in one hunk of its
 * own diff. `viewed` is the commit on show.
 */
export function lineComment(quotes: DiffQuote[], files: FileChange[], viewed: string, draft: ReviewDraft): DraftComment | string {
  if (draft.comments.length && draft.head !== viewed) return `Your other comments for GitHub are on an older commit (${shortCommit(draft.head ?? "")}). Post or discard those first.`;
  if (quotes.some((q) => q.sinceViewed)) return "These lines were removed since you viewed the file. Turn off Since viewed to comment on the PR’s own.";
  const [first, last] = [quotes[0], quotes.at(-1)];
  const file = first && files.find((f) => f.path === first.path || (first.removed && f.oldPath === first.path));
  if (!first || !last || !file) return "Select lines of one of the PR’s files.";
  const start = { side: first.removed ? ("old" as const) : ("next" as const), line: first.start };
  const end = { side: last.removed ? ("old" as const) : ("next" as const), line: last.start + last.lines.length - 1 };
  if (start.side === "next" && end.side === "old") return "Select lines on one side of the diff.";
  const within = ({ side, line }: LineComment["start"], hunk: NonNullable<FileChange["hunks"]>[number]) => line >= hunk[side][0] && line <= hunk[side][1];
  if (file.hunks && !file.hunks.some((h) => within(start, h) && within(end, h))) return "GitHub only takes comments on changed lines and the three around them, in one place at a time.";
  return { path: file.path, start, end, body: "", label: quotes.map(quoteLabel).join(", "), code: quotes.flatMap((q) => q.lines.map((l) => (q.removed ? "−" : " ") + l)).join("\n") };
}
