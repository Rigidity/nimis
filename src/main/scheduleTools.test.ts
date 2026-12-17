import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import { isScheduleMutation, nimisMcp, type NimisToolName } from "./mcp";
import type { PermissionMode, ScheduleInput } from "@shared/types";

async function fixture() {
  let clock = Date.now();
  const { backend, store, project, dir } = await makeProject({ backend: { scheduleTimer: false, sweepIntervalMs: 0, now: () => clock } });
  const projectId = project.id;
  async function thread(permissionMode: PermissionMode = "default") {
    const t = await backend.createThread({ projectId, prompt: "hello", workspace: "local", permissionMode });
    await waitFor(() => backend.getThread(t.id)?.status === "idle", "fixture thread");
    return t.id;
  }
  const owner = await thread();
  const tools = nimisMcp(backend, owner);
  const input: ScheduleInput = {
    projectId, name: "morning", prompt: "report", threadId: null, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "default", effort: "low", when: { kind: "cron", cron: "@daily" },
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
    { permissionMode: "auto" }, { threadId: t.owner }, { projectId: "gone" }, { id: "injected" },
  ]) await expect(t.call("create_schedule", { ...t.create, input: { ...t.input, ...patch } })).rejects.toThrow();
  expect((await t.tools.call("create_schedule", t.create, { signal: AbortSignal.abort() })).isError).toBe(true);
  const s = await t.call("create_schedule", t.create);
  await expect(t.call("create_schedule", { ...t.create, requestId: "other" })).rejects.toThrow(/already/);
  t.store.updateThread(t.owner, { permissionMode: "auto" });
  await expect(t.call("update_schedule", { ...revision(s), input: { ...t.input, permissionMode: "auto" } })).rejects.toThrow(/permissions/);
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
  expect(t.backend.listThreads()).toHaveLength(1);
});

it("checks actual target mode on create, update, resume, manual and timer runs", async () => {
  const t = await fixture();
  const threadId = await t.thread("auto");
  const input = { ...t.input, threadId };
  await expect(t.call("create_schedule", { ...t.create, input })).rejects.toThrow(/permissions/);
  const s = await t.call("create_schedule", t.create);
  await expect(t.call("update_schedule", { ...revision(s), input })).rejects.toThrow(/permissions/);
  t.store.updateThread(threadId, { permissionMode: "default" });
  const updated = await t.call("update_schedule", { ...revision(s), input });
  t.store.updateThread(threadId, { permissionMode: "auto" });
  await expect(t.call("run_schedule_now", revision(updated))).rejects.toThrow(/permissions/);
  await t.due(updated.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
  const paused = t.backend.setSchedulePaused(s.id, true);
  await expect(t.call("set_schedule_paused", { ...revision(paused), paused: false })).rejects.toThrow(/permissions/);
  t.store.updateThread(threadId, { permissionMode: "default" });
  await t.call("run_schedule_now", revision(paused));
  expect(JSON.stringify(t.backend.getEvents(threadId))).toContain("Sent by another Nimis thread, id " + t.owner);
});

it("protects UI and other owners' definitions and redacts native names, prompts and errors", async () => {
  const t = await fixture();
  const native = t.backend.createSchedule({ ...t.input, name: "", prompt: "private" });
  t.store.saveSchedule({ ...native, lastError: "private error" });
  expect(JSON.stringify(await t.call("list_schedules", { projectId: t.projectId }))).not.toContain("private");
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

it("never leaves a delegated message in a busy target's queue", async () => {
  const t = await fixture();
  const threadId = await t.thread();
  const s = await t.call("create_schedule", { ...t.create, input: { ...t.input, threadId } });
  t.store.updateThread(threadId, { status: "running" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/busy/);
  expect(t.backend.getQueue(threadId).items).toHaveLength(0);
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
  await t.backend.updateSettings({ cleanUpSettled: true, cleanUpSettledAfterHours: 1 });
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
  (t.backend as unknown as { interrupted: Set<string> }).interrupted.add(t.owner);
  await expect(t.call("create_schedule", { ...t.create, requestId: "stopped" })).rejects.toThrow(/unavailable/);
  for (const [name, args] of [
    ["update_schedule", { ...revision(s), input: t.input }], ["set_schedule_paused", { ...revision(s), paused: true }],
    ["run_schedule_now", revision(s)], ["delete_schedule", revision(s)],
  ] as const) await expect(t.call(name, args)).rejects.toThrow(/unavailable/);
  (t.backend as unknown as { interrupted: Set<string> }).interrupted.delete(t.owner);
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
  await expect(t.call("update_schedule", { ...revision(replaced), input: { ...input, permissionMode: "auto" } })).rejects.toThrow(/permissions/);
  expect((await t.call("list_schedules", { projectId })).schedules).toMatchObject([{ managed: true }]);
  const other = await t.thread();
  expect(t.backend.scheduleTools.listFor(other, projectId)).toEqual([]);
  expect(() => t.backend.scheduleTools.deleteFor(other, s.id, s.updatedAt)).toThrow(/manage/);
  t.store.updateThread(t.owner, { permissionMode: "plan" });
  await t.due(s.nextRunAt);
  expect(t.backend.listSchedules()[0].lastError).toMatch(/permissions/);
});
