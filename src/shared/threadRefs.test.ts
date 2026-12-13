import { describe, expect, it } from "vitest";
import { parseSenderNote, toolThreadId, withSenderNote } from "./threadRefs";

describe("sender notes", () => {
  it("reads back the note on a message another thread sent", () => {
    const text = withSenderNote("Run the tests\n\nthen report", "abc-123");
    expect(parseSenderNote(text)).toEqual({ text: "Run the tests\n\nthen report", senderId: "abc-123" });
    expect(parseSenderNote("Just the user's own words")).toBeNull();
    // Only at the end, where nimis puts it.
    expect(parseSenderNote(`${text}\n\nmore`)).toBeNull();
  });
});

describe("toolThreadId", () => {
  it("names the thread a nimis tool acted on", () => {
    expect(toolThreadId("mcp__nimis__send_message", { threadId: "t1", text: "hi" }, "Sent.")).toBe("t1");
    expect(toolThreadId("mcp__nimis__get_thread", { threadId: "t2" }, undefined)).toBe("t2");
    // The caller's own thread.
    expect(toolThreadId("mcp__nimis__settle_thread", {}, "Settled.")).toBeNull();
    expect(toolThreadId("mcp__nimis__list_threads", {}, "[]")).toBeNull();
    expect(toolThreadId("mcp__other__send_message", { threadId: "t1" }, "")).toBeNull();
    // A call that failed or was denied may name a thread that never existed.
    expect(toolThreadId("mcp__nimis__send_message", { threadId: "typo" }, 'No thread has the id "typo".', true)).toBeNull();
  });

  it("names the thread create_thread started, once it has", () => {
    expect(toolThreadId("mcp__nimis__create_thread", { prompt: "x" }, JSON.stringify({ id: "new", title: "x" }))).toBe("new");
    expect(toolThreadId("mcp__nimis__create_thread", { prompt: "x" }, undefined)).toBeNull();
    expect(toolThreadId("mcp__nimis__create_thread", { prompt: "x" }, "No project", true)).toBeNull();
  });

  it("names the thread whose approval or question an answer was for, once it's answered", () => {
    expect(toolThreadId("mcp__nimis__answer_approval", { approvalId: "a", allow: true }, JSON.stringify({ threadId: "w", done: "Allowed its Bash call." }))).toBe("w");
    expect(toolThreadId("mcp__nimis__answer_question", { approvalId: "a", answers: {} }, JSON.stringify({ threadId: "w", done: "Answered." }))).toBe("w");
    expect(toolThreadId("mcp__nimis__answer_approval", { approvalId: "a", allow: true }, undefined)).toBeNull();
    expect(toolThreadId("mcp__nimis__answer_approval", { approvalId: "a", allow: true }, "No approval", true)).toBeNull();
  });
});
