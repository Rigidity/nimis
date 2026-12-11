import { describe, expect, it } from "vitest";
import type { QueuedMessage, ThreadQueue } from "@shared/types";
import { queueHint } from "./queueView";

const item = (patch: Partial<QueuedMessage> = {}): QueuedMessage => ({ id: "m", threadId: "t", text: "hi", position: 1, createdAt: 0, editing: false, sending: false, ...patch });
const queue = (items: QueuedMessage[], paused: string | null = null): ThreadQueue => ({ threadId: "t", items, paused });

describe("queueHint", () => {
  it("says why a paused queue waits, as a warning", () => {
    expect(queueHint(queue([item()], "You stopped the turn."), true)).toEqual({ text: "Paused: You stopped the turn. Nothing here is sent until you resume.", tone: "warning" });
  });

  it("says a message is being sent now, wherever it is in the queue", () => {
    expect(queueHint(queue([item(), item({ id: "n", sending: true })]), true).text).toMatch(/Stopping the current turn/);
  });

  it("says the queue waits on a first message being edited", () => {
    expect(queueHint(queue([item({ editing: true }), item({ id: "n" })]), false).text).toBe("Waiting for you to finish editing the first message.");
    expect(queueHint(queue([item({ editing: true })]), true).text).toMatch(/wait until you're done/);
  });

  it("otherwise says messages go one turn at a time", () => {
    expect(queueHint(queue([item({ id: "n", editing: true }), item()].reverse()), true).text).toMatch(/one at a time/);
  });
});
