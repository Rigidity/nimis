import { expect, it } from "vitest";
import type { DesktopDirectory } from "@shared/desktop";
import { afterDeletion, projectBeside, reopened, START } from "./startView";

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
  expect(afterDeletion({ kind: "peer", trustId: "t", id: "a", from: "dashboard" })).toEqual({ kind: "dashboard" });
  expect(afterDeletion({ kind: "thread", threadId: "a" })).toEqual({ kind: "empty" });
  expect(afterDeletion({ kind: "project-settings", projectId: "p" })).toEqual({ kind: "empty" });
});

it("starts the next thread on the linked computer whose page is open, where one can be", () => {
  const directory = { control: true, threads: [{ id: "a", projectId: "p" }, { id: "b", projectId: "home" }], projects: [{ id: "p" }, { id: "home", assistant: true }] } as unknown as DesktopDirectory;
  expect(projectBeside({ id: "a" }, directory)).toBe("p");
  expect(projectBeside({ id: "p", create: true }, directory)).toBe("p");
  expect(projectBeside({ id: "b" }, directory)).toBeUndefined();
  expect(projectBeside({ id: "gone" }, directory)).toBeUndefined();
  expect(projectBeside({ id: "a" }, { ...directory, control: false })).toBeUndefined();
});
