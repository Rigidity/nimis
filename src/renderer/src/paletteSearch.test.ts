import { describe, expect, it } from "vitest";
import type { Thread } from "@shared/types";
import { rankBy, rankThreads } from "./paletteSearch";

describe("rankBy", () => {
  const items = ["Settings", "Stop", "Settle thread", "Snooze"];
  const text = (s: string) => ({ text: s });

  it("keeps every item in order with no query", () => {
    expect(rankBy(items, "", text)).toEqual(items);
    expect(rankBy(items, "  ", text)).toEqual(items);
  });

  it("keeps the matches, best first, ignoring case and matching letters spread out", () => {
    expect(rankBy(items, "SETT", text)).toEqual(["Settings", "Settle thread"]);
    expect(rankBy(items, "sttl", text)).toEqual(["Settle thread"]);
    expect(rankBy(items, "xq", text)).toEqual([]);
  });

  it("puts a match at the start of a word above one spread through the text", () => {
    expect(rankBy(["Fix the flaky test", "Flaky"], "flaky", text)).toEqual(["Flaky", "Fix the flaky test"]);
    expect(rankBy(["after", "Fix test"], "ft", text)[0]).toBe("Fix test");
  });

  it("matches an item's keywords too", () => {
    expect(rankBy(["Settle"], "done", (s) => ({ text: s, keywords: ["done", "finish"] }))).toEqual(["Settle"]);
  });
});

function thread(id: string, title: string, patch: Partial<Thread> = {}): Thread {
  return { id, title, projectId: "p", settledAt: null, snoozedUntil: null, updatedAt: 0, ...patch } as Thread;
}

describe("rankThreads", () => {
  const threads = [
    thread("a", "Fix the login bug", { updatedAt: 1 }),
    thread("b", "Login page polish", { updatedAt: 3, settledAt: 5 }),
    thread("c", "Add dark mode", { updatedAt: 2 }),
    thread("d", "Login rate limit", { updatedAt: 4, snoozedUntil: 10 }),
    thread("e", "Login redirect", { updatedAt: 0 }),
  ];
  const ids = (g: Record<string, Thread[]>) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.map((t) => t.id)]));

  it("groups open, snoozed and settled threads, most recently updated first, with no query", () => {
    expect(ids(rankThreads(threads, "", () => "demo"))).toEqual({ open: ["c", "a", "e"], snoozed: ["d"], settled: ["b"] });
  });

  it("keeps only matches, best first within each group, and settled ones last however well they match", () => {
    expect(ids(rankThreads(threads, "login", () => "demo"))).toEqual({ open: ["e", "a"], snoozed: ["d"], settled: ["b"] });
  });

  it("matches the project's name along with the title", () => {
    expect(ids(rankThreads(threads, "web", (p) => (p === "p" ? "web" : "")))).toEqual({ open: ["c", "a", "e"], snoozed: ["d"], settled: ["b"] });
    expect(ids(rankThreads(threads, "dark", (p) => (p === "p" ? "web" : "")))).toEqual({ open: ["c"], snoozed: [], settled: [] });
  });
});
