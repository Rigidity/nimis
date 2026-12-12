import { describe, expect, it } from "vitest";
import type { ForkOrigin, StoredEvent, Thread } from "@shared/types";
import { forkAnchors, forksByReply, replyText, threadFamily } from "./forkView";
import { fromSdk } from "../../test/sdkEvents";

const origin = (threadId: string, seq: number): ForkOrigin => ({ threadId, seq, sessionId: "s", messageUuid: "m", commit: "c", cwds: ["/p"] });
const thread = (id: string, createdAt: number, forkedFrom: ForkOrigin | null = null) => ({ id, title: `T ${id}`, createdAt, forkedFrom }) as Thread;

describe("threadFamily", () => {
  it("names a fork's parent and the reply, and a thread's forks, oldest first", () => {
    const parent = thread("p", 0);
    const later = thread("b", 20, origin("p", 9));
    const earlier = thread("a", 10, origin("p", 4));
    const threads = [parent, later, earlier, thread("x", 5)];
    expect(threadFamily(threads, parent)).toEqual({
      parent: null,
      forks: [
        { id: "a", title: "T a", seq: 4 },
        { id: "b", title: "T b", seq: 9 },
      ],
    });
    expect(threadFamily(threads, earlier)).toEqual({ parent: { id: "p", title: "T p", seq: 4 }, forks: [] });
  });

  it("says a fork's parent was deleted", () => {
    const orphan = thread("a", 0, origin("gone", 3));
    expect(threadFamily([orphan], orphan).parent).toBe("deleted");
  });
});

describe("forksByReply", () => {
  it("groups forks by the reply they were forked after", () => {
    const forks = [
      { id: "a", title: "A", seq: 4 },
      { id: "b", title: "B", seq: 9 },
      { id: "c", title: "C", seq: 4 },
    ];
    expect([...forksByReply(forks)]).toEqual([
      [4, [forks[0], forks[2]]],
      [9, [forks[1]]],
    ]);
  });
});

describe("forkAnchors", () => {
  it("is the last text row of each reply a fork can start from", () => {
    const items = [
      { kind: "user", key: "1" },
      { kind: "assistant-text", key: "2.1" },
      { kind: "assistant-text", key: "2.3" },
      { kind: "tools", key: "3.0" },
      { kind: "assistant-text", key: "4.0" },
      { kind: "assistant-text", key: "5.0" },
    ];
    expect([...forkAnchors(items, new Set([2, 5]))]).toEqual([
      ["2.3", 2],
      ["5.0", 5],
    ]);
    expect(forkAnchors(items, new Set())).toEqual(new Map());
  });
});

describe("replyText", () => {
  it("is the text of the reply at that seq", () => {
    const events: StoredEvent[] = [
      { seq: 1, threadId: "t", at: 0, event: { kind: "user", text: "hi" } },
      { seq: 2, threadId: "t", at: 0, event: fromSdk({ type: "assistant", message: { content: [{ type: "thinking" }, { type: "text", text: "One." }, { type: "text", text: "Two." }] } }) },
    ];
    expect(replyText(events, 2)).toBe("One.\n\nTwo.");
    expect(replyText(events, 1)).toBeNull();
    expect(replyText(events, 3)).toBeNull();
  });
});
