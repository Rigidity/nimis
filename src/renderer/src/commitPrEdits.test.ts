import { expect, it } from "vitest";
import { changedSince, forgetCommitPr, keepCommitPr, keptCommitPr } from "./commitPrEdits";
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
