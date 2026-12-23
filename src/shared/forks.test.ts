import { describe, expect, it } from "vitest";
import { forkPoints } from "./forks";
import type { StoredEvent, ThreadEvent } from "./types";
import { fromSdk } from "../test/sdkEvents";

const events = (...list: ThreadEvent[]): StoredEvent[] => list.map((event, i) => ({ seq: i + 1, threadId: "t", at: i, event }));
const user = (text: string): ThreadEvent => ({ kind: "user", text, uuid: `u-${text}` });
const assistant = (uuid: string, content: unknown[], parent: string | null = null): ThreadEvent =>
  fromSdk({ type: "assistant", uuid, session_id: "s", parent_tool_use_id: parent, message: { content } });
const text = (t: string) => ({ type: "text", text: t });
const toolUse = { type: "tool_use", id: "toolu_1", name: "Bash", input: {} };
const result = (ok = true): ThreadEvent => (fromSdk({ type: "result", subtype: ok ? "success" : "error_during_execution", is_error: !ok }));

describe("forkPoints", () => {
  it("matches only the final Codex answer to its successful turn, never guessing missing ids", () => {
    const reply = { kind: "reply", phase: "final_answer", id: "m", sessionId: "s", codexTurnId: "turn", blocks: [{ type: "text", text: "done" }] } satisfies ThreadEvent;
    const comment = { ...reply, phase: "commentary" };
    const end = { kind: "turn-end", ok: true, codexTurnId: "turn", durationMs: 0, turns: 1, sessionCostUsd: null } satisfies ThreadEvent;
    const points = (...list: ThreadEvent[]) => forkPoints(events(...list), "codex");
    expect(points(comment, comment, reply, end)).toEqual([{ seq: 3, resultSeq: 4, uuid: "m", sessionId: "s", codexTurnId: "turn" }]);
    expect(points(comment, comment, end)).toEqual([]);
    expect(points(reply, result())).toEqual([]);
    expect(points({ ...reply, codexTurnId: undefined }, end)).toEqual([]);
    expect(points(reply, { ...end, codexTurnId: "another" })).toEqual([]);
    expect(points(reply, { kind: "interrupted" }, end)).toEqual([]);
    expect(points(reply, { ...end, ok: false })).toEqual([]);
    expect(points(reply)).toEqual([]);
  });

  it("is never a reply from before an import", () => {
    const list = events({ kind: "imported", message: { kind: "user", text: "a" } }, { kind: "imported", message: { kind: "reply", blocks: [{ type: "text", text: "b" }] } }, { kind: "import-end", provider: "claude" },
      user("c"), assistant("r", [text("d")]), result());
    expect(forkPoints(list)).toMatchObject([{ seq: 5, uuid: "r" }]);
  });

  it("is the last reply of each turn that finished", () => {
    const points = forkPoints(
      events(
        user("one"),
        assistant("a1", [text("Looking.")]),
        assistant("a2", [toolUse]),
        fromSdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1" }] } }),
        assistant("a3", [{ type: "thinking", thinking: "hm" }]),
        assistant("a4", [text("Done.")]),
        assistant("a5", [{ type: "thinking", thinking: "after" }]),
        result(),
        user("two"),
        assistant("b1", [text("Again.")]),
        result(),
      ),
    );
    expect(points).toEqual([
      { seq: 6, uuid: "a4", sessionId: "s", resultSeq: 8 },
      { seq: 10, uuid: "b1", sessionId: "s", resultSeq: 11 },
    ]);
  });

  it("is only the current provider's replies, and the old one's again if the thread went back to it", () => {
    const turn = (id: string) => [user(id), assistant(id, [text("Done.")]), result()];
    const moved = (resumed?: true): ThreadEvent => ({ kind: "provider-switched", from: { provider: "claude", model: null }, provider: "claude", model: null, ...(resumed && { resumed }) });
    const ids = (...list: ThreadEvent[]) => forkPoints(events(...list)).map((p) => p.uuid);
    expect(ids(...turn("a"), moved())).toEqual([]);
    expect(ids(...turn("a"), moved(), ...turn("b"))).toEqual(["b"]);
    expect(ids(...turn("a"), moved(), user("b"), moved(true), ...turn("c"))).toEqual(["a", "c"]);
  });

  it("leaves out turns that failed, were stopped or cut off, or ended on a tool call", () => {
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), result(false)))).toEqual([]);
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), { kind: "interrupted" }, result(false)))).toEqual([]);
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), { kind: "error", text: "quit" }))).toEqual([]);
    expect(forkPoints(events(user("a"), assistant("x", [text("hi"), toolUse]), result()))).toEqual([]);
    // A reply from before a restart isn't the end of the turn that was resumed.
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), { kind: "resumed", covers: [] }, result()))).toEqual([]);
    // Nor one from before a message steered into the turn.
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), user("b"), result()))).toEqual([]);
  });

  it("ignores sub-agents' messages", () => {
    const points = forkPoints(events(user("a"), assistant("x", [text("hi")]), assistant("sub", [text("report")], "toolu_9"), result()));
    expect(points.map((p) => p.uuid)).toEqual(["x"]);
    // A sub-agent's result doesn't end the thread's turn.
    expect(forkPoints(events(user("a"), assistant("x", [text("hi")]), fromSdk({ type: "result", subtype: "success", parent_tool_use_id: "toolu_9" })))).toEqual([]);
  });
});
