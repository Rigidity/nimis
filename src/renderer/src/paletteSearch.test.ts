import { describe, expect, it } from "vitest";
import type { Thread } from "@shared/types";
import { fuzzyScore, rankBy, rankThreads } from "./paletteSearch";

describe("fuzzyScore", () => {
  it("matches everything with an empty query", () => {
    expect(fuzzyScore("", "Anything")).toBe(0);
    expect(fuzzyScore("  ", "Anything")).toBe(0);
  });

  it("ignores case, and matches letters in order with gaps", () => {
    expect(fuzzyScore("SETT", "Settings")).not.toBeNull();
    expect(fuzzyScore("fxtst", "Fix the flaky test")).not.toBeNull();
    expect(fuzzyScore("tsf", "Fix the flaky test")).toBeNull();
    expect(fuzzyScore("zzz", "Settings")).toBeNull();
  });

  it("ranks a whole piece over spread-out letters, a word start over mid-word, and earlier over later", () => {
    const piece = fuzzyScore("flaky", "Fix the flaky test")!;
    const spread = fuzzyScore("fxtst", "Fix the flaky test")!;
    expect(piece).toBeGreaterThan(spread);
    expect(fuzzyScore("set", "Settings")!).toBeGreaterThan(fuzzyScore("set", "Reset")!);
    // "Reset settings" has "set" mid-word first, then starting a word: the word start counts.
    expect(fuzzyScore("set", "Reset settings")!).toBeGreaterThan(fuzzyScore("set", "Reset")!);
    expect(fuzzyScore("test", "Test the fix")!).toBeGreaterThan(fuzzyScore("test", "Fix the test")!);
  });

  it("prefers letters that start words when spread out", () => {
    expect(fuzzyScore("ft", "Fix test")!).toBeGreaterThan(fuzzyScore("ft", "fruit")!);
  });
});

describe("rankBy", () => {
  const items = ["Settings", "Stop", "Settle thread", "Snooze"];
  it("keeps every item in order with no query", () => {
    expect(rankBy(items, "", (s) => [s])).toEqual(items);
  });
  it("keeps the matches, best first, ties in their own order", () => {
    expect(rankBy(items, "sett", (s) => [s])).toEqual(["Settings", "Settle thread"]);
    expect(rankBy(items, "zz", (s) => [s])).toEqual([]);
  });
  it("matches on any of an item's texts", () => {
    expect(rankBy(["Settle"], "done", (s) => [s, "done finished"])).toEqual(["Settle"]);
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

  it("keeps only matches, best first within each group", () => {
    expect(ids(rankThreads(threads, "login", () => "demo"))).toEqual({ open: ["e", "a"], snoozed: ["d"], settled: ["b"] });
  });

  it("matches the project's name along with the title", () => {
    expect(ids(rankThreads(threads, "web dark", (p) => (p === "p" ? "web" : "")))).toEqual({ open: ["c"], snoozed: [], settled: [] });
  });
});
