import { describe, expect, it } from "vitest";
import type { AttentionReason, BackendEvent } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";

type Project = Awaited<ReturnType<typeof makeProject>>;

/** The attention alerts raised for a thread, in order. */
const alerts = (t: Project, threadId: string): AttentionReason[] =>
  t.events.flatMap((e) => (e.type === "thread-attention" && e.threadId === threadId ? [e.reason] : []));

/** Every subagent count reported for a thread, in order. */
const subagentCounts = (t: Project, threadId: string): number[] =>
  t.events.flatMap((e: BackendEvent) => (e.type === "subagents-updated" && e.threadId === threadId ? [e.count] : []));

async function local(t: Project, prompt: string, extra: { permissionMode?: "default" | "bypassPermissions" } = {}) {
  return t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: extra.permissionMode ?? "bypassPermissions" });
}

describe("attention", () => {
  it("a finished turn needs the user until they look at it, and a new turn clears it", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the alert");
    expect(alerts(t, thread.id)).toEqual(["finished"]);
    const finished = t.thread(thread.id)!;
    expect(finished.attentionAt).not.toBeNull();

    t.backend.markThreadSeen(thread.id);
    expect(t.thread(thread.id)!.attentionAt).toBeNull();
    // Looking at a thread isn't activity in it.
    expect(t.thread(thread.id)!.updatedAt).toBe(finished.updatedAt);

    t.backend.sendMessage(thread.id, "hello again");
    await waitFor(() => alerts(t, thread.id).length === 2, "the second alert");
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
    // Unseen, it's cleared anyway once the thread starts working again.
    t.backend.sendMessage(thread.id, "and again");
    expect(t.statusOf(thread.id)).toBe("running");
    expect(t.thread(thread.id)!.attentionAt).toBeNull();
  });

  it("waits for the queue: a turn that hands over to a queued message doesn't alert", async () => {
    const t = await makeProject();
    const thread = await local(t, "slow");
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn to start");
    t.backend.sendMessage(thread.id, "queued one");
    t.backend.sendMessage(thread.id, "queued two");
    await waitFor(() => t.results(thread.id).length === 3 && t.statusOf(thread.id) === "idle", "the queue to finish");
    await waitFor(() => alerts(t, thread.id).length > 0, "the alert");
    expect(alerts(t, thread.id)).toEqual(["finished"]);
  });

  it("says when a turn failed", async () => {
    const t = await makeProject();
    const thread = await local(t, "fail");
    await waitFor(() => alerts(t, thread.id).length === 1, "the alert");
    expect(alerts(t, thread.id)).toEqual(["failed"]);
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
  });

  it("alerts for each tool call waiting for approval, and again when the turn finishes", async () => {
    const t = await makeProject();
    const thread = await local(t, "tools", { permissionMode: "default" });
    for (let i = 1; i <= 2; i++) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, `approval ${i}`);
      expect(alerts(t, thread.id)).toHaveLength(i);
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    }
    await waitFor(() => alerts(t, thread.id).length === 3, "the turn to finish");
    expect(alerts(t, thread.id)).toEqual(["approval", "approval", "finished"]);
  });

  it("doesn't alert for a thread that was settled or deleted while it worked", async () => {
    const t = await makeProject();
    const settled = await local(t, "slow");
    const deleted = await local(t, "slow");
    await waitFor(() => t.statusOf(settled.id) === "running" && t.statusOf(deleted.id) === "running", "the turns to start");
    await t.backend.settleThread(settled.id);
    await t.backend.deleteThread(deleted.id, false);
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts(t, settled.id)).toEqual([]);
    expect(alerts(t, deleted.id)).toEqual([]);
    expect(t.thread(settled.id)!.attentionAt).toBeNull();
  });

  it("settling clears what a finished thread left for the user", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => t.thread(thread.id)?.attentionAt != null, "the turn to finish");
    await t.backend.settleThread(thread.id);
    expect(t.thread(thread.id)!.attentionAt).toBeNull();
  });
});

describe("subagents", () => {
  it("counts the subagents a turn runs until they finish", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent");
    await waitFor(() => t.backend.runningSubagents()[thread.id] === 2, "the subagents to start");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    expect(t.backend.runningSubagents()).toEqual({});
    expect(subagentCounts(t, thread.id)).toEqual([1, 2, 1, 0]);
  });

  it("keeps counting a background subagent after its turn, until it ends", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent background");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    expect(t.backend.runningSubagents()).toEqual({ [thread.id]: 1 });
    await waitFor(() => t.backend.runningSubagents()[thread.id] === undefined, "the background subagent to end");
  });

  it("forgets a session's subagents when it ends", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent background");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    await t.backend.settleThread(thread.id);
    expect(t.backend.runningSubagents()).toEqual({});
    expect(subagentCounts(t, thread.id).at(-1)).toBe(0);
  });
});
