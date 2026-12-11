import { describe, expect, it } from "vitest";
import type { SearchResult, Thread } from "@shared/types";
import { liveResults, resultMessage, threadState } from "./searchView";

const result = (patch: Partial<SearchResult> = {}): SearchResult => ({
  threadId: "a",
  title: false,
  links: [],
  hits: [{ seq: 7, at: 1, from: "user", snippet: [] }, { seq: 3, at: 1, from: "assistant", snippet: [] }],
  hitCount: 2,
  ...patch,
});

describe("searchView", () => {
  it("names where a thread sits", () => {
    expect(threadState({ settledAt: null, snoozedUntil: null })).toBe("open");
    expect(threadState({ settledAt: null, snoozedUntil: 5 })).toBe("snoozed");
    expect(threadState({ settledAt: 5, snoozedUntil: 5 })).toBe("settled");
  });

  it("opens a result at its best message, unless the thread itself matched", () => {
    expect(resultMessage(result())).toBe(7);
    expect(resultMessage(result({ title: true }))).toBeNull();
    expect(resultMessage(result({ links: ["#1"] }))).toBeNull();
    expect(resultMessage(result({ hits: [] , hitCount: 0, title: true }))).toBeNull();
  });

  it("drops results whose thread has gone", () => {
    const thread = { id: "b" } as Thread;
    expect(liveResults([result(), result({ threadId: "b" })], [thread])).toEqual([{ result: result({ threadId: "b" }), thread }]);
  });
});
