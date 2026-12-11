import { describe, expect, it } from "vitest";
import type { Thread, ThreadStatus } from "@shared/types";
import { activity, count } from "./activity";

function thread(id: string, status: ThreadStatus, extra: Partial<Thread> = {}): Thread {
  // Only the fields activity() reads.
  return { id, status, settledAt: null, snoozedUntil: null, attentionAt: null, updatedAt: 0, ...extra } as Thread;
}

describe("activity", () => {
  it("counts threads doing anything, their agents and their subagents", () => {
    const threads = [
      thread("working", "running"),
      thread("approval", "awaiting-approval"),
      thread("setup", "setting-up"),
      thread("background", "idle"),
      thread("quiet", "idle"),
      thread("approval-with-subagents", "awaiting-approval"),
    ];
    const a = activity(threads, { working: 2, background: 1, "approval-with-subagents": 1 });
    // A thread waiting on an approval is waiting on the user, not running, unless its subagents are.
    expect(a.running.map((t) => t.id)).toEqual(["working", "setup", "background", "approval-with-subagents"]);
    expect(a.agents).toBe(1);
    expect(a.subagents).toBe(4);
  });

  it("lists threads waiting on the user, longest waiting first, leaving settled and snoozed ones out", () => {
    const threads = [
      thread("finished-late", "idle", { attentionAt: 30 }),
      thread("failed-early", "error", { attentionAt: 10 }),
      thread("approval", "awaiting-approval", { updatedAt: 20 }),
      thread("seen", "idle"),
      thread("settled", "idle", { attentionAt: 5, settledAt: 6 }),
      thread("snoozed", "idle", { attentionAt: 4, snoozedUntil: 100 }),
    ];
    expect(activity(threads, {}).attention.map((t) => t.id)).toEqual(["failed-early", "approval", "finished-late"]);
    // Nor the one in front of the user.
    expect(activity(threads, {}, (t) => t.id === "approval").attention.map((t) => t.id)).toEqual(["failed-early", "finished-late"]);
  });

  it("doesn't count a finished turn as waiting on the user while its subagents still run", () => {
    const threads = [
      thread("finished", "idle", { attentionAt: 10 }),
      thread("failed", "error", { attentionAt: 20 }),
      thread("approval", "awaiting-approval", { updatedAt: 30 }),
    ];
    // Subagents running don't hide a failure or an approval, which need the user whatever else goes on.
    expect(activity(threads, { finished: 1, failed: 1, approval: 1 }).attention.map((t) => t.id)).toEqual(["failed", "approval"]);
  });
});

describe("count", () => {
  it("pluralizes", () => {
    expect(count(1, "thread")).toBe("1 thread");
    expect(count(0, "subagent")).toBe("0 subagents");
    expect(count(2, "agent")).toBe("2 agents");
  });
});
