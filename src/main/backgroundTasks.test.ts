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
    const thread = await start(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    t.backend.markThreadSeen(thread.id);
    const before = alerts(t, thread.id);

    sendSystem(t, { subtype: "task_started", task_id: "b1", tool_use_id: "toolu_b1", description: "sleep", task_type: "local_bash", is_backgrounded: true });
    sendSystem(t, { subtype: "task_notification", task_id: "b1", tool_use_id: "toolu_b1", status: "completed", output_file: "", summary: "done" });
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
    const thread = await start(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    t.backend.markThreadSeen(thread.id);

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
});
