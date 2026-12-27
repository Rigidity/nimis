import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import { isScheduleMutation, nimisMcp, type NimisToolName, receiveSchedule } from "./mcp";
import type { PermissionMode, ScheduleInput } from "@shared/types";

async function fixture() {
  let clock = Date.now();
  const { backend, store, project, dir } = await makeProject({ backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => clock } });
  const projectId = project.id;
  async function thread(permissionMode: PermissionMode = "auto") {
    const t = await backend.createThread({ projectId, prompt: "hello", workspace: "local", permissionMode });
    await waitFor(() => backend.getThread(t.id)?.status === "idle", "fixture thread");
    return t.id;
  }
  const owner = await thread();
  const tools = nimisMcp(backend, owner);
  const input: ScheduleInput = {
    projectId, name: "morning", prompt: "report", threadId: null, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" },
  };
  const create = { requestId: "abc", input };
  async function call(name: NimisToolName, args: Record<string, unknown>) {
    const result = await tools.call(name, args);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return { dir, backend, store, thread, projectId, owner, create, input, call, tools, due: (at: number) => {
    clock = at;
    return backend.runDueSchedules();
  } };
}

function revision(s: { id: string; updatedAt: number }) {
  return { id: s.id, expectedUpdatedAt: s.updatedAt };
}

it("lets the user pause during a regular delegated launch before the thread is created", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  const run = t.backend.runScheduleNow(s.id);
  t.backend.setSchedulePaused(s.id, true);
  await expect(run).rejects.toThrow(/changed/);
  expect(t.store.getSchedule(s.id)?.paused).toBe(true);
  expect(t.backend.listThreads()).toHaveLength(1);
  t.backend.shutdown();
});

it("reports a missed time on resume without hiding the last dispatch", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  const { threadId } = await t.call("run_schedule_now", revision(s));
  const list = async () => (await t.call("list_schedules", { projectId: t.projectId })).schedules[0];
  const paused = await t.call("set_schedule_paused", { ...revision(await list()), paused: true });
  await t.due(s.nextRunAt + 1000);
  const resumed = await t.call("set_schedule_paused", { ...revision(paused), paused: false });
  expect(resumed.skippedAt).toBe(s.nextRunAt);
  expect(await list()).toMatchObject({ skippedAt: s.nextRunAt, lastThreadId: threadId, failed: false });
  t.backend.shutdown();
});

it("uses native timing, preserves pause and consumes revisions even with a frozen clock", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  expect(await t.call("preview_schedule", { when: t.input.when })).toMatchObject({ timeZone: s.timeZone, nextRunAt: s.nextRunAt });
  const pause = await t.call("set_schedule_paused", { ...revision(s), paused: true });
  expect(pause.nextRunAt).toBeNull();
  await expect(t.call("delete_schedule", revision(s))).rejects.toThrow(/changed/);
  const edit = await t.call("update_schedule", { ...revision(pause), input: { ...t.input, prompt: "updated" } });
  expect(edit.paused).toBe(true);
  const run = t.call("run_schedule_now", revision(edit));
  await expect(t.call("run_schedule_now", revision(edit))).rejects.toThrow(/changed/);
  const { threadId } = await run;
  expect(t.backend.getThread(threadId)?.parentId).toBe(t.owner);
  const [after] = (await t.call("list_schedules", { projectId: t.projectId })).schedules;
  expect(after).toMatchObject({ managed: true, paused: true, lastThreadId: threadId });
  await expect(t.call("run_schedule_now", revision(edit))).rejects.toThrow(/changed/);
  const resumed = await t.call("set_schedule_paused", { ...revision(after), paused: false });
  expect(resumed.nextRunAt).toBe(s.nextRunAt);
  await t.call("delete_schedule", revision(resumed));
  await expect(t.call("create_schedule", t.create)).rejects.toThrow(/already used/);
  expect(t.backend.listSchedules()).toEqual([]);
});

it("rejects invalid, duplicate, aborted and overprivileged requests", async () => {
  const t = await fixture();
  for (const patch of [
    { prompt: " " }, { when: { kind: "once", at: 1 } }, { when: { kind: "cron", cron: "0 0 31 2 *" } },
    { permissionMode: "bypassPermissions" }, { threadId: "gone" }, { projectId: "gone" }, { id: "injected" },
  ]) await expect(t.call("create_schedule", { ...t.create, input: { ...t.input, ...patch } })).rejects.toThrow();
  expect((await t.tools.call("create_schedule", t.create, { signal: AbortSignal.abort() })).isError).toBe(true);
  const s = await t.call("create_schedule", t.create);
  await expect(t.call("create_schedule", { ...t.create, requestId: "other" })).rejects.toThrow(/already/);
  t.store.updateThread(t.owner, { permissionMode: "bypassPermissions" });
  await expect(t.call("update_schedule", { ...revision(s), input: { ...t.input, permissionMode: "bypassPermissions" } })).rejects.toThrow(/permissions/);
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
  expect(t.backend.listThreads()).toHaveLength(1);
});

it("checks actual target mode on create, update, resume, manual and timer runs", async () => {
  const t = await fixture();
  const threadId = await t.thread("bypassPermissions");
  const input = { ...t.input, threadId };
  await expect(t.call("create_schedule", { ...t.create, input })).rejects.toThrow(/permissions/);
  const s = await t.call("create_schedule", t.create);
  await expect(t.call("update_schedule", { ...revision(s), input })).rejects.toThrow(/permissions/);
  t.store.updateThread(threadId, { permissionMode: "auto" });
  const updated = await t.call("update_schedule", { ...revision(s), input });
  t.store.updateThread(threadId, { permissionMode: "bypassPermissions" });
  await expect(t.call("run_schedule_now", revision(updated))).rejects.toThrow(/permissions/);
  await t.due(updated.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
  const paused = t.backend.setSchedulePaused(s.id, true);
  await expect(t.call("set_schedule_paused", { ...revision(paused), paused: false })).rejects.toThrow(/permissions/);
  t.store.updateThread(threadId, { permissionMode: "auto" });
  await t.call("run_schedule_now", revision(paused));
  expect(JSON.stringify(t.backend.getEvents(threadId))).toContain("Sent by another Nimis thread, id " + t.owner);
});

it("shows UI and other owners' schedules in full, but changes them only as asked", async () => {
  const t = await fixture();
  const native = t.backend.createSchedule({ ...t.input, name: "", prompt: "visible" });
  t.store.saveSchedule({ ...native, lastError: "visible error" });
  expect((await t.call("list_schedules", { projectId: t.projectId })).schedules).toEqual([expect.objectContaining({
    id: native.id, managed: false, user: true, name: "visible", prompt: "visible", lastError: "visible error", failed: true,
    threadId: null, permissionMode: t.input.permissionMode, workspace: t.input.workspace, model: t.input.model, effort: t.input.effort,
  })]);
  await expect(t.call("delete_schedule", revision(native))).rejects.toThrow(/cannot manage/);
  const s = await t.call("create_schedule", t.create);
  expect((await nimisMcp(t.backend, await t.thread()).call("delete_schedule", revision(s))).isError).toBe(true);
  const edited = t.backend.updateSchedule(s.id, t.input);
  await expect(t.call("run_schedule_now", revision(edited))).rejects.toThrow(/cannot manage/);
});

it("rechecks the creator after async project lookup, and after reopening the database", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  const pending = t.call("run_schedule_now", revision(s));
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await expect(pending).rejects.toThrow(/permissions/);
  t.backend.shutdown();
  const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => s.nextRunAt } });
  await waitFor(() => reopened.backend.listSchedules()[0].lastRunAt === s.nextRunAt, "catch-up");
  expect(reopened.backend.listSchedules()[0].lastError).toMatch(/permissions/);
  expect(reopened.backend.listThreads()).toHaveLength(1);
});

it("can retarget a repository schedule to its creator without changing project or permission limits", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  const input = { ...t.input, threadId: t.owner };
  await expect(t.call("update_schedule", { ...revision(s), input: { ...input, permissionMode: "plan" } })).rejects.toThrow(/permissions/);
  const updated = await t.call("update_schedule", { ...revision(s), input });
  await expect(t.call("settle_thread", {})).rejects.toThrow(/Pending work/);
  await t.due(updated.nextRunAt);
  expect(t.backend.listSchedules()[0]).toMatchObject({ lastThreadId: t.owner, lastError: null });
  expect(t.backend.listThreads()).toHaveLength(1);
  const projectId = (await t.backend.addProject(makeRepo(join(t.dir, "other")))).id;
  await expect(t.call("create_schedule", { ...t.create, requestId: "other", input: { ...input, projectId } })).rejects.toThrow(/in this project/);
});

it("queues delegated work once for a busy target and rechecks permissions before sending", async () => {
  const t = await fixture();
  const threadId = await t.thread();
  const s = await t.call("create_schedule", { ...t.create, input: { ...t.input, threadId } });
  t.store.updateThread(threadId, { status: "running" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toBeNull();
  await t.due(t.backend.listSchedules()[0].nextRunAt!);
  expect(t.backend.getQueue(threadId).items).toHaveLength(1);
  t.backend.pauseForUser(threadId);
  t.store.updateThread(threadId, { status: "idle", permissionMode: "bypassPermissions" });
  t.backend.resumeQueue(threadId);
  expect(t.backend.getQueue(threadId).paused).toMatch(/permissions/);
  expect(t.backend.getQueue(threadId).items).toHaveLength(1);
});

it("never authorizes a second queued copy by widening and restoring a ceiling", async () => {
  const t = await fixture();
  const threadId = await t.thread("plan");
  const input = { ...t.input, threadId, permissionMode: "plan" as const };
  const s = await t.call("create_schedule", { ...t.create, input });
  t.backend.pauseForUser(threadId);
  await t.backend.runScheduleNow(s.id);
  t.backend.updateSchedule(s.id, { ...input, permissionMode: "auto" });
  await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/outdated/);
  expect(t.backend.getQueue(threadId).items[0].staleSchedule).toBe(true);
  t.backend.updateSchedule(s.id, input);
  expect(t.store.listQueue(threadId)).toHaveLength(1);
  expect(t.backend.getQueue(threadId).items[0].staleSchedule).toBeUndefined();
  t.backend.resumeQueue(threadId);
  expect(t.store.listQueue(threadId)).toHaveLength(0);
  t.backend.shutdown();
});

it("holds a delegated message while the user has paused the idle target's queue", async () => {
  const t = await fixture();
  const threadId = await t.thread();
  const s = await t.call("create_schedule", { ...t.create, input: { ...t.input, threadId } });
  t.backend.pauseForUser(threadId);
  await t.due(s.nextRunAt);
  expect(t.backend.getQueue(threadId).paused).toBeTruthy();
  expect(t.backend.getQueue(threadId).items).toHaveLength(1);
  t.backend.resumeQueue(threadId);
  expect(t.backend.getQueue(threadId).items).toHaveLength(0);
  expect(t.backend.listSchedules()[0]).toMatchObject({ lastThreadId: threadId, lastError: null });
});

it("keeps delegated work out of the previous scheduler's due query", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  const native = t.backend.createSchedule({ ...t.input, prompt: "native" });
  const db = new DatabaseSync(join(t.dir, "nimis.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT id FROM schedules WHERE paused = 0 AND next_run_at <= ?").all(s.nextRunAt)).toEqual([{ id: native.id }]);
    expect(t.backend.listSchedules().map((item) => item.nextRunAt)).toEqual([s.nextRunAt, s.nextRunAt]);
  } finally {
    db.close();
  }
});

it("fails closed after the owner settles", async () => {
  const t = await fixture();
  const s = await t.call("create_schedule", t.create);
  await expect(t.call("settle_thread", {})).rejects.toThrow(/Pending work/);
  await t.backend.settleThread(t.owner);
  await expect(t.call("delete_schedule", revision(s))).rejects.toThrow(/active owner/);
  await t.backend.updateSettings({ cleanUpAfterHours: 1 });
  await t.due(s.nextRunAt);
  await t.due(s.nextRunAt + 7200000);
  await t.backend.sweepSettled();
  expect(t.backend.getThread(t.owner)).toBeDefined();
  expect(t.backend.listSchedules()[0]).toMatchObject({ creatorId: t.owner, lastError: expect.stringMatching(/active owner/) });
  expect(t.backend.listThreads()).toHaveLength(1);
  t.backend.unsettleThread(t.owner);
  const [missed] = (await t.call("list_schedules", { projectId: t.projectId })).schedules;
  expect(missed.skipped).toBe(true);
  await t.call("run_schedule_now", revision(missed));
  expect(t.backend.listSchedules()[0].lastError).toBeNull();
});

it("keeps schedules when the user asks to settle their owner or destination", async () => {
  const t = await fixture();
  const target = await t.thread();
  const s = await t.call("create_schedule", { ...t.create, input: { ...t.input, threadId: target } });
  const own = t.backend.createSchedule({ ...t.input, name: "mine", threadId: target });
  const paused = t.backend.setSchedulePaused(t.backend.createSchedule({ ...t.input, name: "later", threadId: target }).id, true);
  await expect(t.call("settle_thread", { threadId: target })).rejects.toThrow(/Pending work/);
  t.backend.sendUserMessage(t.owner, "slow");
  const settled = await t.tools.call("settle_thread", { threadId: target, userRequested: true });
  expect(settled.content[0].text.split("\n")).toEqual(["Settled.", "Left as is:",
    `- Schedule "morning" (${s.id}, with thread ${t.owner}) is kept. Its runs are skipped while this thread is settled.`,
    `- Schedule "mine" (${own.id}) is kept. It reopens this thread when it next runs.`,
    `- Schedule "later" (${paused.id}) is kept. It's paused.`]);
  await t.backend.interruptThread(t.owner);
  await waitFor(() => t.backend.getThread(t.owner)?.status === "idle", "the stopped turn");
  const other = await t.thread();
  t.backend.sendUserMessage(other, "slow");
  const owner = await nimisMcp(t.backend, other).call("settle_thread", { threadId: t.owner, userRequested: true });
  expect(owner.content[0].text).toBe(`Settled.\nLeft as is:\n- Schedule "morning" (${s.id}, with thread ${target}) is kept. Its runs are skipped while its owner is settled.`);
  expect(t.backend.listSchedules().map(item => item.id).sort()).toEqual([s.id, own.id, paused.id].sort());
});

it("reserves provider approvals for every schedule mutation to the user and revalidates replacement arguments", async () => {
  const t = await fixture();
  const entries = t.tools.server().tools.filter((tool) => tool.name.includes("schedule"));
  expect(entries).toHaveLength(7);
  for (const entry of entries) {
    const writes = !["list_schedules", "preview_schedule"].includes(entry.name);
    expect(isScheduleMutation("mcp__nimis__" + entry.name)).toBe(writes);
    expect(!!entry.readOnly).toBe(!writes);
  }
  // Cached definitions may still send the retired confirm flag. Both paths ignore it.
  const server = async (name: string, args: Record<string, unknown>) => {
    const reply = (await entries.find((entry) => entry.name === name)!.run(args, {})).content[0];
    if (reply.type !== "text") throw new Error("Missing schedule reply");
    return JSON.parse(reply.text);
  };
  const cached = await server("create_schedule", { ...t.create, confirm: true });
  const updated = await server("update_schedule", { ...revision(cached), confirm: true, input: { ...t.input, prompt: "server" } });
  const direct = await t.call("update_schedule", { ...revision(updated), confirm: true, input: { ...t.input, prompt: "direct" } });
  expect(t.backend.listSchedules()[0].prompt).toBe("direct");
  expect(await t.call("delete_schedule", { ...revision(direct), confirm: true })).toEqual({ deleted: cached.id });
  const again = await t.call("create_schedule", { ...t.create, requestId: "direct", confirm: true });
  expect(again.id).not.toBe(cached.id);
  expect(t.backend.pendingApprovals()).toEqual([]);
});

it("rejects schedule changes from a stopped caller and a creator whose mode dropped", async () => {
  const t = await fixture();
  const target = await t.thread();
  const s = await t.call("create_schedule", { ...t.create, input: { ...t.input, threadId: target } });
  // An explicit stop ends the turn's authority for every schedule mutation.
  const { interrupted } = t.backend as unknown as { interrupted: Set<string> };
  interrupted.add(t.owner);
  await expect(t.call("create_schedule", { ...t.create, requestId: "stopped" })).rejects.toThrow(/unavailable/);
  for (const [name, args] of [
    ["update_schedule", { ...revision(s), input: t.input }], ["set_schedule_paused", { ...revision(s), paused: true }],
    ["run_schedule_now", revision(s)], ["delete_schedule", revision(s)],
  ] as const) await expect(t.call(name, args)).rejects.toThrow(/unavailable/);
  interrupted.delete(t.owner);
  // The creator's current mode still bounds the schedule.
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await expect(t.call("update_schedule", { ...revision(s), input: { ...t.input, threadId: target } })).rejects.toThrow(/permissions/);
  await expect(t.call("run_schedule_now", revision(s))).rejects.toThrow(/permissions/);
  expect(t.backend.listSchedules()).toHaveLength(1);
});

it("applies requested cross-project schedules without a second prompt, then isolates ownership and rechecks the ceiling", async () => {
  const t = await fixture();
  const projectId = (await t.backend.addProject(makeRepo(join(t.dir, "other")))).id;
  const input = { ...t.input, projectId };
  const args = { ...t.create, input };
  // The request is the decision, as for a schedule in the caller's own repository.
  const s = await t.call("create_schedule", args);
  expect(t.backend.pendingApprovals()).toEqual([]);
  const replaced = await t.call("update_schedule", { ...revision(s), input: { ...input, prompt: "replace" } });
  expect(t.backend.pendingApprovals()).toEqual([]);
  expect(t.backend.listSchedules()[0]).toMatchObject({ prompt: "replace", updatedAt: replaced.updatedAt });
  // Cross-project replacement still can't move the schedule or exceed the creator's mode.
  await expect(t.call("update_schedule", { ...revision(replaced), input: { ...input, projectId: t.projectId } })).rejects.toThrow(/project/);
  await expect(t.call("update_schedule", { ...revision(replaced), input: { ...input, permissionMode: "bypassPermissions" } })).rejects.toThrow(/permissions/);
  expect((await t.call("list_schedules", { projectId })).schedules).toMatchObject([{ managed: true }]);
  const other = await t.thread();
  expect(t.backend.scheduleTools.listFor(other, projectId)).toEqual([expect.objectContaining({ id: s.id, managed: false, user: false, prompt: "replace" })]);
  expect(() => t.backend.scheduleTools.deleteFor(other, s.id, s.updatedAt)).toThrow(/manage/);
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
});

async function followUpFixture() {
  const t = await fixture();
  const primary = await t.backend.createAssistant({ permissionMode: "auto" });
  const role = t.backend.createTemplate({ kind: "role", projectId: t.projectId, name: "Reports", text: "Summarize.",
    workspace: null, permissionMode: null, effort: null, model: null });
  const input = { projectId: t.projectId, name: "Follow up", prompt: "Daily report", when: t.input.when,
    primaryId: primary.id, workspace: "local", threadId: null, condition: "ready", delivery: "worker", roleId: role.id };
  const schedule = () => t.call("create_schedule", { requestId: "daily", input });
  return { ...t, primary, role, input, schedule };
}

it("runs a managed follow-up for its busy creator once per revision, preserving sender and pause", async () => {
  const t = await followUpFixture();
  const { roleId, ...base } = t.input;
  const input = { ...base, threadId: t.owner, delivery: "assistant" };
  const s = await t.call("create_schedule", { requestId: "self", input });
  const paused = await t.call("set_schedule_paused", { ...revision(s), paused: true });
  t.store.updateThread(t.primary.id, { status: "running" });
  t.store.updateThread(t.owner, { status: "running" });
  expect(await t.call("run_schedule_now", revision(paused))).toEqual({ threadId: t.primary.id });
  await expect(t.call("run_schedule_now", revision(paused))).rejects.toThrow(/changed/);
  expect(t.store.listQueue(t.primary.id)).toMatchObject([{ text: expect.stringContaining(t.owner), origin: { scheduled: { id: s.id } } }]);
  expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null, lastThreadId: t.primary.id });
  t.backend.shutdown();
});

it("keeps a queued one-off's creator active until the user removes it, even across a downgrade", async () => {
  const t = await followUpFixture();
  const { roleId, ...base } = t.input;
  const input = { ...base, delivery: "assistant", when: { kind: "once", at: Date.now() + 60000 } };
  const s = await t.call("create_schedule", { requestId: "once", input });
  t.backend.pauseForUser(t.primary.id);
  await t.due(s.nextRunAt);
  const [message] = t.store.listQueue(t.primary.id);
  expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: null, queuedThreadId: t.primary.id });
  expect(t.backend.scheduleTools.hasActiveDelegation(t.owner)).toBe(true);
  expect(t.backend.scheduleTools.needsThread(t.owner)).toBe(true);
  await expect(t.call("settle_thread", {})).rejects.toThrow(/Pending work/);
  expect(() => t.store["db"].prepare("DELETE FROM queued_messages WHERE id = ? AND thread_id = ? RETURNING id")
    .get(message.id, t.primary.id)).toThrow(/Update Nimis/);
  t.backend.removeQueuedMessage(message.id);
  expect(t.backend.scheduleTools.hasActiveDelegation(t.owner)).toBe(false);
  expect(t.backend.scheduleTools.needsThread(t.owner)).toBe(false);
  expect(t.backend.listSchedules()[0].queuedThreadId).toBeUndefined();
  t.backend.shutdown();
});

it("keeps delegated checks dormant on older builds and rechecks creator permissions on startup", async () => {
  const t = await followUpFixture();
  const s = await t.schedule();
  const db = new DatabaseSync(join(t.dir, "nimis.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT next_run_at, delegated_next_run_at, idle_check_at, assistant_check_at, delegated_check_at FROM schedules").get())
      .toEqual({ next_run_at: null, delegated_next_run_at: null, idle_check_at: null, assistant_check_at: null, delegated_check_at: s.nextRunAt });
  } finally {
    db.close();
  }
  await expect(t.call("settle_thread", {})).rejects.toThrow(/Pending work/);
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  t.backend.shutdown();
  const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => s.nextRunAt } });
  expect(reopened.backend.listSchedules()[0]).toMatchObject({ paused: true, lastThreadId: null, lastError: expect.stringMatching(/permissions/) });
  reopened.backend.shutdown();
});

it.each(["stopped", "private", "settled", "role", "deleted role", "missing delegation", "disabled", "setup"] as const)(
  "never falls back from a delegated role after a change at dispatch (%s)", async reason => {
    const t = await followUpFixture();
    const { backend, store, primary, owner, role } = t;
    const s = await t.schedule();
    if (reason === "stopped") {
      backend["interrupted"].add(owner);
      await expect(t.call("delete_schedule", revision(s))).rejects.toThrow(/unavailable/);
    }
    if (reason === "private") store["db"].prepare("UPDATE threads SET privacy = 'private' WHERE id = ?").run(primary.id);
    if (reason === "settled") await backend.settleThread(owner);
    if (reason === "role") backend.updateTemplate(role.id, { permissionMode: "plan" });
    if (reason === "deleted role") backend.deleteTemplate(role.id);
    if (reason === "missing delegation") store["db"].prepare("DELETE FROM schedule_delegations WHERE schedule_id = ?").run(s.id);
    if (reason === "disabled") await backend.manageAssistant(primary.id, "disable");
    const running = t.due(s.nextRunAt);
    if (reason === "setup") store.updateThread(owner, { permissionMode: "plan" });
    await running;
    expect(store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null, lastThreadId: null, lastError: expect.any(String) });
    expect(backend.listThreads().every(item => item.id === primary.id || item.id === owner)).toBe(true);
    backend.shutdown();
  });

it("starts what a hidden thread scheduled hidden, also when the assistant delivers it", async () => {
  const t = await followUpFixture();
  t.backend.setHideFromComputers(t.owner, true);
  const ran = async (s: { id: string; nextRunAt: number }) => {
    await t.due(s.nextRunAt);
    const id = t.store.getSchedule(s.id)!.lastThreadId!;
    return t.store.getThread(id)!;
  };
  const delivered = await ran(await t.schedule());
  expect(delivered).toMatchObject({ parentId: t.primary.id, hideFromComputers: true });
  t.backend.shutdown();
});

it("honors role and creator limits, locks local edits and never reuses a creation request", async () => {
  const t = await followUpFixture();
  t.backend.updateTemplate(t.role.id, { permissionMode: "plan" });
  await expect(t.schedule()).rejects.toThrow(/role limit/);
  t.backend.updateTemplate(t.role.id, { permissionMode: null });
  const s = await t.schedule();
  const paused = await t.call("set_schedule_paused", { ...revision(s), paused: true });
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await expect(t.call("set_schedule_paused", { ...revision(paused), paused: false })).rejects.toThrow(/permissions/);
  t.store.updateThread(t.owner, { permissionMode: "bypassPermissions" });
  t.store.updateThread(t.primary.id, { permissionMode: "bypassPermissions" });
  await expect(t.call("update_schedule", { ...revision(paused), input: t.input })).rejects.toThrow(/permissions/);
  t.store.updateThread(t.primary.id, { permissionMode: "auto" });
  const local = t.backend.updateSchedule(s.id, { ...t.store.getSchedule(s.id)!, name: "Local edit" });
  // Edited in Schedules, the follow-up is the user's: listed in full, changed only with userRequested.
  expect(t.backend.scheduleTools.listFor(t.owner, t.projectId)).toEqual([expect.objectContaining({ id: s.id, managed: false, user: true, name: "Local edit" })]);
  await expect(t.call("delete_schedule", revision(local))).rejects.toThrow(/manage/);
  t.backend.deleteSchedule(s.id);
  await expect(t.schedule()).rejects.toThrow(/already used/);
  t.backend.shutdown();
});

it("waits for the watched thread, rechecks its mode and delivers once to the exact thread", async () => {
  const t = await followUpFixture();
  const threadId = await t.thread();
  const { roleId, ...base } = t.input;
  const input = { ...base, threadId, delivery: "thread", when: { kind: "idle" } };
  const s = await t.call("create_schedule", { requestId: "idle", input });
  t.store.updateThread(threadId, { status: "running" });
  await expect(t.call("run_schedule_now", revision(s))).rejects.toThrow(/not ready/);
  await t.due(s.nextRunAt);
  const waiting = t.store.getSchedule(s.id)!;
  expect(waiting.nextRunAt).toBeGreaterThan(s.nextRunAt);
  expect(t.backend.getQueue(threadId).items).toEqual([]);
  t.store.updateThread(threadId, { status: "idle", permissionMode: "bypassPermissions" });
  await t.due(waiting.nextRunAt!);
  const paused = t.store.getSchedule(s.id)!;
  expect(paused).toMatchObject({ paused: true, lastThreadId: null });
  t.store.updateThread(threadId, { permissionMode: "auto" });
  const resumed = await t.call("set_schedule_paused", { ...revision(paused), paused: false });
  expect(t.backend.scheduleTools.listFor(t.owner, t.projectId)).toMatchObject([{ paused: false, failed: false }]);
  await t.due(resumed.nextRunAt);
  await t.due(resumed.nextRunAt + 60_000);
  expect(t.store.getSchedule(s.id)).toMatchObject({ lastThreadId: threadId, nextRunAt: null, lastError: null });
  expect(JSON.stringify(t.backend.getEvents(threadId)).match(/Daily report/g)).toHaveLength(1);
  t.backend.shutdown();
});

it.each(["resume", "stop"])("waits for a separate creator to recover before overdue work (%s)", async action => {
  const t = await followUpFixture();
  const { id } = await t.backend.createThread({ projectId: t.projectId, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
  await waitFor(() => t.backend.pendingApprovals().length === 1, "approval");
  const reply = await nimisMcp(t.backend, id).call("create_schedule", { requestId: "daily", input: t.input });
  expect(reply.isError).toBeFalsy();
  const [s] = t.backend.listSchedules();
  t.backend.shutdown();
  let now = s.nextRunAt!;
  const restart = () => makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => now } });
  const second = await restart();
  expect(second.store.getSchedule(s.id)).toMatchObject({ paused: false, nextRunAt: now + 60_000, lastThreadId: null });
  expect(second.runnersCreated()).toBe(0);
  now += 60_000;
  if (action === "resume") {
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "resumed tool");
    second.backend.resolveApproval(second.backend.pendingApprovals()[0].id, true);
    await waitFor(() => second.statusOf(id) === "idle", "resumed creator");
    await second.backend.runDueSchedules();
    const ran = second.store.getSchedule(s.id)!;
    expect(ran).toMatchObject({ paused: false, lastThreadId: expect.any(String), lastError: null });
    expect(ran.nextRunAt).toBeGreaterThan(now);
    expect(second.backend.getThread(ran.lastThreadId!)?.parentId).toBe(t.primary.id);
    second.backend.shutdown();
    return;
  }
  await second.backend.interruptThread(id);
  expect(second.backend.getEvents(id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/stopped before it resumed/) });
  second.backend.shutdown();
  const third = await restart();
  expect(third.store.getSchedule(s.id)).toMatchObject({ paused: true, lastThreadId: null, lastError: expect.stringMatching(/creator/i) });
  expect(third.runnersCreated()).toBe(0);
  third.backend.shutdown();
});

it("keeps a recurring role destination reserved while its worker starts", async () => {
  const t = await followUpFixture();
  const threadId = await t.thread();
  const input = { ...t.input, threadId };
  const s = await t.call("create_schedule", { requestId: "daily", input });
  t.backend.sendUserMessage(t.owner, "slow");
  const running = t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0]).toMatchObject({ launching: true, nextRunAt: null });
  const retry = t.call("create_schedule", { requestId: "second", input });
  const listing = t.call("list_schedules", { projectId: t.projectId });
  await Promise.all([
    expect(retry).rejects.toThrow(/already sends/),
    expect(t.call("settle_thread", {})).rejects.toThrow(/Pending work/),
    expect(t.call("settle_thread", { threadId })).rejects.toThrow(/Pending work/),
    expect(t.call("settle_thread", { threadId, userRequested: true })).rejects.toThrow(/schedule is starting work/),
  ]);
  expect(t.backend.getThread(threadId)?.settledAt).toBeNull();
  expect((await listing).schedules).toMatchObject([{ launching: true, nextRunAt: null }]);
  await running;
  expect(t.backend.listSchedules()).toMatchObject([{ id: s.id, lastError: null, lastThreadId: expect.any(String) }]);
  expect(t.store.getSchedule(s.id)!.nextRunAt).toBeGreaterThan(s.nextRunAt);
  t.backend.shutdown();
});

it.each(["missing", "replaced", "during setup"])("keeps worker dispatch bound to the registered directory (%s)", async reason => {
  const t = await followUpFixture();
  const path = t.store.getProject(t.projectId)!.path;
  const moved = path + "-moved";
  renameSync(path, moved);
  const denied = await t.tools.call("create_schedule", { requestId: "daily", input: t.input });
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).not.toContain(path);
  expect(t.backend.listSchedules()).toEqual([]);
  renameSync(moved, path);
  const s = await t.schedule();
  const running = reason === "during setup" && t.due(s.nextRunAt);
  renameSync(path, moved);
  if (reason === "replaced") mkdirSync(path);
  await (running || t.due(s.nextRunAt));
  const paused = t.store.getSchedule(s.id)!;
  expect(paused).toMatchObject({ paused: true, lastThreadId: null, nextRunAt: null, lastError: expect.any(String) });
  expect(paused.lastError).not.toContain(path);
  expect(t.backend.listThreads().every(item => item.id === t.primary.id || item.id === t.owner)).toBe(true);
  t.backend.shutdown();
});

it.each(["creating", "allocated", "unchanged"])("pins a watched worktree across restart (%s)", async stage => {
  const t = await followUpFixture();
  const { backend, projectId, primary } = t;
  const watched = await backend.createThread({ projectId, prompt: "first", workspace: "worktree", permissionMode: "auto" });
  const ready = () => waitFor(() => backend.getThread(watched.id)?.status === "idle", "watched worktree");
  if (stage === "allocated") await ready();
  else expect(backend.getThread(watched.id)?.worktreePath).toBeNull();
  const input = { name: "Watch", projectId, threadId: watched.id, prompt: "Deliver once", primaryId: primary.id,
    when: { kind: "idle" }, workspace: "local", condition: "ready", delivery: "thread" };
  const saved = await t.call("create_schedule", { requestId: "worktree", input });
  await ready();
  const cwd = backend.getThread(watched.id)!.worktreePath!;
  expect(cwd).toBeTruthy();
  backend.shutdown();
  if (stage !== "unchanged") {
    renameSync(cwd, cwd + "-moved");
    mkdirSync(cwd);
  }
  const restarted = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => saved.nextRunAt } });
  if (stage === "unchanged") {
    expect(restarted.store.getSchedule(saved.id)).toMatchObject({ lastThreadId: watched.id, nextRunAt: null, lastError: null });
    expect(restarted.backend.getEvents(watched.id).filter(({ event }) => event.kind === "user" && event.text.includes("Deliver once"))).toHaveLength(1);
    restarted.backend.shutdown();
    return;
  }
  expect(restarted.store.getSchedule(saved.id)).toMatchObject({ paused: true, lastThreadId: null, nextRunAt: null });
  expect(restarted.backend.getQueue(watched.id).items).toEqual([]);
  expect(JSON.stringify(restarted.backend.getEvents(watched.id))).not.toContain("Deliver once");
  expect(() => restarted.backend.setSchedulePaused(saved.id, false)).toThrow(/changed/);
  restarted.backend.shutdown();
});

it("resumes a recurring role at its next check without offering a missed manual run", async () => {
  const t = await followUpFixture();
  const s = await t.schedule();
  const paused = await t.call("set_schedule_paused", { ...revision(s), paused: true });
  await t.due(s.nextRunAt + 1000);
  const resumed = await t.call("set_schedule_paused", { ...revision(paused), paused: false });
  expect(resumed.nextRunAt).toBeGreaterThan(s.nextRunAt + 1000);
  expect(resumed).not.toHaveProperty("skippedAt");
  expect(t.store.getSchedule(s.id)?.lastThreadId).toBeNull();
  t.backend.shutdown();
});

it("changes the user's own schedules and creates idle follow-ups only with userRequested, in any turn", async () => {
  const t = await fixture();
  const mine = t.backend.createSchedule({ ...t.input, name: "mine", permissionMode: "bypassPermissions" });
  const other = await t.thread();
  const theirs = await nimisMcp(t.backend, other).call("create_schedule", { ...t.create, requestId: "theirs", input: { ...t.input, prompt: "theirs" } });
  const delegated = JSON.parse(theirs.content[0].text);
  const user = async () => (await t.call("list_schedules", { projectId: t.projectId })).schedules.find((s: { id: string }) => s.id === mine.id);
  expect(await user()).toMatchObject({ managed: false });
  await expect(t.call("set_schedule_paused", { ...revision(mine), paused: true })).rejects.toThrow(/cannot manage.*userRequested/);
  await expect(t.call("update_schedule", { ...revision(mine), input: { ...t.input, prompt: "changed" } })).rejects.toThrow(/cannot manage.*userRequested/);

  // A higher-permission user schedule can be paused and resumed; edits keep the new run's permission cap.
  const paused = await t.call("set_schedule_paused", { ...revision(mine), paused: true, userRequested: true });
  expect(paused).toMatchObject({ paused: true, nextRunAt: null });
  const resumed = await t.call("set_schedule_paused", { ...revision(paused), paused: false, userRequested: true });
  expect(resumed.paused).toBe(false);
  await expect(t.call("update_schedule", { ...revision(resumed), input: { ...t.input, permissionMode: "bypassPermissions" }, userRequested: true })).rejects.toThrow(/exceeds delegated permissions/);
  const edited = await t.call("update_schedule", { ...revision(resumed), input: { ...t.input, name: "mine", prompt: "changed" }, userRequested: true });
  expect(t.backend.listSchedules().find((s) => s.id === mine.id)).toMatchObject({ prompt: "changed", permissionMode: "auto" });
  // Another agent's schedule: refused without the flag, changed with it, and an edit makes it the user's.
  await expect(t.call("set_schedule_paused", { id: delegated.id, expectedUpdatedAt: delegated.updatedAt, paused: true })).rejects.toThrow(/cannot manage/);
  const theirsPaused = await t.call("set_schedule_paused", { id: delegated.id, expectedUpdatedAt: delegated.updatedAt, paused: true, userRequested: true });
  expect(theirsPaused.paused).toBe(true);
  await expect(t.call("update_schedule", { ...revision(theirsPaused), input: { ...t.input, permissionMode: "bypassPermissions" }, userRequested: true })).rejects.toThrow(/exceeds delegated permissions/);
  // Nor beyond its creator's, even from a thread allowed more: it still runs as its creator.
  const wider = nimisMcp(t.backend, await t.thread("bypassPermissions"));
  const raised = await wider.call("update_schedule", { ...revision(theirsPaused), input: { ...t.input, prompt: "theirs", permissionMode: "bypassPermissions" }, userRequested: true });
  expect(raised.isError && raised.content[0].text).toMatch(/exceeds delegated permissions/);
  const theirsEdited = await t.call("update_schedule", { ...revision(theirsPaused), input: { ...t.input, prompt: "theirs changed" }, userRequested: true });
  expect(t.store.scheduleDelegation(delegated.id)).toMatchObject({ owner: other, edited: 1 });
  expect(await t.call("delete_schedule", { ...revision(theirsEdited), userRequested: true })).toEqual({ deleted: delegated.id });
  expect(await t.call("delete_schedule", { ...revision(edited), userRequested: true })).toEqual({ deleted: mine.id });
  // Another agent's schedule above the caller's mode can be paused, but not resumed by it.
  const higher = await nimisMcp(t.backend, await t.thread("bypassPermissions")).call("create_schedule", { ...t.create, requestId: "higher", input: { ...t.input, prompt: "higher", permissionMode: "bypassPermissions" } });
  const higherPaused = await t.call("set_schedule_paused", { ...revision(JSON.parse(higher.content[0].text)), paused: true, userRequested: true });
  await expect(t.call("set_schedule_paused", { ...revision(higherPaused), paused: false, userRequested: true })).rejects.toThrow(/exceeds delegated permissions/);

  // Idle follow-ups without an assistant: refused by default, the user's own schedule with the flag.
  const target = await t.thread();
  const idle = { ...t.input, name: "when idle", threadId: target, when: { kind: "idle" } };
  await expect(t.call("create_schedule", { requestId: "idle", input: idle })).rejects.toThrow(/Idle follow-ups.*userRequested/);
  const follow = await t.call("create_schedule", { requestId: "idle", input: idle, userRequested: true });
  expect(t.store.scheduleDelegation(follow.id)).toBeFalsy();
  expect(t.backend.listSchedules().find((s) => s.id === follow.id)).toMatchObject({ when: { kind: "idle" }, threadId: target });
  // A retry doesn't make a second one.
  await expect(t.call("create_schedule", { requestId: "idle", input: idle, userRequested: true })).rejects.toThrow(/already sends/);

  // Plan mode still can't reach the user's schedules.
  const plan = nimisMcp(t.backend, await t.thread("plan"));
  const refused = await plan.call("set_schedule_paused", { ...revision(t.backend.listSchedules().find((s) => s.id === follow.id)!), paused: true, userRequested: true });
  expect(refused.content[0].text).toMatch(/plan mode/);
});

it("takes a follow-up that an older linked computer says isn't a briefing, and refuses a briefing", async () => {
  const t = await fixture();
  const primary = await t.backend.createAssistant({ permissionMode: "auto" });
  const input = { name: "Watch", projectId: t.projectId, threadId: null, prompt: "Report", primaryId: primary.id, when: t.input.when,
    workspace: "local", condition: "ready", delivery: "assistant" };
  const ask = (briefing: boolean) => receiveSchedule(t.backend, t.owner, "create_schedule", { requestId: "old", input: { ...input, briefing } });
  expect(() => ask(true)).toThrow(/briefing/);
  expect(t.backend.listSchedules()).toEqual([]);
  await ask(false);
  expect(t.backend.listSchedules()).toMatchObject([{ name: "Watch" }]);
  t.backend.shutdown();
});
