// How the backend picks up what a restart cut off: one at a time, in order, and not at all after a
// second unexpected stop. The pace itself is tested in resumePace.test.ts.

import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { USER_PAUSE, type BackendEvent, type Thread } from "@shared/types";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeBackend, tempDir, waitFor } from "../test/helpers";
import { type BackendOptions } from "./backend";
import { Store } from "./db";
import type { MemoryPressure, MemorySystem } from "./machine";

const T0 = "Thu Dec 24 22:00:00 2026";

function thread(dir: string, id: string, more: Partial<Thread>): Omit<Thread, "position"> {
  return {
    id, projectId: "p", title: id, titleSource: "user", titledAtTurn: 0, status: "running", workspace: "local", cwd: dir, worktreePath: null, branch: null,
    sessionId: null, provider: "claude", model: null, permissionMode: "bypassPermissions", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
    settledAt: null, cleanupBlocked: null, snoozedUntil: null, links: [], attentionAt: null, forkedFrom: null, parentId: null, autoSettle: null,
    hideFromComputers: null, assistant: false, headline: null, ...more,
  };
}

/** Starts Nimis on threads whose turn was cut off, after a crash if `crashed` (with each time it had crashed before, in minutes ago). */
async function start(threads: (Partial<Thread> & { id: string })[], { crashed = false, before = [], ...backend }: BackendOptions & { crashed?: boolean; before?: number[] } = {}, prepare: (store: Store) => void = () => {}) {
  const dir = tempDir();
  const store = new Store(join(dir, "nimis.db"));
  store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
  for (const { id, ...more } of threads) {
    store.insertThread(thread(dir, id, more));
    if (more.snoozedUntil) store.updateThread(id, { snoozedUntil: more.snoozedUntil });
    if (more.status !== "idle") store.appendEvent(id, { kind: "user", text: "slow", uuid: `u-${id}` });
  }
  if (crashed) store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "gone", provider: "claude" }]);
  store.setSetting("unexpectedStops", before.map((minutes) => Date.now() - minutes * 60_000));
  prepare(store);
  const memory = { level: "normal" as MemoryPressure };
  const none = async () => new Map();
  const memorySystem: MemorySystem = { pressure: async () => memory.level, available: async () => 1024 ** 4, resident: none, footprint: none };
  const notes: { title?: string; message: string }[] = [];
  const events: BackendEvent[] = [];
  const t = await makeBackend(dir, {
    fake: { timeScale: 1 },
    onEvent: (e) => events.push(e),
    backend: {
      memorySystem, readTranscript: async () => ({ received: new Set(), compactedAt: null }),
      processSystem: new FakeProcesses([processRow(1, 0, 1, T0, "launchd"), processRow(10, 1, 10, T0, "nimis")]),
      fetch: (async (_url: unknown, init?: RequestInit) => {
        notes.push({ message: String(init?.body) });
        return new Response("{}");
      }) as typeof fetch,
      ...backend,
    },
  });
  onTestFinished(() => t.backend.shutdown());
  const started = () => t.runnerThreads.map((r) => r.id);
  const wait = (id: string) => t.backend.getThread(id)!.resumeWait;
  const last = (id: string) => {
    const event = t.backend.getEvents(id).at(-1)?.event;
    return event?.kind === "error" ? event.text : event?.kind;
  };
  return { ...t, store, memory, notes, events, started, wait, last };
}

describe("resuming after a restart", () => {
  it("goes one at a time: assistants first, then the user's threads, then those other threads started", async () => {
    const t = await start([{ id: "lead" }, { id: "other" }, { id: "assistant", assistant: true }, { id: "worker", parentId: "lead" }]);
    const order = t.backend.listThreads().filter((x) => x.parentId === null && !x.assistant).map((x) => x.id);
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual(["assistant", ...order, "worker"]);
  });

  it("waits while the computer is busy, saying so, and goes on once it's calm", async () => {
    const t = await start([{ id: "a" }, { id: "b" }, { id: "c" }], { resumeGapMs: 50 });
    t.memory.level = "raised";
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    const [first] = t.started();
    const [second, third] = ["a", "b", "c"].filter((id) => id !== first);
    await waitFor(() => t.wait(second) === "busy", "the reason");
    expect([t.wait(first), t.wait(third)]).toEqual([undefined, "busy"]);
    // The window hears of it too.
    expect(t.events.some((e) => e.type === "thread-updated" && e.thread.id === third && e.thread.resumeWait === "busy")).toBe(true);
    expect(t.started()).toEqual([first]);
    t.memory.level = "normal";
    await resuming;
    expect(t.started()).toHaveLength(3);
    expect(["a", "b", "c"].map(t.wait)).toEqual([undefined, undefined, undefined]);
    const updates = t.events.flatMap((e) => (e.type === "thread-updated" && e.thread.id === third ? [e.thread.resumeWait] : []));
    expect(updates.at(-1)).toBeUndefined();
  }, 30_000);

  it("resumes the thread the user writes to at once, and not for another thread's message", async () => {
    const t = await start([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d", parentId: "a" }], { resumeGapMs: 60_000 });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    t.backend.sendMessage("d", "news", "a");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.started()).toHaveLength(1);
    expect(t.wait("d")).toBe("turn");
    t.backend.sendUserMessage("d", "also this");
    await waitFor(() => t.started().length === 2, "the thread written to");
    expect(t.started()[1]).toBe("d");
    expect(t.wait("d")).toBeUndefined();
  });

  it("can be stopped while it waits, and doesn't hold up a quit", async () => {
    const t = await start([{ id: "a" }, { id: "b" }, { id: "c" }], { resumeGapMs: 60_000 }, (store) => {
      for (const id of ["a", "b", "c"]) store.enqueue({ id: `q-${id}`, threadId: id, text: "next", attachments: [], createdAt: 0 });
    });
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    const [stopped, left] = ["a", "b", "c"].filter((id) => !t.started().includes(id));
    // The pace is asleep by now.
    await new Promise((r) => setTimeout(r, 200));
    await t.backend.interruptThread(stopped, { pauseQueue: true });
    expect([t.statusOf(stopped), t.wait(stopped), t.last(stopped)]).toEqual(["idle", undefined, expect.stringContaining("It was stopped before it resumed.")]);
    const quitting = Date.now();
    await t.backend.shutdown();
    await resuming;
    expect(Date.now() - quitting).toBeLessThan(3_000);
    expect(t.started()).toHaveLength(1);
    // Still to be resumed at the next start.
    expect(t.statusOf(left)).toBe("running");
  });

  it("leaves the same gap after every thread", async () => {
    const t = await start([{ id: "a" }, { id: "b" }, { id: "c" }], { resumeGapMs: 3_000 });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 2, "the second resume");
    await new Promise((r) => setTimeout(r, 300));
    expect(t.started()).toHaveLength(2);
  });

  it("waits while the processors are busy", async () => {
    let total = 0;
    const t = await start([{ id: "a" }, { id: "b" }], { resumeGapMs: 2_000, cpuTimes: () => ({ idle: 0, total: (total += 100) }) });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    await waitFor(() => ["a", "b"].some((id) => t.wait(id) === "busy"), "the reason");
    expect(t.started()).toHaveLength(1);
  });

  it("counts a queue that sent something, and says why an idle thread's queue waits", async () => {
    const t = await start([{ id: "later", status: "idle", parentId: null }, { id: "empty", status: "idle" }, { id: "first", assistant: true, status: "idle" }], { resumeGapMs: 60_000 }, (store) => {
      for (const id of ["later", "first", "empty"]) store.enqueue({ id: `q-${id}`, threadId: id, text: "slow", attachments: [], createdAt: 0 });
    });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first queue");
    await new Promise((r) => setTimeout(r, 100));
    expect(t.started()).toEqual(["first"]);
    expect([t.wait("first"), t.wait("later"), t.wait("empty")]).toEqual([undefined, "turn", "turn"]);
    // Nothing left to send, so nothing to wait for.
    t.events.length = 0;
    t.backend.removeQueuedMessage("q-empty");
    expect(t.wait("empty")).toBeUndefined();
    expect(t.events.some((e) => e.type === "thread-updated" && e.thread.id === "empty" && !e.thread.resumeWait)).toBe(true);
  });

  it("goes on with the rest of a queue the user sent from while it waited", async () => {
    const t = await start([{ id: "lead", assistant: true }, { id: "a" }], { resumeGapMs: 60_000 }, (store) => {
      for (const id of ["one", "two"]) store.enqueue({ id, threadId: "a", text: id, attachments: [], createdAt: 0 });
    });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    await t.backend.sendQueuedMessage("one", "now");
    expect(t.wait("a")).toBeUndefined();
    await waitFor(() => t.backend.getQueue("a").items.length === 0, "the rest of the queue");
  });

  it("sends what's queued later for a thread whose queue was emptied while it waited", async () => {
    const t = await start([{ id: "lead", assistant: true }, { id: "idle", status: "idle", parentId: "lead" }], { resumeGapMs: 300 },
      (store) => store.enqueue({ id: "q", threadId: "idle", text: "first", attachments: [], createdAt: 0 }));
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    t.backend.removeQueuedMessage("q");
    await resuming;
    t.backend.sendAgentMessage("idle", "news", "lead", { enqueue: true });
    await waitFor(() => t.started().includes("idle"), "the queued message's turn");
  });

  it("counts a worktree setup", async () => {
    const t = await start([{ id: "a", status: "creating", workspace: "worktree" }, { id: "b", status: "creating", workspace: "worktree" }], { resumeGapMs: 60_000 });
    void t.backend.resumeInterrupted();
    await waitFor(() => ["a", "b"].filter((id) => t.wait(id) === undefined).length === 1, "the first setup");
    await new Promise((r) => setTimeout(r, 200));
    expect(["a", "b"].filter((id) => t.wait(id) === "turn")).toHaveLength(1);
  });

  it("still paces the rest after a thread that jumped the line had nothing to send", async () => {
    const t = await start([{ id: "lead", assistant: true }, { id: "idle", status: "idle", parentId: "lead" }, { id: "c", parentId: "lead" }], { resumeGapMs: 60_000 },
      (store) => store.enqueue({ id: "q", threadId: "idle", text: "first", attachments: [], createdAt: 0 }));
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    // Its first message is open in an editor, so nothing in its queue can go.
    t.backend.updateQueuedMessage("q", { editing: true, editor: "window" });
    t.backend.sendUserMessage("idle", "second");
    await new Promise((r) => setTimeout(r, 200));
    expect(t.started()).toEqual(["lead"]);
    expect(t.wait("c")).toBe("turn");
  });

  it("doesn't say a snoozed thread waits its turn", async () => {
    const t = await start([{ id: "a" }, { id: "snoozed", status: "idle", snoozedUntil: Date.now() + 3_600_000 }], { resumeGapMs: 60_000 },
      (store) => store.enqueue({ id: "q", threadId: "snoozed", text: "later", attachments: [], createdAt: 0, origin: { waitForWake: true } }));
    expect(t.wait("snoozed")).toBeUndefined();
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    expect(t.wait("snoozed")).toBeUndefined();
  });

  it("doesn't wait after a queue that had nothing to send", async () => {
    const t = await start([{ id: "snoozed", status: "idle", snoozedUntil: Date.now() + 3_600_000 }, { id: "a", parentId: "snoozed" }], { resumeGapMs: 60_000 },
      (store) => store.enqueue({ id: "q", threadId: "snoozed", text: "later", attachments: [], createdAt: 0, origin: { waitForWake: true } }));
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual(["a"]);
  });
});

describe("after Nimis stopped unexpectedly", () => {
  it("resumes one thread and holds the rest for longer, saying why", async () => {
    const t = await start([{ id: "a" }, { id: "b" }], { crashed: true, before: [61] });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1, "the first resume");
    await new Promise((r) => setTimeout(r, 100));
    expect(t.started()).toHaveLength(1);
    const held = t.started()[0] === "a" ? "b" : "a";
    expect(t.wait(held)).toBe("crash");
    expect(t.events.some((e) => e.type === "thread-updated" && e.thread.id === held && e.thread.resumeWait === "crash")).toBe(true);
  });

  it("resumes nothing after a second time within an hour, and tells the user once", async () => {
    const t = await start([{ id: "a" }, { id: "b" }, { id: "queued", status: "idle" }, { id: "snoozed", status: "idle", snoozedUntil: Date.now() + 3_600_000 }, { id: "setup", status: "setting-up", workspace: "worktree" }], { crashed: true, before: [30] },
      (store) => {
        store.setSetting("ntfyTopic", "https://ntfy.invalid/topic");
        store.enqueue({ id: "q", threadId: "queued", text: "next", attachments: [], createdAt: 0 });
        store.enqueue({ id: "w", threadId: "snoozed", text: "later", attachments: [], createdAt: 0, origin: { waitForWake: true } });
      });
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    for (const id of ["a", "b"]) {
      expect(t.statusOf(id)).toBe("idle");
      expect(t.last(id)).toBe("Nimis quit during this turn. Nimis stopped unexpectedly twice within an hour, so it wasn't resumed. Send a message to carry on.");
      expect(t.backend.getThread(id)!.attentionAt).not.toBeNull();
    }
    expect(t.last("setup")).toContain("twice within an hour, so it wasn't set up again. Delete the thread and start a new one.");
    expect(t.backend.getQueue("queued")).toMatchObject({ paused: "Nimis stopped unexpectedly twice within an hour", items: [{ text: "next" }] });
    expect(t.backend.getQueue("snoozed").paused).toBeNull();
    const alerts = t.events.filter((e) => e.type === "thread-attention");
    expect(alerts).toMatchObject([{ recap: "Nimis stopped unexpectedly twice within an hour, so it left 4 threads for you to look at." }]);
    await vi.waitFor(() => expect(t.notes).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0].message).toContain("left 4 threads");
    // Each goes on with a message.
    t.backend.sendUserMessage("a", "carry on");
    await waitFor(() => t.started().length === 1, "the message's turn");
    // Threads call the user over again from here on.
    await waitFor(() => t.events.some((e) => e.type === "thread-attention" && e.threadId === "a" && !e.recap), "its alert", 15_000);
  });

  it.each(["turn only", "manual pause", "legacy pause", "agent pause", "repeated crash"])("holds waiting work after a crash during Stop if the old session may still run (%s)", async mode => {
    const processSystem = Object.assign(new FakeProcesses([]), { list: () => Promise.reject(new Error("no ps")) });
    const before = mode === "repeated crash" ? [30] : [];
    const t = await start([{ id: "a" }], { crashed: true, processSystem, before }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      const reasons = mode === "turn only" ? {} : { a: mode === "legacy pause" ? "You stopped the turn." : "The turn was stopped." };
      const agents = mode === "agent pause" || mode === "repeated crash" ? { a: "peer" } : {};
      store.setSetting("queuePauses", { reasons, agents, stopping: ["a"], failuresLift: true });
      store.enqueue({ id: "q", threadId: "a", text: "next", attachments: [], createdAt: 0 });
    });
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    const paused = t.backend.getQueue("a").paused;
    const { revision } = t.backend.inspectQueue("a", 10, 0);
    expect(() => t.backend.resumeAgentQueue("peer", "a", revision!, false, "bypassPermissions")).toThrow(/control was revoked/);
    expect(paused).toContain("earlier session");
    expect(t.store.getValue("queuePauses")).toMatchObject({ reasons: { a: paused } });
    expect(t.queued("a")).toEqual(["next"]);
    t.backend.resumeQueue("a");
    await waitFor(() => t.started().length === 1, "explicit Resume");
    expect(t.queued("a")).toEqual([]);
  });

  it.each([
    [true, "idle", "", true],
    [false, "idle", "", false],
    [false, "running", "", false],
    [true, "running", ", resumed once already", false],
    [true, "idle", ", after a second crash", false],
  ] as const)("goes on with work a thread put off, with nothing queued, only if threads are resumed (%s, %s%s)", async (resumeOnLaunch, status, how, goesOn) => {
    const t = await start([{ id: "a", status }], { crashed: true, before: how.includes("second") ? [30] : [] }, (store) => {
      if (how.includes("once")) store.setSetting("autoResumed", ["a"]);
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("resumeOnLaunch", resumeOnLaunch);
      store.setSetting("deferredWork", { a: { putOff: { direct: 5 } } });
    });
    const resumed = t.backend.resumeInterrupted();
    if (goesOn) await waitFor(() => t.started().length === 1, "the go-ahead");
    else {
      await resumed;
      await new Promise((r) => setTimeout(r, 50));
      expect(t.started()).toEqual([]);
      expect(t.store.getValue("deferredWork")).toEqual({});
    }
  });

  it.each([
    ["idle", ["held"]], ["running", ["held"]], ["idle", ["held", "the user's"]],
  ] as const)("leaves work a thread put off to the user after a second crash though its queue waits for a snooze to end (%s, %j)", async (status, queue) => {
    const t = await start([{ id: "a", status, snoozedUntil: Date.now() + 3_600_000 }], { crashed: true, before: [30] }, (store) => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("deferredWork", { a: { putOff: { direct: 5 } } });
      for (const [i, text] of queue.entries()) store.enqueue({ id: text, threadId: "a", text, attachments: [], createdAt: i, ...(text === "held" && { origin: { waitForWake: true } }) });
    });
    await t.backend.resumeInterrupted();
    expect(t.queued("a")).toEqual([...queue]);
    expect(t.backend.getQueue("a").paused).toBeNull();
    for (const id of [...queue].reverse()) t.backend.removeQueuedMessage(id);
    await new Promise((r) => setTimeout(r, 50));
    expect(t.started()).toEqual([]);
    expect(t.store.getValue("deferredWork")).toEqual({});
  });

  it("still holds work for Resume in a paused queue without messages after a second crash", async () => {
    const t = await start([{ id: "a", status: "idle" }], { crashed: true, before: [30] }, (store) => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("queuePauses", { reasons: { a: USER_PAUSE }, stopping: [], failuresLift: true, agents: {} });
      store.setSetting("deferredWork", { a: { putOff: { direct: 5 } } });
    });
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    expect(t.backend.getQueue("a")).toMatchObject({ paused: USER_PAUSE, heldUpdates: true });
    t.backend.resumeQueue("a");
    await waitFor(() => t.started().length === 1, "explicit Resume");
  });

  it.each(["news", "news and a message"])("holds work for Resume that Codex was to go on with along with %s it never got", async (what) => {
    const t = await start([{ id: "a", status: "idle", provider: "codex", sessionId: "s" }], { readTranscript: async () => ({ received: new Set(["earlier"]), compactedAt: null, codex: {} }) }, (store) => {
      store.updateThread("a", { status: "running" });
      store.appendEvent("a", { kind: "user", text: "The checks passed.", uuid: "news", fromNimis: true, watchUpdates: [{ id: "w", title: "Worker", event: "finished" }] } as never);
      if (what !== "news") store.appendEvent("a", { kind: "user", text: "more", uuid: "more", fromUser: true });
      store.setSetting("deferredWork", { a: { putOff: { direct: 5 }, takenAlong: true } });
    });
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    expect(t.backend.getThread("a")!.status).toBe("idle");
    expect(t.backend.getQueue("a").paused).toEqual(expect.any(String));
    // Nor does taking back what was restored, or another agent's stop, start it.
    for (const { id } of t.backend.getQueue("a").items) t.backend.removeQueuedMessage(id);
    t.backend.interruptIdle("a", false);
    expect(t.backend.getQueue("a")).toMatchObject({ items: [], paused: expect.any(String), heldUpdates: true });
    expect(t.started()).toEqual([]);
    t.backend.resumeQueue("a");
    await waitFor(() => t.backend.getEvents("a").some(({ event }) => event.kind === "user" && event.text.startsWith("From Nimis: You were asked to end an earlier turn")), "the go-ahead");
    expect(t.started()).toEqual(["a"]);
    expect(t.backend.getQueue("a").paused).toBeNull();
  });

  it("counts messages from before a turn that only hears of lost background tasks as old", async () => {
    const t = await start([{ id: "a", status: "idle" }], {}, (store) => {
      store.setSetting("backgroundTasks", { a: { tasks: [{ id: "t", toolUseId: null, type: "command", description: "Build" }], turnEnded: true } });
      store.enqueue({ id: "q", threadId: "a", text: "older", attachments: [], createdAt: 0 });
    });
    void t.backend.resumeInterrupted();
    await waitFor(() => t.started().length === 1 && t.backend.getThread("a")!.status === "running", "the turn");
    expect(t.queued("a")).toEqual(["older"]);
    expect(t.backend["yields"].takeNote("a", ["q"])).toBeUndefined();
    expect(t.backend["yields"].takeNote("a", ["q", "newer"])).toBeDefined();
  });

  function pendingSessionCheck(clear: boolean) {
    let finish!: () => void;
    const processSystem = new FakeProcesses([]);
    vi.spyOn(processSystem, "list").mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => clear ? resolve([]) : reject(new Error("no ps"));
    }));
    return { processSystem, finish: () => finish() };
  }

  it("leaving Codex Plan during a startup check preserves the safety hold if the check fails", async () => {
    const { processSystem, finish } = pendingSessionCheck(false);
    const t = await start([{ id: "a", status: "idle", provider: "codex", permissionMode: "plan", sessionId: "old" }], { crashed: true, processSystem }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "codex" }]);
      store.enqueue({ id: "q", threadId: "a", text: "next", attachments: [], createdAt: 0 });
    });
    try {
      await t.backend.setPermissionMode("a", "auto");
      await expect(t.backend.sendQueuedMessage("q", "now")).rejects.toThrow(/checking the earlier session/);
    } finally {
      finish();
      await t.backend.resumeInterrupted();
    }
    expect(t.started()).toEqual([]);
    expect(t.backend.getQueue("a").paused).toContain("earlier session");
    expect(t.queued("a")).toEqual(["next"]);
  });

  it.each([true, false])("keeps the first paired watch update behind the startup session check (clear %s)", async clear => {
    const { processSystem, finish } = pendingSessionCheck(clear);
    const t = await start([{ id: "a" }], { crashed: true, processSystem }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("queuePauses", { reasons: {}, stopping: ["a"], failuresLift: true });
    });
    const accepted = t.backend.pairedWatchNote("a", "worker finished");
    const waiting = t.queued("a");
    finish();
    await t.backend.resumeInterrupted();
    expect(accepted).toBe(true);
    expect(waiting).toEqual([expect.stringContaining("worker finished")]);
    if (!clear) {
      expect(t.started()).toEqual([]);
      expect(t.queued("a")).toEqual(waiting);
      expect(t.backend.getQueue("a").paused).toContain("earlier session");
      t.backend.resumeQueue("a");
    }
    await waitFor(() => t.started().length === 1, "watch delivery");
    expect(t.queued("a")).toEqual([]);
  });

  it("holds the first paired watch update after a failed session check even when nothing was waiting", async () => {
    const { processSystem, finish } = pendingSessionCheck(false);
    const t = await start([{ id: "a" }], { crashed: true, processSystem }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("queuePauses", { reasons: {}, stopping: ["a"], failuresLift: true });
    });
    finish();
    await t.backend.resumeInterrupted();
    const empty = t.backend.getQueue("a");
    expect(t.backend.pairedWatchNote("a", "late report")).toBe(true);
    expect(t.started()).toEqual([]);
    expect(empty.paused).toContain("earlier session");
    expect(t.store.getValue("queuePauses")).toMatchObject({ reasons: { a: empty.paused } });
    expect(t.backend.desktopView.queue(empty).paused).toBe(empty.paused);
    expect(t.queued("a")).toEqual([expect.stringContaining("late report")]);
    const id = t.backend.getQueue("a").items[0].id;
    await expect(t.backend.sendQueuedMessage(id, "now")).rejects.toThrow(/earlier session/);
    t.backend.removeQueuedMessage(id);
    expect(t.backend.getQueue("a")).toEqual(empty);
    expect(t.backend.inspectQueue("a", 10, 0).revision).toBeTruthy();
    expect(() => t.backend.sendUserMessage("a", "more work")).toThrow(/earlier session/);
    expect(() => t.backend.sendAgentMessage("a", "more work", "peer")).toThrow(/earlier session/);
    expect(t.backend.pairedWatchNote("a", "next report")).toBe(true);
    expect(t.started()).toEqual([]);
    t.backend.resumeQueue("a");
    await waitFor(() => t.started().length === 1, "explicit Resume");
    expect(t.queued("a")).toEqual([]);
  });

  it.each(["idle", "running"] as const)("retains an empty safety hold on restart until an authorized Resume (%s)", async status => {
    const t = await start([{ id: "a", status }], {}, store => {
      store.setSetting("queuePauses", {
        reasons: { a: "Check that the earlier session stopped before resuming the queue." }, agents: { a: "peer" }, stopping: [], failuresLift: true,
      });
    });
    await t.backend.resumeInterrupted();
    const { revision, pauseNotice } = t.backend.inspectQueue("a", 10, 0);
    expect(pauseNotice).toContain("earlier session");
    expect(revision).toBeTruthy();
    const resume = (requested: boolean) => t.backend.resumeAgentQueue("peer", "a", revision!, requested, "bypassPermissions");
    expect(() => resume(false)).toThrow(/control was revoked/);
    expect(resume(true)).toMatchObject({ paused: false });
    expect(t.started()).toEqual([]);
    expect(t.backend.pairedWatchNote("a", "now safe")).toBe(true);
    await waitFor(() => t.started().length === 1, "new watch delivery");
  });

  it.each([true, false])("keeps paired Resume behind the startup session check (clear %s)", async clear => {
    const { processSystem, finish } = pendingSessionCheck(clear);
    const t = await start([{ id: "a" }], { crashed: true, processSystem }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("queuePauses", { reasons: { a: "The turn was stopped." }, agents: { a: "peer" }, stopping: ["a"], failuresLift: true });
      store.enqueue({ id: "q", threadId: "a", text: "next", attachments: [], createdAt: 0 });
    });
    const resume = () => t.backend.resumeAgentQueue("peer", "a", t.backend.inspectQueue("a", 10, 0).revision!, false, "bypassPermissions");
    try {
      expect(resume).toThrow(/checking the earlier session/);
      expect(t.queued("a")).toEqual(["next"]);
    } finally {
      finish();
      await t.backend.resumeInterrupted();
    }
    expect(t.started()).toEqual([]);
    if (clear) {
      expect(resume()).toMatchObject({ paused: false });
      await waitFor(() => t.started().length === 1, "authorized Resume");
      expect(t.queued("a")).toEqual([]);
    } else {
      expect(resume).toThrow(/control was revoked/);
      expect(t.queued("a")).toEqual(["next"]);
    }
  });

  it.each([true, false])("holds a watch report when the earlier session may still run (asleep %s)", async asleep => {
    const processSystem = Object.assign(new FakeProcesses([]), { list: () => Promise.reject(new Error("no ps")) });
    const worker = { id: "worker", status: "idle" as const, snoozedUntil: asleep ? Date.now() + 60_000 : null };
    const t = await start([{ id: "a" }, worker], { crashed: true, processSystem }, store => {
      store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]);
      store.setSetting("queuePauses", { reasons: {}, stopping: ["a"], failuresLift: true });
      store.appendEvent("worker", { kind: "user", text: "work", uuid: "u-worker" });
      store.appendEvent("worker", { kind: "reply", blocks: [{ type: "text", text: "Done." }] });
      store.setWatch("a", "worker", ["finished"], Date.now());
      const seq = store.listMessageEvents("worker", 1)[0].seq;
      store.setSetting("snoozedNews", [{ watcher: "a", worker: "worker", event: "finished", source: "turn", key: "k", line: "worker finished", urgent: false, seq }]);
    });
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    expect(t.backend.getQueue("a").paused).toContain("earlier session");
    if (asleep) t.backend.unsnoozeThread("worker");
    await waitFor(() => t.queued("a").length === 1, "held news");
    expect(t.started()).toEqual([]);
    t.backend.resumeQueue("a");
    await waitFor(() => t.started().length === 1, "explicit Resume");
    expect(t.queued("a")).toEqual([]);
  });

  it.each(["stop", "recovery", "repeated"])("holds fresh recovery input if the session check fails (%s)", async action => {
    const processSystem = Object.assign(new FakeProcesses([]), { list: () => Promise.reject(new Error("no ps")) });
    const t = await start([{ id: "a" }], { crashed: true, processSystem, before: action === "repeated" ? [30] : [] },
      store => store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]));
    t.backend.sendUserMessage("a", "fresh");
    if (action === "stop") await t.backend.interruptThread("a");
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual([]);
    expect(t.backend.getQueue("a")).toMatchObject({ paused: expect.any(String), items: [{ text: "fresh", fromUser: true }] });
  });

  it("doesn't tell the user to write to a thread whose earlier session may still run", async () => {
    const processSystem = Object.assign(new FakeProcesses([]), { list: () => Promise.reject(new Error("no ps")) });
    const t = await start([{ id: "a" }], { crashed: true, before: [30], processSystem },
      (store) => store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "a", provider: "claude" }]));
    await t.backend.resumeInterrupted();
    expect([t.started(), t.statusOf("a")]).toEqual([[], "idle"]);
    expect(t.last("a")).toContain("Check for it before choosing Resume");
  });

  it("doesn't count a quit that left sessions behind", async () => {
    const t = await start([{ id: "a" }, { id: "b" }], { crashed: true, before: [30], resumeGapMs: 10 }, (store) => store.setSetting("quitting", true));
    await t.backend.resumeInterrupted();
    expect(t.started()).toHaveLength(2);
    expect(t.store.getValue("quitting")).toBe(false);
    await t.backend.shutdown();
    expect(t.store.getValue("quitting")).toBe(true);
  });

  it("sets no thread to work with news of one it left", async () => {
    const t = await start([{ id: "lead", status: "idle" }, { id: "worker", parentId: "lead" }], { crashed: true, before: [30] },
      (store) => store.setWatch("lead", "worker", ["finished", "failed", "stopped"], 0));
    await t.backend.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.started()).toEqual([]);
  });

  it("still sends what the user wrote before it got to that", async () => {
    const t = await start([{ id: "a" }, { id: "b" }], { crashed: true, before: [30] });
    t.backend.sendUserMessage("a", "carry on");
    await t.backend.resumeInterrupted();
    expect(t.started()).toEqual(["a"]);
    expect(t.backend.getThread("a")!.attentionAt).toBeNull();
  });
});
