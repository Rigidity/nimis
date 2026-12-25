import { describe, expect, it, vi } from "vitest";
import { conversationReadings, followThread } from "./conversation";

/** The page a reading is from, as the Mac tells (readingPage in src/main/readAloud.ts). */
const readingPage = (reading: string) => reading.slice(0, reading.indexOf("/"));

describe("conversationReadings", () => {
  it("numbers each conversation's readings under the page, so a new one replaces what an old one left", () => {
    const next = conversationReadings("conversation-abc");
    const first = next();
    const second = next();
    expect(first("1-0")).toBe("conversation-abc/1-1-0");
    expect(second("1-0")).not.toBe(first("1-0"));
    // The same page, so the Mac lets one replace the other (not another page's, such as Read aloud's player).
    expect(readingPage(second("1-0"))).toBe(readingPage(first("1-0")));
    expect(readingPage(conversationReadings("conversation-xyz")()("1-0"))).not.toBe(readingPage(first("1-0")));
  });
});

it("tells the conversation its own thread's text, and whether quiet hours hold it", () => {
  const c = { onPartial: vi.fn(), onEvent: vi.fn(), missed: vi.fn() };
  followThread(c, "t", { type: "thread-partial", threadId: "t", text: "CI is", quiet: true });
  followThread(c, "t", { type: "thread-partial", threadId: "other", text: "No" });
  const event = { kind: "reply" as const, blocks: [], quiet: true as const };
  followThread(c, "t", { type: "thread-event", event: { threadId: "t", seq: 4, at: 1, event } });
  followThread(c, "t", { type: "thread-event", event: { threadId: "other", seq: 5, at: 1, event } });
  expect(c.onPartial.mock.calls).toEqual([["CI is", true]]);
  expect(c.onEvent.mock.calls).toEqual([[event, 4]]);
  expect(c.missed).not.toHaveBeenCalled();
  followThread(c, "t", { type: "resync" });
  expect(c.missed).toHaveBeenCalledOnce();
});
