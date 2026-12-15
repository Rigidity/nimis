import { expect, it } from "vitest";
import { commitmentStale, rebaseDraft, type Note } from "./memory";

const base: Note = { category: "Commitments", text: "Fix it", projectId: "p", threadId: "t", when: "", why: "", state: "running" };
const thread = (status: "idle" | "running" | "awaiting-approval" | "error", settledAt: number | null = null) => ({ status, settledAt });

it("flags only open commitments that disagree with their thread", () => {
  expect(commitmentStale(base, thread("running"))).toBeNull();
  expect(commitmentStale(base, thread("awaiting-approval"))).toBeNull();
  expect(commitmentStale(base, thread("idle"))).toMatch(/idle, not running/);
  expect(commitmentStale(base, thread("error"))).toMatch(/in error, not running/);
  expect(commitmentStale(base, thread("running", 1))).toMatch(/settled/);
  expect(commitmentStale(base, undefined)).toMatch(/no longer exists/);
  for (const state of ["blocked", "waiting"] as const) {
    expect(commitmentStale({ ...base, state }, thread("idle"))).toBeNull();
    expect(commitmentStale({ ...base, state }, undefined)).toMatch(/no longer exists/);
  }
  expect(commitmentStale({ ...base, state: "done" }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, state: undefined }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, threadId: null }, undefined)).toBeNull();
  expect(commitmentStale({ ...base, category: "Holds" }, undefined)).toBeNull();
});

it("carries only the user's edits onto a note changed meanwhile", () => {
  const latest: Note = { ...base, state: "done", next: "PR #12 merged" };
  const rebase = (draft: Note, from: Note | null = base, to: Note | null = latest) => rebaseDraft(draft, from, to);
  // The user reworded the text; the assistant finished it meanwhile.
  expect(rebase({ ...base, text: "Fix the lexer" })).toEqual({ note: { ...latest, text: "Fix the lexer" }, conflicts: [] });
  // Both changed the state and next step: the user's values win, and the conflict is named.
  expect(rebase({ ...base, state: "blocked", next: "Waiting on CI" }))
    .toEqual({ note: { ...latest, state: "blocked", next: "Waiting on CI" }, conflicts: ["state", "next"] });
  // Moving it out of Commitments drops the state the assistant set meanwhile.
  expect(rebase({ ...base, category: "Projects", state: undefined, next: undefined }).note)
    .toEqual({ ...latest, category: "Projects", state: undefined, next: undefined });
  // The project and conversation move together: the user's new project doesn't get the assistant's new thread.
  const linked: Note = { ...base, threadId: null, projectId: "a" };
  expect(rebase({ ...linked, projectId: "b" }, linked, { ...linked, projectId: "a", threadId: "t2" }).note)
    .toMatchObject({ projectId: "b", threadId: null });
  expect(rebase(linked, linked, { ...linked, threadId: "t2" }).note).toMatchObject({ projectId: "a", threadId: "t2" });
  // New notes and deleted ones keep the draft as it is.
  expect(rebase(base, null).note).toBe(base);
  expect(rebase(base, base, null).note).toBe(base);
});
