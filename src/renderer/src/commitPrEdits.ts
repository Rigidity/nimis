import type { CommitPrDraft, CommitPrResult, NimisApi } from "@shared/types";
import { commitPrDraftKey, type DraftStore, drafts } from "./drafts";

export type CommitPrText = Pick<CommitPrDraft, "commitMessage" | "title" | "body">;

/** A commit message and PR the user has edited, with what the files held then (see CommitPrDraft.changes). */
export interface CommitPrEdit extends CommitPrText {
  asDraft: boolean;
  changes: string | null;
}

export const sameText = (a: CommitPrText, b: CommitPrText) => a.commitMessage === b.commitMessage && a.title === b.title && a.body === b.body;

/** The thread's edited commit message and PR, kept with the drafts until they're committed; null with none. */
export function keptCommitPr(threadId: string, store: DraftStore = drafts): CommitPrEdit | null {
  try {
    const { commitMessage, title, body, asDraft, changes } = JSON.parse(store.get(commitPrDraftKey(threadId)));
    if (![commitMessage, title, body].every((text) => typeof text === "string")) return null;
    return { commitMessage, title, body, asDraft: asDraft === true, changes: typeof changes === "string" ? changes : null };
  } catch {
    return null;
  }
}

/** Keeps `edit`, unless it's as `written` by the utility model: that can be written again. */
export function keepCommitPr(threadId: string, edit: CommitPrEdit, written: CommitPrText | null, store: DraftStore = drafts): void {
  store.save(commitPrDraftKey(threadId), { text: written && sameText(edit, written) ? "" : JSON.stringify(edit) });
}

/**
 * Keeps the text after an edit made it `next`. `over`: the user's own text that a stand-in is shown over
 * (see writeAgain in CommitPr.tsx), kept until they change the stand-in.
 */
export function keepTyped(threadId: string, before: CommitPrEdit, next: CommitPrEdit, written: CommitPrText | null, over: CommitPrEdit | null, store: DraftStore = drafts): void {
  // The draft checkbox isn't worth keeping by itself.
  if (written && sameText(before, written) && sameText(next, before)) return;
  if (over && written && sameText(next, written)) keepCommitPr(threadId, over, null, store);
  else keepCommitPr(threadId, next, written, store);
}

/** Whether commitAndPr failed only after it had committed (its "Committed 1a2b3c4, but…"). */
export const committedFirst = (error: string) => /\bCommitted [0-9a-f]{7}\b/.test(error.split("\n", 1)[0]);

/**
 * After such a failure: the message is used, so it isn't kept for the next commit. The PR's text is, if it
 * was edited and there's no PR yet (`hasPr`).
 */
export function dropCommitMessage(threadId: string, hasPr: boolean, written: CommitPrText | null, store: DraftStore = drafts): void {
  const kept = keptCommitPr(threadId, store);
  if (!kept) return;
  if (hasPr || (written && kept.title === written.title && kept.body === written.body)) forgetCommitPr(threadId, store);
  else keepCommitPr(threadId, { ...kept, commitMessage: "" }, null, store);
}

export function forgetCommitPr(threadId: string, store: DraftStore = drafts): void {
  store.save(commitPrDraftKey(threadId), { text: "" });
}

/** Where the thread's branch stands, and its text: what the user left, or if that's nothing, what the utility model writes now. */
export async function openCommitPr(threadId: string, api: Pick<NimisApi, "draftCommitPr"> = window.nimis, store: DraftStore = drafts): Promise<{ draft: CommitPrDraft; kept: CommitPrEdit | null }> {
  const kept = keptCommitPr(threadId, store);
  return { draft: await api.draftCommitPr(threadId, !kept), kept };
}

/** Commits, pushes and opens the PR, then forgets the text that was used. It stays if any of that fails. */
export async function submitCommitPr(threadId: string, { commitMessage, title, body, asDraft }: CommitPrEdit, api: Pick<NimisApi, "commitAndPr"> = window.nimis, store: DraftStore = drafts): Promise<CommitPrResult> {
  const sent = store.snapshot(commitPrDraftKey(threadId));
  const result = await api.commitAndPr(threadId, { commitMessage, title, body, draft: asDraft });
  // Unless it was changed meanwhile, in the dialog opened again.
  if (store.snapshot(commitPrDraftKey(threadId)) === sent) forgetCommitPr(threadId, store);
  return result;
}

/** Whether the files have changed since the text was edited, as far as git could tell. */
export const changedSince = (edit: CommitPrEdit, now: Pick<CommitPrDraft, "changes">) => !!edit.changes && !!now.changes && edit.changes !== now.changes;
