import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AttentionReason, type BackendEvent, needsAttention } from "@shared/types";
import type { Backend } from "./backend";
import { MIGRATIONS, Store } from "./db";
import { makeBackend, makeProject, tempDir, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";

type Project = Awaited<ReturnType<typeof makeProject>>;

/** The attention alerts raised for a thread, in order. */
const alerts = (t: Project, threadId: string): AttentionReason[] =>
  t.events.flatMap((e) => (e.type === "thread-attention" && e.threadId === threadId ? [e.reason] : []));

/** Every change in the subagent count reported for a thread, in order. */
const subagentCounts = (t: Project, threadId: string): number[] =>
  t.events
    .flatMap((e: BackendEvent) => (e.type === "tasks-changed" && e.threadId === threadId ? [e.subagents] : []))
    .filter((n, i, all) => i === 0 || n !== all[i - 1]);

/** How many subagents each thread is running, leaving out those running none, as the top bar sees it. */
const running = (t: Project): Record<string, number> =>
  Object.fromEntries(Object.entries(t.backend.liveTasks()).flatMap(([id, tasks]) => (tasks.subagents ? [[id, tasks.subagents]] : [])));

/** Hands the backend a message as if the thread's session had sent it. */
function feed(t: Project, threadId: string, message: Record<string, unknown>): void {
  feedSdk(t.backend, threadId, { uuid: "fed", session_id: "s", ...message });
}

/** Feeds the backend a result that lists no message, like one ending a turn Claude Code started by itself. */
function ownResult(t: Project, threadId: string): void {
  feed(t, threadId, { type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
}

async function local(t: Project, prompt: string, extra: { permissionMode?: "auto" | "bypassPermissions" } = {}) {
  return t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: extra.permissionMode ?? "bypassPermissions" });
}

describe("attention", () => {
  it("keeps approvals interactive and emits one current attention event after a timed wake", async () => {
    const t = await makeProject();
    const a = await local(t, "slow use a tool", { permissionMode: "auto" });
    t.backend.snoozeThread(a.id, 60);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "approval");
    expect(alerts(t, a.id)).toEqual([]);
    expect(needsAttention(t.thread(a.id)!)).toBe(false);
    t.backend.snoozeThread(a.id, 0.002);
    await waitFor(() => alerts(t, a.id).length > 0, "timer");
    expect(alerts(t, a.id)).toEqual(["approval"]);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => t.statusOf(a.id) === "idle", "answer");
    t.backend.shutdown();
  });

  it("a snoozed thread finishes quietly, and calls the user over when its snooze ends, not when they unsnooze it", async () => {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false, now: () => clock } });
    const thread = await local(t, "slow one");
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn");
    t.backend.snoozeThread(thread.id, 60);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts(t, thread.id)).toEqual([]);
    expect(t.thread(thread.id)!.attentionAt).toBeNull();

    clock += 3_600_000;
    t.backend.wakeSnoozed();
    expect(alerts(t, thread.id)).toEqual(["snooze-ended"]);
    expect(t.thread(thread.id)).toMatchObject({ snoozedUntil: null, attentionAt: clock });

    // Brought back by hand, it's in front of the user already.
    t.backend.markThreadSeen(thread.id);
    t.backend.snoozeThread(thread.id, 60);
    t.backend.unsnoozeThread(thread.id);
    expect(alerts(t, thread.id)).toEqual(["snooze-ended"]);
    expect(t.thread(thread.id)!.attentionAt).toBeNull();
  });

  it.each(["taken back", "snoozed for longer"])("forgets a result that came during a snooze once the thread is settled, but not when only the snooze's time changes (%s)", async (then) => {
    const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false } });
    const thread = await local(t, "slow one");
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn");
    t.backend.snoozeThread(thread.id, 60);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    await new Promise((r) => setTimeout(r, 50));
    if (then === "taken back") {
      await t.backend.settleThread(thread.id);
      t.backend.unsettleThread(thread.id);
    }
    t.backend.snoozeThread(thread.id, 120);
    t.backend.unsnoozeThread(thread.id);
    expect(alerts(t, thread.id)).toEqual(then === "taken back" ? [] : ["finished"]);
    expect(needsAttention(t.thread(thread.id)!)).toBe(then !== "taken back");
  });

  it("a snoozed thread doesn't count as waiting on the user, even with something unseen", async () => {
    const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false } });
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the alert");
    expect(needsAttention(t.thread(thread.id)!)).toBe(true);
    t.backend.snoozeThread(thread.id, 60);
    expect(needsAttention(t.thread(thread.id)!)).toBe(false);
  });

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
    const thread = await local(t, "tools", { permissionMode: "auto" });
    for (let i = 1; i <= 2; i++) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, `approval ${i}`);
      expect(alerts(t, thread.id)).toHaveLength(i);
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    }
    await waitFor(() => alerts(t, thread.id).length === 3, "the turn to finish");
    expect(alerts(t, thread.id)).toEqual(["approval", "approval", "finished"]);
  });

  it("alerts when the user denies a tool call too, once the turn ends", async () => {
    const t = await makeProject();
    const thread = await local(t, "tool", { permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => alerts(t, thread.id).length === 2, "the turn to finish");
    expect(alerts(t, thread.id)).toEqual(["approval", "finished"]);
  });

  it("a stopped turn needs a look (the open thread is marked seen by the window straight away)", async () => {
    const t = await makeProject();
    const thread = await local(t, "slow");
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn to start");
    await t.backend.interruptThread(thread.id);
    await waitFor(() => alerts(t, thread.id).length === 1, "the alert");
    expect(alerts(t, thread.id)).toEqual(["finished"]);
  });

  it("says a crashed session or a failed setup failed", async () => {
    const t = await makeProject();
    const crashed = await local(t, "crash");
    await waitFor(() => alerts(t, crashed.id).length === 1, "the crash");
    expect(alerts(t, crashed.id)).toEqual(["failed"]);

    t.backend.updateProject(t.project.id, { setupScript: "exit 1" });
    const setup = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(setup.id) === "error", "setup to fail");
    await waitFor(() => alerts(t, setup.id).length === 1, "the alert");
    expect(alerts(t, setup.id)).toEqual(["failed"]);
    expect(t.thread(setup.id)!.attentionAt).not.toBeNull();
  });

  it("is kept across a restart, without alerting again", async () => {
    const first = await makeProject();
    const thread = await local(first, "hello");
    await waitFor(() => first.thread(thread.id)?.attentionAt != null, "the turn to finish");
    const at = first.thread(thread.id)!.attentionAt;
    first.backend.shutdown();

    const second = await makeBackend(first.dir); // same database
    expect(second.thread(thread.id)!.attentionAt).toBe(at);
    await new Promise((r) => setTimeout(r, 50));
    expect(second.events.some((e) => e.type === "thread-attention")).toBe(false);
  });

  it("follows a turn Claude Code starts by itself, and alerts when it ends", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent");
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    const before = t.events.length;
    // The background subagent finishes, and the session reports it in a turn of its own. The thread
    // waited on the subagent, not on the user, so the alert comes once, when that turn ends.
    await waitFor(() => alerts(t, thread.id).length === 1, "its own turn to end");
    expect(t.results(thread.id)).toHaveLength(2);
    const updates = t.events.slice(before).flatMap((e) => (e.type === "thread-updated" && e.thread.id === thread.id ? [e.thread] : []));
    // Working (and not waiting on the user) while it ran, then waiting on the user.
    expect(updates.find((u) => u.status === "running")).toMatchObject({ attentionAt: null });
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
  });

  it("stopping a turn Claude Code started by itself ends it like a stopped turn of the user's", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the first turn");
    feed(t, thread.id, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "A background task finished." }] } });
    expect(t.statusOf(thread.id)).toBe("running");
    await t.backend.interruptThread(thread.id);
    // The CLI's result for an interrupted turn.
    feed(t, thread.id, { type: "result", subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0 });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.thread(thread.id)).toMatchObject({ status: "idle", error: null });
    expect(alerts(t, thread.id)).toEqual(["finished", "finished"]);
    expect(t.store.listEvents(thread.id).some((e) => e.event.kind === "interrupted")).toBe(true);
  });

  it("a result from a turn the session started by itself doesn't answer the user's message", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the first turn");
    t.backend.sendMessage(thread.id, "slow");
    expect(t.statusOf(thread.id)).toBe("running");
    // As Claude Code does when a background task reports in just as a message arrives: a turn of its
    // own first, whose result lists no message, then the turn answering the message.
    ownResult(t, thread.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.statusOf(thread.id)).toBe("running");
    expect(alerts(t, thread.id)).toHaveLength(1);
    await waitFor(() => alerts(t, thread.id).length === 2, "the message's turn");
    expect(t.results(thread.id).at(-1)!.answers).toHaveLength(1);
  });

  it("still takes a result without uuids as the answer to the oldest message from a CLI that never sends them", async () => {
    const t = await makeProject();
    const thread = await local(t, "slow");
    expect(t.statusOf(thread.id)).toBe("running");
    ownResult(t, thread.id);
    expect(t.statusOf(thread.id)).toBe("idle");
  });

  it("subagent output after the turn isn't a turn of the session's own", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the first turn");
    feed(t, thread.id, { type: "assistant", parent_tool_use_id: "toolu_bg", message: { role: "assistant", content: [{ type: "text", text: "still reading" }] } });
    feed(t, thread.id, { type: "stream_event", parent_tool_use_id: "toolu_bg", event: { type: "message_start" } });
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.thread(thread.id)!.attentionAt).not.toBeNull();
  });

  it("alerts once for approvals opened together", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const backend = t.backend as unknown as {
      requestApproval(id: string, tool: string, input: Record<string, unknown>, toolUseId: string, reason: string | undefined, signal: AbortSignal): Promise<unknown>;
    };
    const signal = new AbortController().signal;
    void backend.requestApproval(thread.id, "Bash", {}, "toolu_1", undefined, signal);
    const first = t.thread(thread.id)!.activityAt!;
    await waitFor(() => Date.now() > first, "the next clock tick");
    void backend.requestApproval(thread.id, "Edit", {}, "toolu_2", undefined, signal);
    expect(t.thread(thread.id)!.activityAt).toBe(first);
    expect(alerts(t, thread.id)).toEqual(["finished", "approval"]);
    for (const a of t.backend.pendingApprovals()) t.backend.resolveApproval(a.id, false);
  });

  it("answers safety checks in bypass mode as the setting says, and asks about everything else", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello", { permissionMode: "auto" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    // Typed from the real method, so a change to its parameters breaks this test rather than fooling it.
    const backend = t.backend as unknown as { requestApproval(...args: Parameters<Backend["requestApproval"]>): ReturnType<Backend["requestApproval"]> };
    const ask = (toolUseId: string, safetyCheck: "check" | "wide-removal" | "sandbox" | null = "check") =>
      backend.requestApproval(thread.id, "Bash", { command: "rm -rf x" }, toolUseId, "safety", new AbortController().signal, undefined, safetyCheck);
    const pending = () => t.backend.pendingApprovals().map((a) => a.toolUseId);
    const answered = () => t.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "auto-answered" ? [[e.event.toolUseId, e.event.allowed]] : []));
    const denyAll = () => {
      for (const a of t.backend.pendingApprovals()) t.backend.resolveApproval(a.id, false);
    };

    // The setting only applies in bypass mode.
    await t.backend.updateSettings({ bypassAsks: "approve" });
    void ask("toolu_1");
    expect(pending()).toEqual(["toolu_1"]);
    denyAll();

    await t.backend.setPermissionMode(thread.id, "bypassPermissions");
    expect(await ask("toolu_2")).toMatchObject({ allow: true });
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(await ask("toolu_3", "wide-removal")).toMatchObject({ allow: true });
    expect(await ask("sandbox", "sandbox")).toMatchObject({ allow: true });
    // Not a safety check (an ask rule, a hook, a question for the user): it asks.
    void ask("toolu_4", null);
    expect(pending()).toEqual(["toolu_4"]);
    denyAll();

    await t.backend.updateSettings({ bypassAsks: "reject" });
    const alertsBefore = alerts(t, thread.id).length;
    for (const kind of ["check", "wide-removal", "sandbox"] as const) {
      expect(await ask("deny-" + kind, kind)).toMatchObject({
        allow: false, bypassDenied: true, message: expect.stringMatching(/^Denied by Nimis: its settings reject .*Don't retry it/),
      });
    }
    expect(pending()).toEqual([]);
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(alerts(t, thread.id)).toHaveLength(alertsBefore);
    void ask("ordinary", null);
    expect(pending()).toEqual(["ordinary"]);
    denyAll();

    await t.backend.updateSettings({ bypassAsks: "ask" });
    void ask("toolu_7");
    void ask("toolu_8", "wide-removal");
    void ask("outside", "sandbox");
    expect(pending()).toEqual(["toolu_7", "toolu_8", "outside"]);
    denyAll();

    // Each call the setting answered is marked in the thread; the ones the user answered aren't.
    expect(answered()).toEqual([
      ["toolu_2", true],
      ["toolu_3", true],
      ["sandbox", true],
      ["deny-check", false],
      ["deny-wide-removal", false],
      ["deny-sandbox", false],
    ]);

    await expect(t.backend.updateSettings({ bypassAsks: "always" as never })).rejects.toThrow();
  });

  it("an approval answered in a turn Claude Code started by itself leaves that turn running", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => alerts(t, thread.id).length === 1, "the first turn");
    feed(t, thread.id, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "A background task finished." }] } });
    const backend = t.backend as unknown as {
      requestApproval(id: string, tool: string, input: Record<string, unknown>, toolUseId: string, reason: string | undefined, signal: AbortSignal): Promise<unknown>;
    };
    void backend.requestApproval(thread.id, "Bash", {}, "toolu_1", undefined, new AbortController().signal);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.thread(thread.id)).toMatchObject({ status: "running", attentionAt: null });
    expect(alerts(t, thread.id)).toEqual(["finished", "approval"]);
    ownResult(t, thread.id);
    await new Promise((r) => setTimeout(r, 0));
    expect(alerts(t, thread.id)).toEqual(["finished", "approval", "finished"]);
  });

  it("doesn't alert for a thread that was settled or deleted while it worked", async () => {
    // A slower agent, so both turns are still running once both have started.
    const t = await makeProject({ fake: { timeScale: 0.2 } });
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
  it("counts the subagents a turn runs, and a background one past the turn's end until it ends", async () => {
    const t = await makeProject();
    // The fake's "agent": a foreground subagent that starts a nested one, and one in the background.
    const thread = await local(t, "agent");
    await waitFor(() => running(t)[thread.id] === 3, "the subagents to start");
    await waitFor(() => t.results(thread.id).length === 1, "the turn to finish");
    expect(running(t)).toEqual({ [thread.id]: 1 });
    await waitFor(() => running(t)[thread.id] === undefined, "the background subagent to end");
    expect(subagentCounts(t, thread.id)).toEqual([1, 2, 3, 2, 1, 0]);
  });

  it("drops the turn's subagents when the user stops it, though their ends go unreported", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent");
    await waitFor(() => running(t)[thread.id] === 2, "the subagents to start");
    await t.backend.interruptThread(thread.id);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to stop");
    expect(running(t)).toEqual({});
    expect(subagentCounts(t, thread.id).at(-1)).toBe(0);
  });

  it("at a turn's end, keeps only background subagents and the ones they started, however deep", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const started = (id: string, parent?: string, backgrounded = false) =>
      feed(t, thread.id, { type: "system", subtype: "task_started", task_id: id, description: id, task_type: "local_agent", is_backgrounded: backgrounded, parent_task_id: parent });
    started("fg");
    started("fg-child", "fg");
    started("fg-grandchild", "fg-child");
    started("bg", undefined, true);
    started("bg-child", "bg");
    started("bg-grandchild", "bg-child");
    expect(running(t)).toEqual({ [thread.id]: 6 });
    // The turn ends without any of their ends reported.
    ownResult(t, thread.id);
    expect(running(t)).toEqual({ [thread.id]: 3 });
  });

  it("counts only subagents, and stops counting one that ends or pauses", async () => {
    const t = await makeProject();
    const thread = await local(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const task = (subtype: string, fields: Record<string, unknown>) => feed(t, thread.id, { type: "system", subtype, ...fields });
    task("task_started", { task_id: "shell", description: "", task_type: "local_bash" });
    task("task_started", { task_id: "housekeeping", description: "", task_type: "local_agent", ambient: true });
    expect(running(t)).toEqual({});
    for (const id of ["a", "b", "c"]) task("task_started", { task_id: id, description: "", task_type: "local_agent", is_backgrounded: true });
    expect(running(t)).toEqual({ [thread.id]: 3 });
    const before = subagentCounts(t, thread.id).length;
    task("task_notification", { task_id: "unknown", status: "completed", output_file: "", summary: "" });
    expect(subagentCounts(t, thread.id)).toHaveLength(before);
    task("task_updated", { task_id: "a", patch: { status: "paused" } });
    task("task_updated", { task_id: "b", patch: { status: "completed" } });
    expect(running(t)).toEqual({ [thread.id]: 1 });
  });

  it("forgets a session's subagents when it ends", async () => {
    const t = await makeProject();
    const thread = await local(t, "agent");
    await waitFor(() => t.results(thread.id).length === 1, "the turn to finish");
    expect(running(t)).toEqual({ [thread.id]: 1 });
    // Its turn is over, but the thread waits on the background subagent rather than on the user.
    expect(alerts(t, thread.id)).toEqual([]);
    await t.backend.settleThread(thread.id);
    expect(running(t)).toEqual({});
    expect(subagentCounts(t, thread.id).at(-1)).toBe(0);
  });
});

describe("migration", () => {
  it("adds attention_at to an existing database", () => {
    const file = join(tempDir(), "nimis.db");
    const old = new DatabaseSync(file);
    // Every migration before the one that added attention_at.
    for (const m of MIGRATIONS.slice(0, 8)) old.exec(m);
    old.exec("PRAGMA user_version = 8");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();
    const store = new Store(file);
    expect(store.getThread("t")!.attentionAt).toBeNull();
    store.updateThread("t", { attentionAt: 5 });
    expect(store.getThread("t")!.attentionAt).toBe(5);
  });
});
