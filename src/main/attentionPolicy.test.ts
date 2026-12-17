import { expect, it } from "vitest";
import { AttentionQueue, defaultAttentionRules, type AttentionState, type UpdateRef } from "./attentionPolicy";

const result: UpdateRef = { assistantId: "home", threadId: "thread", kind: "routine", eventId: "1" };
const decision: UpdateRef = { ...result, kind: "decision", eventId: "request" };

function live(ref: UpdateRef): AttentionState {
  return {
    assistantId: "home", current: true, ordinary: true, visible: true,
    rules: structuredClone(defaultAttentionRules), preview: true, readAloud: true,
    summary: ref.eventId,
  };
}

it("uses normal delivery, holds routine focus updates and lets decisions through", () => {
  const normal = new AttentionQueue("normal", live);
  expect(normal.route(result)).toEqual({ delivery: "immediate", alert: { preview: "1", speech: "1" } });
  expect(normal.end("focus")).toBeNull();
  const focus = new AttentionQueue("focus", live);
  expect(focus.route(result)).toEqual({ delivery: "digest" });
  expect(focus.route(decision)).toEqual({ delivery: "immediate", alert: { preview: "request", speech: "request" } });
  expect(focus.end("normal")).toEqual({ preview: "1", speech: "1" });
});

it("uses each verified home's rules without returning content for silent or inbox routes", () => {
  const queue = new AttentionQueue("focus", ref => {
    const state = live(ref);
    if (ref.threadId === "other") state.assistantId = "second";
    state.rules.focus.routine = state.assistantId === "home" ? "silent" : "inbox";
    return state;
  });
  expect(queue.route(result)).toEqual({ delivery: "silent" });
  expect(queue.route({ ...result, threadId: "other", assistantId: "second" })).toEqual({ delivery: "inbox" });
  expect(queue.route({ ...result, threadId: "other" })).toEqual({ delivery: "silent" });
  expect(queue.end("normal")).toBeNull();
});

it("drains once per authorized destination with fresh content and independent screen and speech limits", () => {
  let ending = false;
  const destinations = ["screen", "speaker", "removed"].map(device => new AttentionQueue("focus", ref => ({
    ...live(ref),
    visible: !ending || device !== "removed",
    preview: !ending || device === "screen",
    readAloud: !ending || device === "speaker",
    summary: ending ? "fresh " + ref.eventId : "old",
  })));
  for (const queue of destinations) {
    queue.route(result);
    queue.route(result);
    queue.route({ ...result, eventId: "2" });
  }
  ending = true;
  expect(destinations.map(q => q.end("normal"))).toEqual([
    { preview: "fresh 1\nfresh 2", speech: null },
    { preview: "Open Nimis for an update.\nOpen Nimis for an update.", speech: "fresh 1\nfresh 2" },
    null,
  ]);
  for (const queue of destinations) {
    expect(queue.route(result)).toEqual({ delivery: "silent" });
    expect(queue.end("normal")).toBeNull();
  }
});

it("applies both restrictions to immediate alerts", () => {
  const queue = new AttentionQueue("focus", ref => ({ ...live(ref), preview: false, readAloud: false }));
  expect(queue.route(decision)).toEqual({
    delivery: "immediate", alert: { preview: "Open Nimis for an update.", speech: null },
  });
});

it.each([
  null, { ordinary: false }, { visible: false }, { current: false }, { assistantId: "changed" },
])("rejects unavailable events on arrival and removes them from mixed catch-ups (%j)", change => {
  let revoked = false;
  const queue = new AttentionQueue("focus", ref => {
    const state = live(ref);
    state.rules.focus.decision = "digest";
    if (!revoked || ref.kind !== "decision") return state;
    return change && { ...state, ...change };
  });
  expect(queue.route(decision)).toEqual({ delivery: "digest" });
  queue.route(result);
  revoked = true;
  expect(queue.route({ ...decision, eventId: "new" })).toEqual({ delivery: "silent" });
  expect(queue.end("normal")).toEqual({ preview: "1", speech: "1" });
});

it("honors restrictions added to either mode and never replays after restart", () => {
  const state = live(result);
  const queue = new AttentionQueue("focus", () => state);
  queue.route(result);
  expect(new AttentionQueue("focus", () => state).end("normal")).toBeNull();
  state.rules.normal.routine = "inbox";
  expect(queue.end("normal")).toBeNull();
  state.rules.normal.routine = "immediate";
  const again = new AttentionQueue("focus", () => state);
  again.route(result);
  state.rules.focus.routine = "silent";
  expect(again.end("normal")).toBeNull();
});

it("keeps equal result sequences distinct across threads and assistant homes", () => {
  const queue = new AttentionQueue("focus", ref => ({
    ...live(ref),
    assistantId: ref.threadId === "third" ? "second" : "home",
    summary: ref.threadId,
  }));
  queue.route(result);
  queue.route({ ...result, threadId: "other" });
  queue.route({ ...result, threadId: "third", assistantId: "second" });
  expect(queue.end("normal")?.preview).toBe("thread\nother\nthird");
});
