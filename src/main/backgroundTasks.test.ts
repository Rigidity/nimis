// Background work (a Bash command run in the background, any task that isn't housekeeping) through the
// real backend and the fake agent: a thread whose turn is over waits on it rather than on the user,
// and calls the user over once it has ended and the session is done reporting it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKED_SWEEPS } from "./autoResumed";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import { FakeRunner } from "../sandbox/fakeRunner";
import { crash, makeBackend, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { RESUME_NUDGE } from "./resume";
import { SLOTS_RESUME_NOTE } from "./slots";
import { claudeEvents } from "./claude/events";

type T = Awaited<ReturnType<typeof makeProject>>;

const project = (backend: BackendOptions = {}) => makeProject({ backend });

const start = (t: T, prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });

/** How many times the thread called the user over (the chime and the Dock bounce). */
const alerts = (t: T, threadId: string) => t.events.filter((e) => e.type === "thread-attention" && e.threadId === threadId).length;

/** Sends the thread's session a system message as if Claude Code had. */
const sendSystem = (t: T, m: Record<string, unknown>) => {
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  for (const event of claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", type: "system", ...m })) hooks.onEvent(event);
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
  feedSdk(t.backend, threadId, { uuid: crypto.randomUUID(), session_id: "s", ...m });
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
      const priorActivity = t.thread(thread.id)!.activityAt!;
      sendSystem(t, { subtype: "task_started", task_id: "b1", description: "sleep", task_type: "local_bash", is_backgrounded: true });
      sendSystem(t, end);
      await settle();
      expect(t.statusOf(thread.id)).toBe("idle");
      expect(alerts(t, thread.id)).toBe(before + 1);
      expect(t.thread(thread.id)!.activityAt).toBeGreaterThan(priorActivity);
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

  it("leaves a thread that was waiting on background work needing the user after a restart that doesn't resume it", async () => {
    const t = await project();
    await t.backend.updateSettings({ resumeOnLaunch: false });
    const thread = await start(t, "run a slow command in the background");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    await settle();
    expect(t.thread(thread.id)!.attentionAt).toBeNull();

    const interrupted = Date.now();
    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    expect(second.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(second.thread(thread.id)).toMatchObject({ status: "idle" });
    expect(second.thread(thread.id)!.attentionAt).not.toBeNull();
    expect(second.thread(thread.id)!.activityAt).toBeGreaterThanOrEqual(interrupted);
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

describe("resuming threads whose background tasks a restart ended", () => {
  afterEach(() => vi.restoreAllMocks());

  type B = Awaited<ReturnType<typeof makeBackend>>;
  const resumedEvents = (b: B, threadId: string) => b.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "resumed" ? [e.event] : []));
  /** The texts sent to sessions from now on. The real `send` still runs. */
  const sentTexts = () => {
    const spy = vi.spyOn(FakeRunner.prototype, "send");
    return () => spy.mock.calls.map(([input]) => input.text);
  };

  /** A thread whose turn has ended while its slow background command runs, and nimis quit; returns the backend started after. */
  async function quitWithCommandRunning(options: { clean?: boolean } = {}) {
    const first = await project();
    const thread = await start(first, "run a slow command in the background");
    await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
    await settle();
    expect(first.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 1 });
    if (options.clean !== false) first.backend.shutdown();
    const second = await makeBackend(first.dir);
    // Without a clean quit, the old backend goes only once the new one has read what it left.
    if (options.clean === false) first.backend.shutdown();
    return { first, thread, second };
  }

  it("resumes the thread with a hidden note naming the tasks, and shows why in the timeline", async () => {
    const { thread, second } = await quitWithCommandRunning();
    // Working until it's resumed, like a thread whose turn was cut off.
    expect(second.statusOf(thread.id)).toBe("running");
    const sent = sentTexts();
    await second.backend.resumeInterrupted();

    const [resumed] = resumedEvents(second, thread.id);
    expect(resumed).toMatchObject({
      uuid: expect.any(String),
      covers: [],
      turnEnded: true,
      lostTasks: [{ id: expect.stringMatching(/^b/), type: "command", description: "Run the benchmarks", command: "sleep 5 && npm run bench" }],
    });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain("was restarted after your last turn ended");
    expect(sent()[0]).toContain(`- Run the benchmarks (background command, task ${resumed.lostTasks![0].id}): \`sleep 5 && npm run bench\``);
    expect(sent()[0]).not.toContain(RESUME_NUDGE);
    // Not shown as a message from the user.
    expect(second.eventKinds(thread.id).filter((k) => k === "user")).toHaveLength(1);
    // The fake agent starts the command again, and the turn ends.
    await waitFor(() => second.results(thread.id).length === 2, "the resumed turn");
    expect(second.results(thread.id).at(-1)!.answers).toEqual([resumed.uuid]);
    expect(second.store.getValue("autoResumed")).toEqual([]);
    second.backend.shutdown();
  });

  it("doesn't resume a thread whose background task finished before the quit", async () => {
    const first = await project();
    const thread = await start(first, "run the benchmarks in the background");
    // The command finishes and the session reports it in a turn of its own.
    await waitFor(() => first.results(thread.id).length === 2, "the report's turn");
    await settle();
    first.backend.shutdown();
    const second = await makeBackend(first.dir);
    expect(second.statusOf(thread.id)).toBe("idle");
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    expect(resumedEvents(second, thread.id)).toEqual([]);
    second.backend.shutdown();
  });

  it("resumes after a crash too", async () => {
    const { thread, second } = await quitWithCommandRunning({ clean: false });
    expect(second.statusOf(thread.id)).toBe("running");
    await second.backend.resumeInterrupted();
    expect(resumedEvents(second, thread.id)[0]).toMatchObject({ turnEnded: true, lostTasks: [{ description: "Run the benchmarks" }] });
    await waitFor(() => second.results(thread.id).length === 2, "the resumed turn");
    second.backend.shutdown();
  });

  it("names the lost tasks in the note that resumes a cut-off turn", async () => {
    const first = await project();
    const thread = await start(first, "run a slow command in the background");
    await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
    first.backend.sendMessage(thread.id, "a slow one");
    await waitFor(() => first.statusOf(thread.id) === "running", "the next turn");
    first.backend.shutdown();
    const second = await makeBackend(first.dir);
    const sent = sentTexts();
    await second.backend.resumeInterrupted();
    const [resumed] = resumedEvents(second, thread.id);
    expect(resumed.turnEnded).toBeUndefined();
    expect(resumed.covers).toHaveLength(1);
    expect(resumed.lostTasks).toMatchObject([{ description: "Run the benchmarks" }]);
    expect(sent()[0].startsWith(RESUME_NUDGE)).toBe(true);
    expect(sent()[0]).toContain("The restart also ended the background work");
    // Build slots are off, so the note doesn't mention them.
    expect(sent()[0]).not.toContain(SLOTS_RESUME_NOTE);
    second.backend.shutdown();
  });

  it("tells a resumed turn that its build slot was freed, while slots are on", async () => {
    const first = await project();
    await first.backend.updateSettings({ buildSlots: 1 });
    const thread = await start(first, "hello");
    await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
    first.backend.sendMessage(thread.id, "slow");
    await waitFor(() => first.statusOf(thread.id) === "running", "the next turn");
    first.backend.shutdown();
    const second = await makeBackend(first.dir);
    const sent = sentTexts();
    await second.backend.resumeInterrupted();
    expect(sent()[0].startsWith(RESUME_NUDGE)).toBe(true);
    expect(sent()[0]).toContain(SLOTS_RESUME_NOTE);
    second.backend.shutdown();
  });

  it.each([true, false])("doesn't resume lost tasks with resume off (clean quit %s)", async clean => {
    const first = await project();
    await first.backend.updateSettings({ resumeOnLaunch: false });
    const thread = await start(first, "run a slow command in the background");
    await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
    const interrupted = Date.now();
    if (clean) first.backend.shutdown();
    const second = await makeBackend(first.dir);
    expect(second.thread(thread.id)!.activityAt).toBeGreaterThanOrEqual(interrupted);
    if (!clean) first.backend.shutdown();
    await second.backend.resumeInterrupted();
    expect(second.statusOf(thread.id)).toBe("idle");
    expect(second.runnersCreated()).toBe(0);
    expect(second.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: "Nimis quit while this thread's background tasks were running, which ended them." });
    // Nor at a later restart with it back on: the tasks were lost once, and that's been dealt with.
    await second.backend.updateSettings({ resumeOnLaunch: true });
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    third.backend.shutdown();
  });

  it("doesn't resume a settled thread", async () => {
    const first = await project();
    const thread = await start(first, "run a slow command in the background");
    await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
    const record = first.store.getValue("backgroundTasks");
    expect(record).toMatchObject({ [thread.id]: { tasks: [{ description: "Run the benchmarks" }] } });
    first.backend.settleThread(thread.id);
    first.backend.shutdown();
    // Settled as nimis quit, before its session had stopped: its tasks were still listed.
    first.store.setSetting("backgroundTasks", record);
    const second = await makeBackend(first.dir);
    expect(second.statusOf(thread.id)).toBe("idle");
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    second.backend.shutdown();
  });

  it("sends a message written while it waits after the note", async () => {
    const { thread, second } = await quitWithCommandRunning();
    const sent = sentTexts();
    second.backend.sendMessage(thread.id, "hello again");
    await second.backend.resumeInterrupted();
    expect(sent()).toHaveLength(2);
    expect(sent()[0]).toContain("was restarted after your last turn ended");
    expect(sent()[1]).toBe("hello again");
    const [resumed] = resumedEvents(second, thread.id);
    expect(resumed.resends).toHaveLength(1);
    await waitFor(() => second.results(thread.id).length === 3, "both turns");
    second.backend.shutdown();
  });

  it("stopping it before it resumes leaves it idle, saying why", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    await second.backend.interruptThread(thread.id);
    expect(second.statusOf(thread.id)).toBe("idle");
    const last = second.backend.getEvents(thread.id).at(-1)!.event;
    expect(last).toMatchObject({ kind: "error", text: "Nimis quit while this thread's background tasks were running, which ended them. It was stopped before it resumed." });
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    // Nothing is left for a later restart.
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    third.backend.shutdown();
  });

  it("resumes it at the next start if nimis quits again before it's resumed", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    expect(third.statusOf(thread.id)).toBe("running");
    await third.backend.resumeInterrupted();
    expect(resumedEvents(third, thread.id)).toMatchObject([{ turnEnded: true, lostTasks: [{ description: "Run the benchmarks" }] }]);
    await waitFor(() => third.results(thread.id).length === 2, "the resumed turn");
    third.backend.shutdown();
  });

  it("doesn't resume it while work is stopped near the weekly limit", async () => {
    const { first, thread } = await (async () => {
      const first = await project();
      const thread = await start(first, "run a slow command in the background");
      await waitFor(() => first.results(thread.id).length === 1, "the turn's result");
      first.backend.shutdown();
      return { first, thread };
    })();
    first.store.setSetting("planUsage", { windows: [{ id: "seven_day", utilization: 0.95, resetsAt: Date.now() + 3_600_000, status: "allowed" }], at: Date.now() });
    first.store.setSetting("usageStopPercent", 90);
    const second = await makeBackend(first.dir);
    expect(second.statusOf(thread.id)).toBe("idle");
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    expect(second.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/Nimis stopped Claude Code's threads/) });
    expect(second.store.getValue("backgroundTasks")).toEqual({});
    second.backend.shutdown();
  });

  it("doesn't resume a thread deleted before its turn came", async () => {
    const { thread, second } = await quitWithCommandRunning();
    await second.backend.deleteThread(thread.id, false);
    expect(second.store.getValue("backgroundTasks")).toEqual({});
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    second.backend.shutdown();
  });

  it("isn't resumed if it had been stopped, though Stop left its command running", async () => {
    const first = await project();
    const thread = await start(first, "slow work");
    await waitFor(() => first.statusOf(thread.id) === "running", "the turn");
    // Claude Code's interrupt spares background commands, unlike the fake agent's.
    sendSystem(first, { subtype: "task_started", task_id: "dev", tool_use_id: "toolu_dev", description: "Run the dev server", task_type: "local_bash", is_backgrounded: true });
    await first.backend.interruptThread(thread.id);
    await waitFor(() => first.statusOf(thread.id) === "idle", "the stop");
    expect(first.backend.liveTasks()[thread.id]?.taskIds).toEqual(["dev"]);
    first.backend.shutdown();

    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    expect(second.statusOf(thread.id)).toBe("idle");
    expect(second.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/had been stopped/) });
    second.backend.shutdown();
  });

  it.each([false, true])("isn't resumed if stopped at a background sub-agent's approval, unless it was sent something since (%s)", async (sentSince) => {
    const first = await project();
    const thread = await idleThread(first);
    sendSystem(first, { subtype: "task_started", task_id: "dev", tool_use_id: "toolu_dev", description: "Run the dev server", task_type: "local_bash", is_backgrounded: true });
    // No turn is running, so the timeline doesn't record the Stop.
    const asked = new AbortController();
    void first.backend["requestApproval"](thread.id, "Bash", {}, "toolu_x", undefined, asked.signal, "agent");
    expect(first.statusOf(thread.id)).toBe("awaiting-approval");
    await first.backend.interruptThread(thread.id);
    asked.abort();
    expect(first.statusOf(thread.id)).toBe("idle");
    expect(first.store.stoppedSinceMessage(thread.id)).toBe(false);
    if (sentSince) {
      first.backend.sendMessage(thread.id, "carry on");
      await waitFor(() => first.results(thread.id).length === 2, "the next turn");
    }
    first.backend.shutdown();

    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(sentSince ? 1 : 0);
    if (!sentSince) expect(second.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/had been stopped/) });
    second.backend.shutdown();
  });

  it("isn't resumed a second time after a crash during its resumed turn", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.sendMessage(thread.id, "a slow one");
    await second.backend.resumeInterrupted();
    expect(second.statusOf(thread.id)).toBe("running");
    // A crash during the resumed turn: the list of resumed threads is still stored, as no clean quit cleared it.
    const resumed = second.store.getValue<string[]>("autoResumed");
    expect(resumed).toEqual([thread.id]);
    second.backend.shutdown();
    second.store.setSetting("autoResumed", resumed);
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    expect(third.statusOf(thread.id)).toBe("idle");
    expect(third.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/resumed once/) });
    third.backend.shutdown();
  });

  it("is resumed again after a crash once its resumed turn has worked a while", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    await second.backend.setPermissionMode(thread.id, "auto");
    second.backend.sendMessage(thread.id, "use a tool");
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the resumed turn's approval");
    for (let i = 0; i < WORKED_SWEEPS; i++) second.backend["autoResumed"].swept();
    await crash(second);
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(1);
    await waitFor(() => third.backend.pendingApprovals().length === 1, "the approval to be asked again");
    third.backend.shutdown();
  });

  it("takes a crash before the resume for what it was: no turn was cut off", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    expect(second.statusOf(thread.id)).toBe("running");
    // Crashes before resumeInterrupted gets to it.
    const third = await makeBackend(first.dir);
    second.backend.shutdown();
    const sent = sentTexts();
    await third.backend.resumeInterrupted();
    expect(resumedEvents(third, thread.id)).toMatchObject([{ turnEnded: true, covers: [] }]);
    expect(sent()[0]).not.toContain(RESUME_NUDGE);
    await waitFor(() => third.results(thread.id).length === 2, "the resumed turn");
    third.backend.shutdown();
  });

  it("is left idle, with the message held for it closed, when resuming is turned off before the next start", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.sendMessage(thread.id, "hello again");
    await second.backend.updateSettings({ resumeOnLaunch: false });
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    expect(third.statusOf(thread.id)).toBe("idle");
    expect(third.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: "Nimis quit while this thread's background tasks were running, which ended them.", closes: [expect.any(String)] });
    // Nothing is left for a later restart to send.
    await third.backend.updateSettings({ resumeOnLaunch: true });
    third.backend.shutdown();
    const fourth = await makeBackend(first.dir);
    await fourth.backend.resumeInterrupted();
    expect(fourth.runnersCreated()).toBe(0);
    fourth.backend.shutdown();
  });

  it("resumes it even when its session's transcript can't be read, as no turn was cut off", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.shutdown();
    const third = await makeBackend(first.dir, { backend: { readTranscript: async () => ({ received: new Set<string>(), compactedAt: null }) } });
    await third.backend.resumeInterrupted();
    expect(resumedEvents(third, thread.id)).toMatchObject([{ turnEnded: true }]);
    await waitFor(() => third.results(thread.id).length === 2, "the resumed turn");
    third.backend.shutdown();
  });

  it("keeps what it recorded when nimis quits while the resume reads the transcript", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.shutdown();
    // A backend whose transcript read waits until after the quit.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const third = await makeBackend(first.dir, {
      backend: {
        readTranscript: async () => {
          await gate;
          return { received: new Set<string>(), compactedAt: null };
        },
      },
    });
    const resuming = third.backend.resumeInterrupted();
    await settle();
    third.backend.shutdown();
    release();
    await resuming;
    expect(third.store.getValue("backgroundTasks")).toMatchObject({ [thread.id]: { turnEnded: true, tasks: [{ description: "Run the benchmarks" }] } });
    const fourth = await makeBackend(first.dir);
    await fourth.backend.resumeInterrupted();
    expect(resumedEvents(fourth, thread.id)).toMatchObject([{ turnEnded: true }]);
    fourth.backend.shutdown();
  });

  it("is resumed for tasks it starts again each time only three times in a row with nothing else happening", async () => {
    const { first, thread, second } = await quitWithCommandRunning();
    second.backend.shutdown();
    // At full speed, the command each resumed turn starts again outlasts the turn, like a dev server.
    for (let n = 1; n <= 3; n++) {
      const b = await makeBackend(first.dir, { fake: { timeScale: 1 } });
      await b.backend.resumeInterrupted();
      expect(resumedEvents(b, thread.id)).toHaveLength(n);
      await waitFor(() => b.results(thread.id).length === n + 1, "the resumed turn");
      expect(b.backend.liveTasks()[thread.id]).toMatchObject({ otherTasks: 1 });
      b.backend.shutdown();
    }
    const last = await makeBackend(first.dir);
    expect(last.statusOf(thread.id)).toBe("idle");
    await last.backend.resumeInterrupted();
    expect(last.runnersCreated()).toBe(0);
    expect(last.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/resumed for that 3 times in a row/) });
    last.backend.shutdown();
  });

  it("lists a background sub-agent but not the commands it started", async () => {
    const t = await project();
    const thread = await idleThread(t);
    sendSystem(t, { subtype: "task_started", task_id: "a1", description: "Review the diff", task_type: "local_agent", is_backgrounded: true });
    sendSystem(t, { subtype: "task_started", task_id: "c1", description: "npm test", task_type: "local_bash", is_backgrounded: false, parent_task_id: "a1" });
    sendSystem(t, { subtype: "task_started", task_id: "b1", description: "Watch CI", task_type: "local_bash", is_backgrounded: true });
    expect(t.store.getValue<Record<string, { tasks: { id: string }[] }>>("backgroundTasks")?.[thread.id].tasks.map((x) => x.id)).toEqual(["a1", "b1"]);
    t.backend.shutdown();
  });

  it("names lost tasks without saying a turn was cut off when the session was only waiting on a sub-agent's approval", async () => {
    const t = await project();
    const thread = await idleThread(t);
    sendSystem(t, { subtype: "task_started", task_id: "a1", description: "Review the diff", task_type: "local_agent", is_backgrounded: true });
    // A crash while the background sub-agent's approval was open: the thread is stored as awaiting one.
    t.store.updateThread(thread.id, { status: "awaiting-approval" });
    const second = await makeBackend(t.dir);
    t.backend.shutdown();
    const sent = sentTexts();
    await second.backend.resumeInterrupted();
    expect(resumedEvents(second, thread.id)).toMatchObject([{ covers: [], turnEnded: true, lostTasks: [{ id: "a1" }] }]);
    expect(sent()[0]).not.toContain(RESUME_NUDGE);
    await waitFor(() => second.statusOf(thread.id) === "idle", "the resumed turn");
    second.backend.shutdown();
  });
});
