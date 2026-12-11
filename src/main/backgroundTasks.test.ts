// Background work (a Bash command run in the background, any task that isn't housekeeping) through the
// real backend and the fake agent: a thread whose turn is over waits on it rather than on the user,
// and calls the user over once it has ended and the session is done reporting it.

import { describe, expect, it } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import { makeBackend, makeProject, waitFor } from "../test/helpers";

type T = Awaited<ReturnType<typeof makeProject>>;

const project = (backend: BackendOptions = {}) => makeProject({ backend });

const start = (t: T, prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });

/** How many times the thread called the user over (the chime and the Dock bounce). */
const alerts = (t: T, threadId: string) => t.events.filter((e) => e.type === "thread-attention" && e.threadId === threadId).length;

/** Sends the thread's session a system message as if Claude Code had. */
const sendSystem = (t: T, m: Record<string, unknown>) => {
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  hooks.onMessage({ uuid: crypto.randomUUID(), session_id: "s", type: "system", ...m } as unknown as SDKMessage);
};

/** Lets the backend's deferred attention check run. */
const settle = () => new Promise((r) => setTimeout(r, 10));

/** A background command that started and finished, as Claude Code reports it: its update, then its notification. */
const commandRanAndEnded = (t: T, id = "b1") => {
  sendSystem(t, { subtype: "task_started", task_id: id, tool_use_id: `toolu_${id}`, description: "sleep", task_type: "local_bash", is_backgrounded: true });
  sendSystem(t, { subtype: "task_updated", task_id: id, patch: { status: "completed", end_time: Date.now() } });
  sendSystem(t, { subtype: "task_notification", task_id: id, tool_use_id: `toolu_${id}`, status: "completed", output_file: "", summary: "done" });
};

/** Hands the backend a message of the main thread as if the session had sent it. */
const feed = (t: T, threadId: string, m: Record<string, unknown>) =>
  (t.backend as unknown as { onSdkMessage(id: string, m: unknown): void }).onSdkMessage(threadId, { uuid: crypto.randomUUID(), session_id: "s", ...m });
const ownTurnBegins = (t: T, threadId: string) =>
  feed(t, threadId, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "The command finished." }] } });
const ownTurnEnds = (t: T, threadId: string) => feed(t, threadId, { type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });

/** A thread whose first turn is over and seen, so later alerts are its own. */
const idleThread = async (t: T) => {
  const thread = await start(t, "hello");
  await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  await settle();
  t.backend.markThreadSeen(thread.id);
  return thread;
};

describe("background tasks", () => {
  it("keeps a thread working while its background command runs, and calls the user over once it's reported", async () => {
    const t = await project();
    const thread = await start(t, "run the slow benchmarks in the background");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    await settle();

    // The turn is over, but the command still runs: the thread waits on it, not on the user.
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ subagents: 0, otherTasks: 1 });
    expect(t.thread(thread.id)!.attentionAt).toBeNull();
    expect(alerts(t, thread.id)).toBe(0);

    // It finishes, and the session takes a turn of its own to report it.
    await waitFor(() => t.results(thread.id).length === 2, "the report's turn");
    await settle();
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(t.statusOf(thread.id)).toBe("idle");
    // Working from the command's end straight through the report, with no idle moment between.
    expect(t.statuses(thread.id).slice(-3)).toEqual(["idle", "running", "idle"]);
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
    expect(alerts(t, thread.id)).toBe(1);
    t.backend.shutdown();
  });

  it("calls the user over if no turn follows the task's end", async () => {
    const t = await project({ ownTurnWaitMs: 100 });
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);

    commandRanAndEnded(t);
    // A report turn is expected, so it's working meanwhile.
    expect(t.statusOf(thread.id)).toBe("running");
    expect(alerts(t, thread.id)).toBe(before);

    await waitFor(() => t.statusOf(thread.id) === "idle", "the wait to give up");
    await settle();
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("calls the user over at once when a task ends in a way no turn reports", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);

    for (const end of [
      { subtype: "task_updated", task_id: "b1", patch: { status: "killed" } },
      { subtype: "task_notification", task_id: "b1", status: "stopped", output_file: "", summary: "" },
      { subtype: "task_notification", task_id: "b1", status: "stopped", reason: "worker_restart", output_file: "", summary: "" },
      { subtype: "task_notification", task_id: "b1", status: "failed", reason: "unfinished_at_resume", output_file: "", summary: "" },
    ]) {
      const before = alerts(t, thread.id);
      sendSystem(t, { subtype: "task_started", task_id: "b1", description: "sleep", task_type: "local_bash", is_backgrounded: true });
      sendSystem(t, end);
      await settle();
      expect(t.statusOf(thread.id)).toBe("idle");
      expect(alerts(t, thread.id)).toBe(before + 1);
      t.backend.markThreadSeen(thread.id);
    }
    t.backend.shutdown();
  });

  it("doesn't wait on housekeeping tasks", async () => {
    const t = await project();
    const thread = await start(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    sendSystem(t, { subtype: "task_started", task_id: "w", description: "watch", task_type: "local_bash", ambient: true });
    expect(t.backend.liveTasks()[thread.id]).toEqual({ taskIds: ["w"], subagents: 0, otherTasks: 0 });
    // A turn that ends with only a housekeeping task running is done.
    const before = alerts(t, thread.id);
    t.backend.sendMessage(thread.id, "hello again");
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
    await settle();
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("calls the user over at once for a failed turn, whatever still runs", async () => {
    const t = await project();
    const thread = await start(t, "run it slowly in the background and fail");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    await settle();
    expect(t.statusOf(thread.id)).toBe("error");
    expect(t.backend.liveTasks()[thread.id]?.otherTasks).toBe(1);
    expect(alerts(t, thread.id)).toBe(1);
    t.backend.shutdown();
  });

  it("calls the user over when the session ends with the command still running", async () => {
    const t = await project();
    const thread = await start(t, "run a slow command in the background");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    await settle();
    expect(alerts(t, thread.id)).toBe(0);
    await t.runners[0].stop();
    await settle();
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
    expect(alerts(t, thread.id)).toBe(1);
    t.backend.shutdown();
  });

  it("leaves a thread that was waiting on background work needing the user after a restart", async () => {
    const t = await project();
    const thread = await start(t, "run a slow command in the background");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    await settle();
    expect(t.thread(thread.id)!.attentionAt).toBeNull();

    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    expect(second.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(second.thread(thread.id)).toMatchObject({ status: "idle" });
    expect(second.thread(thread.id)!.attentionAt).not.toBeNull();
    second.backend.shutdown();
  });

  it("leaves a thread snoozed while its command ran alone after a restart", async () => {
    const t = await project();
    const thread = await start(t, "run a slow command in the background");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    t.backend.snoozeThread(thread.id, 60);
    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    expect(second.thread(thread.id)!.attentionAt).toBeNull();
    second.backend.shutdown();
  });

  it("counts a task that ends with its update, before its notification, as reported", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);
    sendSystem(t, { subtype: "task_started", task_id: "b1", description: "sleep", task_type: "local_bash", is_backgrounded: true });
    sendSystem(t, { subtype: "task_updated", task_id: "b1", patch: { status: "completed" } });
    await settle();
    // Not called over before the report turn, nor by the notification that follows the update.
    expect(t.statusOf(thread.id)).toBe("running");
    sendSystem(t, { subtype: "task_notification", task_id: "b1", status: "completed", output_file: "", summary: "done" });
    ownTurnBegins(t, thread.id);
    ownTurnEnds(t, thread.id);
    await settle();
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("keeps working through a report turn that outlasts the wait", async () => {
    const t = await project({ ownTurnWaitMs: 50 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    ownTurnBegins(t, thread.id);
    await new Promise((r) => setTimeout(r, 150));
    expect(t.statusOf(thread.id)).toBe("running");
    ownTurnEnds(t, thread.id);
    await settle();
    expect(t.statusOf(thread.id)).toBe("idle");
    t.backend.shutdown();
  });

  it("sends a message queued during the wait once it gives up", async () => {
    const t = await project({ ownTurnWaitMs: 100 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    t.backend.sendMessage(thread.id, "hello again");
    expect(t.queued(thread.id)).toEqual(["hello again"]);
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the queued message's turn");
    expect(t.queued(thread.id)).toEqual([]);
    t.backend.shutdown();
  });

  it("sends a queued message at once with Send now during the wait", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    t.backend.sendMessage(thread.id, "hello again");
    await t.backend.sendQueuedMessage(t.backend.getQueue(thread.id).items[0].id, "now");
    expect(t.queued(thread.id)).toEqual([]);
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the message's turn");
    t.backend.shutdown();
  });

  it("stops at once when Stop is pressed during the wait, and stops a report turn that begins soon after", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    expect(t.statusOf(thread.id)).toBe("running");
    await t.backend.interruptThread(thread.id);
    expect(t.statusOf(thread.id)).toBe("idle");
    // The report turn was already on its way: it begins, and is stopped as it does.
    ownTurnBegins(t, thread.id);
    // The CLI's result for an interrupted turn.
    feed(t, thread.id, { type: "result", subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0 });
    await settle();
    expect(t.thread(thread.id)).toMatchObject({ status: "idle", error: null });
    expect(t.eventKinds(thread.id)).toContain("interrupted");
    t.backend.shutdown();
  });

  it("doesn't stop a report turn that begins after the stopped wait would have ended", async () => {
    const t = await project({ ownTurnWaitMs: 50 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    await t.backend.interruptThread(thread.id);
    await new Promise((r) => setTimeout(r, 100));
    ownTurnBegins(t, thread.id);
    ownTurnEnds(t, thread.id);
    await settle();
    expect(t.eventKinds(thread.id)).not.toContain("interrupted");
    t.backend.shutdown();
  });

  it("leaves a thread quit while waiting for its report turn idle and needing the user, not cut off", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    expect(t.statusOf(thread.id)).toBe("running");
    t.backend.shutdown();
    expect(t.thread(thread.id)).toMatchObject({ status: "idle" });
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
    const second = await makeBackend(t.dir);
    expect(second.thread(thread.id)).toMatchObject({ status: "idle", error: null });
    expect(second.eventKinds(thread.id)).not.toContain("error");
    second.backend.shutdown();
  });

  it("counts a command running in the foreground as part of the turn, not as background work", async () => {
    const t = await project();
    const thread = await idleThread(t);
    sendSystem(t, { subtype: "task_started", task_id: "f1", description: "npm test", task_type: "local_bash", is_backgrounded: false });
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 0 });
    sendSystem(t, { subtype: "task_updated", task_id: "f1", patch: { is_backgrounded: true } });
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 1 });
    // The UI hears of it too, though the ids didn't change.
    expect(t.events.filter((e) => e.type === "tasks-changed" && e.threadId === thread.id).at(-1)).toMatchObject({ otherTasks: 1 });
    t.backend.shutdown();
  });

  it("leaves a failed turn failed when its background command ends later", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    sendSystem(t, { subtype: "task_started", task_id: "b1", description: "sleep", task_type: "local_bash", is_backgrounded: true });
    t.backend.sendMessage(thread.id, "fail");
    await waitFor(() => t.statusOf(thread.id) === "error", "the failed turn");
    sendSystem(t, { subtype: "task_updated", task_id: "b1", patch: { status: "completed" } });
    expect(t.statusOf(thread.id)).toBe("error");
    t.backend.shutdown();
  });

  it("doesn't give up on a report turn under way when another command ends during it", async () => {
    const t = await project({ ownTurnWaitMs: 50 });
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);
    sendSystem(t, { subtype: "task_started", task_id: "b2", description: "sleep", task_type: "local_bash", is_backgrounded: true });
    commandRanAndEnded(t, "b1");
    // b2 still runs, so the thread waits on it; the session reports b1 meanwhile.
    expect(t.statusOf(thread.id)).toBe("idle");
    ownTurnBegins(t, thread.id);
    sendSystem(t, { subtype: "task_updated", task_id: "b2", patch: { status: "completed" } });
    await new Promise((r) => setTimeout(r, 150));
    expect(t.statusOf(thread.id)).toBe("running");
    ownTurnEnds(t, thread.id);
    await settle();
    // Claude Code may fold b2's end into the turn that just ended, so the thread is done; a turn of its
    // own for b2 would show it working again.
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("stays working for a message steered in during the wait", async () => {
    // A slower fake, so the steered turn lasts well past the wait (8 s × 0.1).
    const t = await makeProject({ backend: { ownTurnWaitMs: 100 }, fake: { timeScale: 0.1 } });
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);
    commandRanAndEnded(t);
    await t.steer(thread.id, "slow hello");
    await new Promise((r) => setTimeout(r, 200));
    expect(t.statusOf(thread.id)).toBe("running");
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the steered message's turn");
    await settle();
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("calls the user over once for a report turn that fails before any output", async () => {
    const t = await project({ ownTurnWaitMs: 50 });
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);
    commandRanAndEnded(t);
    feed(t, thread.id, { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], total_cost_usd: 0 });
    await new Promise((r) => setTimeout(r, 150));
    expect(t.statusOf(thread.id)).toBe("error");
    expect(alerts(t, thread.id)).toBe(before + 1);
    t.backend.shutdown();
  });

  it("waits on a workflow, which runs in the background without saying so", async () => {
    const t = await project();
    const thread = await idleThread(t);
    const before = alerts(t, thread.id);
    sendSystem(t, { subtype: "task_started", task_id: "w1", description: "spec", task_type: "local_workflow" });
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 1 });
    t.backend.sendMessage(thread.id, "hello again");
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
    await settle();
    // The turn's end doesn't drop it as a foreground task, and the thread waits on it.
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 1 });
    expect(alerts(t, thread.id)).toBe(before);
    t.backend.shutdown();
  });

  it("labels a report turn stopped before its first output as stopped, not failed", async () => {
    const t = await project({ ownTurnWaitMs: 60_000 });
    const thread = await idleThread(t);
    commandRanAndEnded(t);
    await t.backend.interruptThread(thread.id);
    // The aborted turn's result, with no output before it.
    feed(t, thread.id, { type: "result", subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0 });
    await settle();
    expect(t.thread(thread.id)).toMatchObject({ status: "idle", error: null });
    expect(t.eventKinds(thread.id)).toContain("interrupted");
    t.backend.shutdown();
  });

  it("records no cut-off turn when the session ends while waiting for its report turn", async () => {
    for (const end of ["settle", "exit"] as const) {
      const t = await project({ ownTurnWaitMs: 60_000 });
      const thread = await idleThread(t);
      commandRanAndEnded(t);
      expect(t.statusOf(thread.id)).toBe("running");
      if (end === "settle") await t.backend.settleThread(thread.id);
      else await t.runners[0].stop();
      await settle();
      expect(t.statusOf(thread.id)).toBe("idle");
      expect(t.eventKinds(thread.id)).not.toContain("error");
      t.backend.shutdown();
    }
  });

  it("shows a command started by a background sub-agent as background work", async () => {
    const t = await project();
    const thread = await idleThread(t);
    sendSystem(t, { subtype: "task_started", task_id: "a1", description: "agent", task_type: "local_agent", is_backgrounded: true });
    sendSystem(t, { subtype: "task_started", task_id: "c1", description: "npm test", task_type: "local_bash", is_backgrounded: false, parent_task_id: "a1" });
    expect(t.backend.liveTasks()[thread.id]).toMatchObject({ subagents: 1, otherTasks: 1 });
    t.backend.shutdown();
  });
});
