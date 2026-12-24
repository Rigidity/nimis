import { expect, it } from "vitest";
import { afterDeletion, reopened, START } from "./startView";

it("opens on the dashboard", () => {
  expect(START).toEqual({ kind: "dashboard" });
});

it("brings back the open thread after a reload, once it has loaded", () => {
  expect(reopened(START, "a", [], false)).toEqual({ view: START, reopen: "a" });
  expect(reopened(START, "a", [{ id: "a" }], false)).toEqual({ view: { kind: "thread", threadId: "a" }, reopen: null });
  // It was deleted meanwhile.
  expect(reopened(START, "a", [{ id: "b" }], true)).toEqual({ view: START, reopen: null });
});

it("doesn't take the user from where they went meanwhile, the dashboard included", () => {
  for (const view of [{ kind: "settings" }, { kind: "dashboard", visit: 1 }] as const) {
    expect(reopened(view, "a", [{ id: "a" }], true)).toEqual({ view, reopen: null });
  }
});

it("goes back to the dashboard from a deleted thread that was opened there", () => {
  expect(afterDeletion({ kind: "thread", threadId: "a", from: "dashboard" })).toEqual({ kind: "dashboard" });
  expect(afterDeletion({ kind: "thread", threadId: "a" })).toEqual({ kind: "empty" });
  expect(afterDeletion({ kind: "project-settings", projectId: "p" })).toEqual({ kind: "empty" });
});
