import { expect, it } from "vitest";
import { chimesFor, openElsewhere, pinnedThread, setThreadWindows, threadWindowsState } from "./threadWindows";

it("pins a desktop window to the thread its address names, and never a page over HTTP", () => {
  expect(pinnedThread("?thread=abc", true)).toBe("abc");
  expect(pinnedThread("", true)).toBeNull();
  expect(pinnedThread("?thread=", true)).toBeNull();
  expect(pinnedThread("?thread=abc", false)).toBeNull();
});

it("hands back the same state object until the main process sends a new one", () => {
  const first = threadWindowsState();
  expect(threadWindowsState()).toBe(first);
  const next = { open: ["a"] };
  setThreadWindows(next);
  expect(threadWindowsState()).toBe(next);
  expect(threadWindowsState()).toBe(threadWindowsState());
  setThreadWindows({ open: [] });
});

it("knows which threads show in another window", () => {
  const state = { open: ["a"] };
  expect(openElsewhere(state, "a", null)).toBe(true);
  expect(openElsewhere(state, "a", "a")).toBe(false);
  expect(openElsewhere(state, "b", null)).toBe(false);
});

it("chimes once across windows: in a thread's own window while it has one, else in the main window", () => {
  const state = { open: ["a"] };
  // Thread "a" has its own window: that window chimes, the main window doesn't.
  expect(chimesFor("a", false, state, null)).toBe(false);
  expect(chimesFor("a", false, state, "a")).toBe(true);
  // Other threads (and paired ones) chime in the main window only.
  expect(chimesFor("b", false, state, null)).toBe(true);
  expect(chimesFor("b", false, state, "a")).toBe(false);
  expect(chimesFor("paired/t/b", false, state, "a")).toBe(false);
  // Never for the thread in front of the user.
  expect(chimesFor("a", true, state, "a")).toBe(false);
  expect(chimesFor("b", true, state, null)).toBe(false);
});
