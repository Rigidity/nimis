import { describe, expect, it } from "vitest";
import type { TaskCounts, Thread, ThreadStatus } from "@shared/types";
import { activity, count, waitingOnUser, watchedWork } from "./activity";

const agents = (n: number) => ({ subagents: n, otherTasks: 0 });
const commands = (n: number) => ({ subagents: 0, otherTasks: n });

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
      thread("background-command", "idle"),
    ];
    const a = activity(threads, { working: agents(2), background: agents(1), "approval-with-subagents": agents(1), "background-command": commands(1) });
    // A thread waiting on an approval is waiting on the user, not running, unless its subagents are.
    expect(a.running.map((t) => t.id)).toEqual(["working", "setup", "background", "approval-with-subagents", "background-command"]);
    expect(a.agents).toBe(1);
    // A background command is no subagent.
    expect(a.subagents).toBe(4);
  });

  it("tells threads waiting on the user, leaving settled and snoozed ones out", () => {
    const threads = [
      thread("finished-late", "idle", { attentionAt: 30 }),
      thread("failed-early", "error", { attentionAt: 10 }),
      thread("approval", "awaiting-approval", { updatedAt: 20 }),
      thread("seen", "idle"),
      thread("settled", "idle", { attentionAt: 5, settledAt: 6 }),
      thread("snoozed", "idle", { attentionAt: 4, snoozedUntil: 100 }),
    ];
    const waiting = (seen: string | null) => threads.filter((t) => waitingOnUser(t, (o) => o.id === seen)).map((t) => t.id);
    expect(waiting(null)).toEqual(["finished-late", "failed-early", "approval"]);
    // Nor the one in front of the user.
    expect(waiting("approval")).toEqual(["finished-late", "failed-early"]);
  });

  it("doesn't count a finished turn as waiting on the user while its subagents or background commands still run", () => {
    const threads = [
      thread("finished", "idle", { attentionAt: 10 }),
      thread("finished-command", "idle", { attentionAt: 15 }),
      thread("failed", "error", { attentionAt: 20 }),
      thread("approval", "awaiting-approval", { updatedAt: 30 }),
    ];
    // Subagents running don't hide a failure or an approval, which need the user whatever else goes on.
    const tasks: Record<string, TaskCounts> = { finished: agents(1), "finished-command": commands(1), failed: agents(1), approval: commands(1) };
    expect(threads.filter((t) => waitingOnUser(t, () => false, tasks[t.id])).map((t) => t.id)).toEqual(["failed", "approval"]);
  });
});

describe("count", () => {
  it("pluralizes", () => {
    expect(count(1, "thread")).toBe("1 thread");
    expect(count(0, "subagent")).toBe("0 subagents");
    expect(count(2, "agent")).toBe("2 agents");
  });
});

it("groups watched threads by live state, keeping watch order", () => {
  const row = (t: Thread, tasks?: TaskCounts) => ({ thread: t, tasks });
  const rows = [
    row(thread("c", "running")), row(thread("a", "creating")), row(thread("b", "setting-up")),
    row(thread("d", "awaiting-approval"), agents(1)), row(thread("e", "error"), commands(1)), row(thread("f", "idle"), commands(1)),
    row(thread("g", "idle", { settledAt: 1 })), row(thread("h", "error", { snoozedUntil: 1 })), row(thread("i", "idle")),
  ];
  expect(watchedWork(rows).map(([label, in_]) => [label, in_.map((r) => r.thread.id)])).toEqual([
    ["Waiting for input", ["d"]], ["Failed", ["e"]], ["Running", ["c", "a", "b", "f"]], ["Finished", ["i"]], ["Snoozed", ["h"]], ["Settled", ["g"]],
  ]);
  expect(watchedWork([])).toEqual([]);
});
