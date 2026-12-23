import { describe, expect, it } from "vitest";
import { forkPoints } from "./forks";
import { liveEvents, rollbackPoints, stuckRollback, undoableRollback, undoneRanges } from "./rollback";
import type { StoredEvent, ThreadEvent } from "./types";

const events = (...list: ThreadEvent[]): StoredEvent[] => list.map((event, i) => ({ seq: i + 1, threadId: "t", at: i, event }));
/** A turn that finished, as three events. */
const turn = (id: string): ThreadEvent[] => [
  { kind: "user", text: id, uuid: `u-${id}` },
  { kind: "reply", id, sessionId: "s", blocks: [{ type: "text", text: "Done." }] },
  { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null },
];
const back = (to: number, over: Partial<Extract<ThreadEvent, { kind: "rolled-back" }>> = {}): ThreadEvent => ({ kind: "rolled-back", to, prompt: null, ...over });
const live = (list: StoredEvent[]) => liveEvents(list).map((e) => e.seq);
const ids = (list: { uuid: string }[]) => list.map((p) => p.uuid);

describe("undone events", () => {
  it("are those between a rollback and the turn it went back to", () => {
    const list = events(...turn("a"), ...turn("b"), back(3), ...turn("c"));
    expect(live(list)).toEqual([1, 2, 3, 7, 8, 9, 10]);
    expect(liveEvents(events(...turn("a")))).toHaveLength(3);
  });

  it("count again once the rollback was undone, or a later one went forward", () => {
    // b, back to a, undone: only the rollback itself is gone.
    expect(live(events(...turn("a"), ...turn("b"), back(3), back(6, { undo: true })))).toEqual([1, 2, 3, 4, 5, 6, 8]);
    // Back to a, then forward to b.
    expect(live(events(...turn("a"), ...turn("b"), ...turn("c"), back(3), back(6)))).toEqual([1, 2, 3, 4, 5, 6, 11]);
    // Two that both stand.
    expect(undoneRanges([{ seq: 10, to: 3 }, { seq: 20, to: 13 }])).toEqual([{ after: 13, before: 20 }, { after: 3, before: 10 }]);
  });

  it("aren't any for one that only changed files", () => {
    expect(live(events(...turn("a"), ...turn("b"), back(6, { cutShort: "Failed." })))).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("rollbackPoints", () => {
  it("are the finished turns, less the one the conversation is at", () => {
    expect(ids(rollbackPoints(events(...turn("a"), ...turn("b")), "claude"))).toEqual(["a"]);
    // A turn that failed since makes the last finished one somewhere to go back to.
    expect(ids(rollbackPoints(events(...turn("a"), { kind: "user", text: "b" }, { kind: "interrupted" }), "claude"))).toEqual(["a"]);
    // Neither does a notice, but a switch means a new session, so the last turn's is one to go back to.
    expect(ids(rollbackPoints(events(...turn("a"), { kind: "error", text: "A notice." }), "claude"))).toEqual([]);
    expect(ids(rollbackPoints(events(...turn("a"), { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: null }), "codex"))).toEqual(["a"]);
    // At a now, so b, which was undone, is.
    expect(ids(rollbackPoints(events(...turn("a"), ...turn("b"), back(3)), "claude"))).toEqual(["b"]);
    expect(ids(rollbackPoints(events(...turn("a"), ...turn("b"), back(3), back(6, { undo: true })), "claude"))).toEqual(["a"]);
  });

  it("include those from before a provider switch, with the provider that ran each", () => {
    const list = events(...turn("a"), { kind: "provider-switched", from: { provider: "codex", model: null }, provider: "claude", model: null }, ...turn("b"),
      back(3, { from: { provider: "claude", model: null }, provider: "codex", model: null }), { kind: "user", text: "c" });
    expect(rollbackPoints(list, "codex").map((p) => [p.uuid, p.provider])).toEqual([["b", "claude"]]);
    const codex = events({ kind: "user", text: "a" }, { kind: "reply", id: "a", sessionId: "s", codexTurnId: "t1", phase: "final_answer", blocks: [{ type: "text", text: "Done." }] },
      { kind: "turn-end", ok: true, codexTurnId: "t1", durationMs: 0, turns: 1, sessionCostUsd: null }, ...list.slice(3).map((e) => e.event));
    expect(rollbackPoints(codex, "codex").map((p) => [p.uuid, p.provider])).toEqual([["a", "codex"], ["b", "claude"]]);
  });
});

it("forks start only from turns that still count", () => {
  const moved: ThreadEvent = { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "claude", model: null };
  expect(ids(forkPoints(events(...turn("a"), ...turn("b"), back(3), ...turn("c"))))).toEqual(["a", "c"]);
  // Going back over a switch makes the session before it the thread's again, and tells what ran it.
  const over = (from: "claude" | "codex", to: "claude" | "codex", codexTurn: object) => events(
    { kind: "user", text: "a" }, { kind: "reply", id: "a", sessionId: "s", blocks: [{ type: "text", text: "Done." }], ...codexTurn }, { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, ...codexTurn },
    { kind: "provider-switched", from: { provider: from, model: null }, provider: to, model: null }, { kind: "user", text: "b" }, back(3, { from: { provider: to, model: null }, provider: from, model: null }));
  expect(forkPoints(over("claude", "codex", {}), "claude")).toMatchObject([{ uuid: "a" }]);
  expect(forkPoints(over("codex", "claude", { codexTurnId: "t1", phase: "final_answer" }), "codex")).toMatchObject([{ uuid: "a", codexTurnId: "t1" }]);
  expect(ids(forkPoints(events(...turn("a"), moved, ...turn("b"))))).toEqual(["b"]);
  expect(ids(forkPoints(events(...turn("a"), moved, ...turn("b"), back(3))))).toEqual(["a"]);
});

it("a rollback can be undone until something else happens", () => {
  const rolled = events(...turn("a"), ...turn("b"), back(3));
  expect(undoableRollback(rolled)).toBe(7);
  expect(undoableRollback(events(...rolled.map((e) => e.event), { kind: "setup", text: "ok" } as unknown as ThreadEvent))).toBe(7);
  expect(undoableRollback(events(...rolled.map((e) => e.event), { kind: "error", text: "A notice." }))).toBe(7);
  expect(undoableRollback(events(...rolled.map((e) => e.event), { kind: "provider-switched", from: { provider: "claude", model: null }, provider: "codex", model: null }))).toBe(7);
  expect(undoableRollback(events(...rolled.map((e) => e.event), { kind: "user", text: "c" }))).toBeNull();
  expect(undoableRollback(events(...rolled.map((e) => e.event), back(6, { undo: true })))).toBeNull();
  expect(undoableRollback(events(...turn("a")))).toBeNull();
});

it("one that stopped partway comes first, and then what it interrupted can be undone", () => {
  const rolled = [...turn("a"), ...turn("b"), back(3)];
  const stopped = [...rolled, back(7, { cutShort: "Failed." })];
  expect([undoableRollback(events(...stopped)), stuckRollback(events(...stopped))]).toEqual([8, 8]);
  const undone = [...stopped, back(7, { undo: true })];
  expect([undoableRollback(events(...undone)), stuckRollback(events(...undone))]).toEqual([7, null]);
  // The Undo of that can stop too.
  const again = [...stopped, back(8, { cutShort: "Failed." })];
  expect(stuckRollback(events(...again))).toBe(9);
  expect(stuckRollback(events(...again, back(8, { undo: true })))).toBe(8);
  expect(undoableRollback(events(...again, back(8, { undo: true }), back(7, { undo: true })))).toBe(7);
  // One that failed without an earlier rollback, or once the thread had moved on from that, leaves nothing to undo.
  expect(undoableRollback(events(...turn("a"), back(3, { cutShort: "Failed." }), back(3, { undo: true })))).toBeNull();
  expect(undoableRollback(events(...rolled, ...turn("c"), back(10, { cutShort: "Failed." }), back(10, { undo: true })))).toBeNull();
  expect(stuckRollback(events(...stopped, { kind: "user", text: "go on" }))).toBeNull();
});
