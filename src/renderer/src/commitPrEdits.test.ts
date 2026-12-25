import type { CommitPrDraft, CommitPrResult } from "@shared/types";
import { expect, it, vi } from "vitest";
import { changedSince, committedFirst, dropCommitMessage, forgetCommitPr, keepCommitPr, keepTyped, keptCommitPr, openCommitPr, submitCommitPr } from "./commitPrEdits";
import { commitPrDraftKey, DraftStore } from "./drafts";

const store = () => new DraftStore(() => undefined);
const written = { commitMessage: "Add a", title: "Add a", body: "Adds it." };
const edit = { ...written, title: "Add the first letter", asDraft: true, changes: "tree1" };

it("keeps an edited commit message and PR for its thread until they're used", () => {
  const s = store();
  expect(keptCommitPr("t", s)).toBeNull();
  keepCommitPr("t", edit, written, s);
  expect(keptCommitPr("t", s)).toEqual(edit);
  expect(keptCommitPr("t2", s)).toBeNull();
  forgetCommitPr("t", s);
  expect(keptCommitPr("t", s)).toBeNull();
});

it("doesn't keep text nobody edited, or edited back to what was written", () => {
  const s = store();
  keepCommitPr("t", { ...written, asDraft: true, changes: "tree1" }, written, s);
  expect(keptCommitPr("t", s)).toBeNull();
  keepCommitPr("t", edit, written, s);
  keepCommitPr("t", { ...edit, ...written }, written, s);
  expect(keptCommitPr("t", s)).toBeNull();
});

it("keeps text the user cleared, and any change to text from last time", () => {
  const s = store();
  keepCommitPr("t", { ...edit, body: "" }, written, s);
  expect(keptCommitPr("t", s)?.body).toBe("");
  keepCommitPr("t", { ...edit, ...written }, null, s);
  expect(keptCommitPr("t", s)).toMatchObject(written);
});

it("goes with its thread, and ignores what it can't read", () => {
  const s = store();
  keepCommitPr("t", edit, written, s);
  s.discardThread("t");
  expect(keptCommitPr("t", s)).toBeNull();
  for (const text of ["not json", "null", '{"title":"only"}']) {
    s.save(commitPrDraftKey("t"), { text });
    expect(keptCommitPr("t", s)).toBeNull();
  }
});

it("says the files have changed only when git could tell both times", () => {
  expect(changedSince(edit, { changes: "tree2" })).toBe(true);
  expect(changedSince(edit, { changes: "tree1" })).toBe(false);
  expect(changedSince(edit, { changes: null })).toBe(false);
  expect(changedSince({ ...edit, changes: null }, { changes: "tree1" })).toBe(false);
});

it("asks the utility model to write only when no edited text is kept", async () => {
  const s = store();
  const draft = { ...written, branch: "b", changes: "tree1" } as CommitPrDraft;
  const api = { draftCommitPr: vi.fn(async () => draft) };
  expect(await openCommitPr("t", api, s)).toEqual({ draft, kept: null });
  expect(api.draftCommitPr).toHaveBeenLastCalledWith("t", true);
  keepCommitPr("t", edit, written, s);
  expect(await openCommitPr("t", api, s)).toEqual({ draft, kept: edit });
  expect(api.draftCommitPr).toHaveBeenLastCalledWith("t", false);
});

it("forgets the text once it's committed and the PR is open, and not when that fails or it changed meanwhile", async () => {
  const s = store();
  const result = { pr: { number: 1, url: "", created: true } } as CommitPrResult;
  const api = { commitAndPr: vi.fn(async (): Promise<CommitPrResult> => { throw new Error("rejected"); }) };
  keepCommitPr("t", edit, written, s);
  await expect(submitCommitPr("t", edit, api, s)).rejects.toThrow("rejected");
  expect(keptCommitPr("t", s)).toEqual(edit);

  const later = { ...edit, body: "More." };
  api.commitAndPr.mockImplementationOnce(async () => { keepCommitPr("t", later, written, s); return result; });
  await submitCommitPr("t", edit, api, s);
  expect(keptCommitPr("t", s)).toEqual(later);

  api.commitAndPr.mockResolvedValueOnce(result);
  expect(await submitCommitPr("t", later, api, s)).toBe(result);
  expect(api.commitAndPr).toHaveBeenLastCalledWith("t", { commitMessage: "Add a", title: edit.title, body: "More.", draft: true });
  expect(keptCommitPr("t", s)).toBeNull();
});

it("keeps the user's text under a stand-in until they change that, and again once it's changed back", () => {
  const s = store();
  const standIn = { ...edit, ...written };
  keepCommitPr("t", edit, null, s);
  keepTyped("t", standIn, { ...standIn, asDraft: false }, written, edit, s);
  expect(keptCommitPr("t", s)).toEqual(edit);
  const typed = { ...standIn, title: "Add a!" };
  keepTyped("t", standIn, typed, written, edit, s);
  expect(keptCommitPr("t", s)).toEqual(typed);
  keepTyped("t", typed, standIn, written, edit, s);
  expect(keptCommitPr("t", s)).toEqual(edit);
});

it("keeps the draft checkbox with text the user changed, and not by itself", () => {
  const s = store();
  const shown = { ...edit, ...written };
  keepTyped("t", shown, { ...shown, asDraft: false }, written, null, s);
  expect(keptCommitPr("t", s)).toBeNull();
  keepTyped("t", edit, { ...edit, asDraft: false }, written, null, s);
  expect(keptCommitPr("t", s)).toEqual({ ...edit, asDraft: false });
  keepTyped("t", edit, shown, written, null, s);
  expect(keptCommitPr("t", s)).toBeNull();
});

it("doesn't keep a message that was committed, only a PR's text that was edited and is still to be used", () => {
  const s = store();
  dropCommitMessage("t", false, written, s);
  expect(keptCommitPr("t", s)).toBeNull();
  keepCommitPr("t", edit, written, s);
  dropCommitMessage("t", false, written, s);
  expect(keptCommitPr("t", s)).toEqual({ ...edit, commitMessage: "" });
  // From last time, so it was edited then.
  dropCommitMessage("t", false, null, s);
  expect(keptCommitPr("t", s)).toEqual({ ...edit, commitMessage: "" });
  dropCommitMessage("t", true, null, s);
  expect(keptCommitPr("t", s)).toBeNull();
  keepCommitPr("t", { ...edit, ...written, commitMessage: "Mine" }, written, s);
  dropCommitMessage("t", false, written, s);
  expect(keptCommitPr("t", s)).toBeNull();
});

it("tells a failure after the commit from one before it", () => {
  expect(committedFirst("Committed 1fc1efc, but pushing b failed.\nrejected")).toBe(true);
  expect(committedFirst("CommitPrError: Committed 1fc1efc and pushed b, but opening its PR failed.")).toBe(true);
  expect(committedFirst("The commit failed.\nCommitted 1fc1efc")).toBe(false);
  expect(committedFirst("Pushing b failed.")).toBe(false);
});
