import type { CommitPrDraft } from "@shared/types";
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

export function forgetCommitPr(threadId: string, store: DraftStore = drafts): void {
  store.save(commitPrDraftKey(threadId), { text: "" });
}

/** Whether the files have changed since the text was edited, as far as git could tell. */
export const changedSince = (edit: CommitPrEdit, now: Pick<CommitPrDraft, "changes">) => !!edit.changes && !!now.changes && edit.changes !== now.changes;
