import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "@shared/providers";
import type { PlanUsage, ScheduleInput } from "@shared/types";
import { resetFakeUsage } from "../sandbox/fakeRunner";
import { withhold, makeBackend, makeProject, waitFor, legacyPrivateAssistant, rerunPermissionUpgrade } from "../test/helpers";
import { MAX_TIMER_MS, Scheduler } from "./schedules";
import { BRIEFING_CONTEXT_START } from "./resume";
import { Store } from "./db";
import { readAssistantBrowser, saveAssistantBrowser } from "./assistantBrowser";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A backend whose schedules run only when the test says (or at start), on a clock the test moves. */
async function scheduling() {
  // A whole minute, so cron times line up with it. Always the same one: started at :59, a test that
  // advances a minute would reach the next hourly run too.
  let clock = new Date().setMinutes(15, 0, 0);
  const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false, now: () => clock } });
  const input = (patch: Partial<ScheduleInput> = {}): ScheduleInput => ({
    projectId: t.project.id,
    name: "",
    prompt: "check my PRs",
    when: { kind: "cron", cron: "0 * * * *" },
    threadId: null,
    workspace: "local",
    model: "claude-haiku-5-5",
    permissionMode: "auto",
    effort: "low",
    ...patch,
  });
  const threads = () => t.backend.listThreads(t.project.id);
  return { ...t, input, threads, advance: (ms: number) => (clock += ms), now: () => clock, setClock: (ms: number) => (clock = ms) };
}

/** The next :00 on the local clock (cron runs in local time, which isn't always a whole number of hours from UTC). */
const nextHour = (ms: number) => {
  const d = new Date(ms);
  d.setMinutes(60, 0, 0);
  return d.getTime();
};

describe("schedules", () => {
  beforeEach(resetFakeUsage);

  async function owned(permissionMode: "auto" | "bypassPermissions" | "plan" = "auto", provider: "claude" | "codex" = "claude") {
    const t = await scheduling();
    const first = await t.backend.createAssistant({ permissionMode: "auto" });
    const profile = { name: "Reports", instructions: "" };
    if (provider === "codex") await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const owner = await t.backend.createAssistant({ profile, permissionMode, provider });
    const route = { assistantId: owner.projectId, primaryId: owner.id, provider: owner.provider, targetMode: null, delivery: "assistant", condition: "ready" } as const;
    const input = t.input({ route, permissionMode, when: { kind: "once", at: t.now() + MINUTE } });
    return { ...t, first, owner, profile, route, task: input };
  }

  async function roleSchedule(provider: "claude" | "codex" = "codex", mode: "plan" | "auto" = "plan") {
    const t = await owned(mode, provider);
    const role = t.backend.createTemplate({ kind: "role", name: "Review", projectId: t.project.id, text: "Read first",
      permissionMode: "auto", workspace: "worktree", model: PROVIDERS[provider === "codex" ? "claude" : "codex"].defaultModel, effort: "high" });
    const task = { ...t.task, route: { ...t.route, delivery: "worker", roleId: role.id } } as const;
    return { ...t, role, task };
  }

  it.each(["claude", "codex"] as const)("starts one worker with current guidance and owner settings across %s restarts", async provider => {
    const t = await roleSchedule(provider);
    t.store.updateThread(t.owner.id, { effort: "low" });
    const s = t.backend.createSchedule(t.task);
    t.backend.updateTemplate(t.role.id, { text: "Updated guidance" });
    t.backend.shutdown();
    const restart = () => makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    t.advance(HOUR);
    const next = await restart();
    await next.backend.runDueSchedules();
    await waitFor(() => !!next.store.getSchedule(s.id)?.lastThreadId, "worker launched");
    const id = next.store.getSchedule(s.id)!.lastThreadId!;
    await waitFor(() => next.statusOf(id) === "idle", "worker done");
    expect(next.runnerThreads[0]).toMatchObject({
      id, projectId: t.project.id, parentId: t.owner.id, provider, permissionMode: "plan",
      workspace: "local", model: t.owner.model, effort: "low",
    });
    expect(next.backend.getEvents(id).find(e => e.event.kind === "user")?.event).toMatchObject({
      text: expect.stringContaining("Updated guidance\n\n" + t.task.prompt),
    });
    next.backend.shutdown();
    const again = await restart();
    expect(again.backend.listThreads(t.project.id).map(x => x.id)).toEqual([id]);
    expect(again.runnersCreated()).toBe(0);
    again.backend.shutdown();
  });

  it.each([
    [{ text: "CI failed", fromUpdates: true }, 0],
    [{ text: "CI failed", fromUpdates: true }, 1],
    [{ text: `Brief me.\n\n${BRIEFING_CONTEXT_START}` }, 0],
  ] as const)("goes on with an assistant's follow-ups after a turn on what Nimis no longer does was cut off (%o, %i restarts later)", async (input, later) => {
    const t = await owned();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    t.backend.shutdown();
    t.store.appendEvent(t.owner.id, { kind: "user", uuid: "gone", ...input } as never);
    t.store.updateThread(t.owner.id, { status: "running" });
    const restart = () => makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    if (later) await (await restart()).backend.shutdown();
    t.advance(HOUR);
    const next = await restart();
    await next.backend.runDueSchedules();
    expect(next.store.getSchedule(s.id)).toMatchObject({ paused: false, lastError: null, lastThreadId: t.owner.id });
    await waitFor(() => next.statusOf(t.owner.id) === "idle", "the follow-up");
    expect(next.backend.getEvents(t.owner.id).filter(({ event }) => event.kind === "user")).toHaveLength(2);
    next.backend.shutdown();
  });

  it("holds an assistant's follow-ups when the user stopped it as Nimis quit, even on an update from GitHub", async () => {
    const t = await owned();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    t.backend.shutdown();
    t.store.appendEvent(t.owner.id, { kind: "user", text: "CI failed", uuid: "gone", fromUpdates: true } as never);
    t.store.updateThread(t.owner.id, { status: "running" });
    t.store.setSetting("queuePauses", { reasons: {}, stopping: [t.owner.id], failuresLift: true });
    t.advance(HOUR);
    const next = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await next.backend.runDueSchedules();
    expect(next.store.getSchedule(s.id)).toMatchObject({ paused: true, lastError: expect.stringContaining("stopped") });
    expect(next.runnersCreated()).toBe(0);
    next.backend.shutdown();
  });

  it("keeps an explicit provider for a custom model and hides in-flight recovery claims", async () => {
    const t = await roleSchedule();
    t.store.updateThread(t.owner.id, { model: "custom-model" });
    const first = t.backend.createSchedule(t.task);
    const second = t.backend.createSchedule({ ...t.task, prompt: "second" });
    t.advance(MINUTE);
    const pending = t.backend.runDueSchedules();
    for (const { id } of [first, second]) {
      expect(t.backend.listSchedules().find(s => s.id === id)).toMatchObject({ launching: true, lastError: null });
      expect(t.store.getSchedule(id)?.lastError).toMatch(/unconfirmed/);
    }
    await pending;
    expect(t.runnerThreads).toHaveLength(2);
    for (const worker of t.runnerThreads) expect(worker).toMatchObject({ provider: "codex", model: "custom-model" });
    for (const row of t.backend.listSchedules()) {
      expect(row.launching).toBeUndefined();
      expect(row.lastError).toBeNull();
    }
    t.backend.shutdown();
  });

  it("runs a scheduled worker in the selected disposable worktree without direct user attribution", async () => {
    const t = await roleSchedule("claude");
    const s = t.backend.createSchedule({ ...t.task, workspace: "worktree" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    const id = t.store.getSchedule(s.id)!.lastThreadId!;
    await waitFor(() => t.statusOf(id) === "idle", "scheduled worktree");
    const worker = t.thread(id)!;
    expect(worker.parentId).toBe(t.owner.id);
    expect(worker.worktreePath).toBeTruthy();
    expect(worker.worktreePath).not.toBe(t.repo);
    expect(t.runnerThreads[0].cwd).toBe(worker.worktreePath);
    const event = t.backend.getEvents(id).find(e => e.event.kind === "user")!.event;
    expect(event).toMatchObject({ scheduled: { id: s.id, name: s.name } });
    expect(event).not.toHaveProperty("fromUser");
    expect(event).not.toHaveProperty("delegatedBy");
    t.backend.shutdown();
  });

  it("pauses an invalid role command before launch and resumes with corrected guidance", async () => {
    const t = await roleSchedule("claude");
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    t.backend.updateTemplate(t.role.id, { text: "/compact" });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, lastRunAt: null, lastError: expect.any(String) });
    expect(t.threads()).toHaveLength(0);
    t.backend.updateTemplate(t.role.id, { text: "Review changes" });
    t.backend.setSchedulePaused(s.id, false);
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("never replays a worker after losing the launch acknowledgement", async () => {
    const t = await roleSchedule();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    const host = t.backend.scheduleTools["host"];
    const create = host.createThread.bind(host);
    vi.spyOn(host, "createThread").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error("Lost acknowledgement");
    });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ nextRunAt: null, paused: false, lastError: expect.stringMatching(/unconfirmed/) });
    await waitFor(() => t.threads()[0]?.status === "idle", "worker finished");
    t.backend.shutdown();
    t.advance(HOUR);
    const next = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await expect(next.backend.runScheduleNow(s.id)).rejects.toThrow(/unconfirmed/);
    expect(next.backend.listThreads(t.project.id)).toHaveLength(1);
    expect(next.runnersCreated()).toBe(0);
    next.backend.shutdown();
  });

  it("starts a worker after the restart when Nimis quit before it could start one", async () => {
    const t = await roleSchedule();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    t.advance(HOUR);
    const pending = t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)?.lastError).toMatch(/unconfirmed/);
    const quit = t.backend.shutdown();
    await pending;
    await quit;
    const next = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await next.backend.runDueSchedules();
    await waitFor(() => next.backend.listThreads(t.project.id)[0]?.status === "idle", "worker finished");
    expect(next.store.getSchedule(s.id)).toMatchObject({ lastError: null, nextRunAt: expect.any(Number) });
    await next.backend.runDueSchedules();
    expect(next.backend.listThreads(t.project.id)).toHaveLength(1);
    await next.backend.shutdown();
  });

  /** Stops Claude's work at the usage limit, as another thread's turn reports usage past it. */
  async function stopAtLimit(t: Awaited<ReturnType<typeof owned>>) {
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(other.id) === "idle", "a turn that reports usage");
    await t.backend.updateSettings({ usageStopPercent: 10 });
    expect(() => t.backend.sendMessage(other.id, "more")).toThrow(/weekly limit/);
    return other;
  }

  it.each(["cron", "once", "worker"] as const)("runs an assistant follow-up due during a usage stop once, after the reset (%s)", async (kind) => {
    const t = kind === "worker" ? await roleSchedule("claude") : await owned();
    const inputs = () => t.backend.getEvents(t.owner.id).filter((e) => e.event.kind === "user").length;
    if (kind !== "worker") {
      // An idle session, which the stop closes.
      t.backend.sendUserMessage(t.owner.id, "hello");
      await waitFor(() => t.results(t.owner.id).length === 1 && t.statusOf(t.owner.id) === "idle", "the assistant's turn");
    }
    const s = t.backend.createSchedule(kind === "once" ? t.task : { ...t.task, when: { kind: "cron", cron: "@hourly" } });
    await stopAtLimit(t);
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/not ready/);
    const before = { threads: t.threads().length, inputs: inputs() };
    const ran = () => t.threads().length - before.threads + inputs() - before.inputs;
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    // Waiting, not failed.
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: false, lastRunAt: null, lastError: null, nextRunAt: t.now() + MINUTE });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(ran()).toBe(0);
    // Past the reset, with many of its times missed.
    t.advance(4 * 24 * HOUR);
    await t.backend.runDueSchedules();
    await waitFor(() => ran() === 1 && t.threads().every((x) => x.status === "idle") && t.statusOf(t.owner.id) === "idle", "the follow-up");
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: false, lastError: null, nextRunAt: kind === "once" ? null : nextHour(t.now()) });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(ran()).toBe(1);
    await t.backend.shutdown();
  });

  it("runs a follow-up to an assistant whose own provider isn't stopped, about a thread whose provider is", async () => {
    const t = await owned("auto", "codex");
    const target = await stopAtLimit(t);
    const s = t.backend.createSchedule({ ...t.task, threadId: target.id, route: { ...t.route, targetMode: target.permissionMode } });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ lastThreadId: t.owner.id, lastError: null });
    await waitFor(() => t.statusOf(t.owner.id) === "idle", "the follow-up");
    await t.backend.shutdown();
  });

  it("defers a worker when its owner is snoozed during lookup and rejects an overdue workspace change", async () => {
    const t = await roleSchedule();
    const s = t.backend.createSchedule(t.task);
    t.advance(MINUTE);
    const pending = t.backend.runDueSchedules();
    t.store.updateThread(t.owner.id, { snoozedUntil: t.now() + HOUR });
    await pending;
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: false, nextRunAt: t.now() + MINUTE, lastRunAt: null });
    expect(() => t.backend.updateSchedule(s.id, { ...t.task, workspace: "worktree" })).toThrow(/passed/);
    const other = t.backend.createTemplate({ kind: "role", projectId: null, name: "Other", text: "Review",
      permissionMode: null, workspace: null, model: null, effort: null });
    expect(() => t.backend.updateSchedule(s.id, { ...t.task, route: { ...t.task.route, roleId: other.id } })).toThrow(/passed/);
    t.store.updateThread(t.owner.id, { snoozedUntil: null });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("waits for attention, preserves the check on rename and launches a fresh role worker", async () => {
    const t = await roleSchedule();
    const watched = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(watched.id) === "idle", "idle worker");
    t.store.updateThread(watched.id, { attentionAt: null });
    const task = { ...t.task, threadId: watched.id, when: { kind: "idle" },
      route: { ...t.task.route, targetMode: "plan", condition: "attention" } } as const;
    const s = t.backend.createSchedule(task);
    t.backend.setSchedulePaused(s.id, true);
    t.backend.setSchedulePaused(s.id, false);
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    const at = t.now() + MINUTE;
    t.advance(500);
    expect(t.backend.updateSchedule(s.id, { ...task, name: "Renamed" })).toMatchObject({ nextRunAt: at, lastThreadId: null });
    t.store.updateThread(watched.id, { attentionAt: t.now() });
    t.advance(MINUTE);
    await Promise.all([t.backend.runDueSchedules(), t.backend.runDueSchedules()]);
    expect(t.threads()).toHaveLength(2);
    expect(t.store.getSchedule(s.id)?.lastThreadId).toBe(t.threads().find(x => x.id !== watched.id)?.id);
    t.backend.shutdown();
  });

  it.each(["deleted", "moved", "browser"])("never redirects a worker after a %s change", async reason => {
    const t = await roleSchedule();
    expect(() => t.backend.createSchedule({ ...t.task, route: { ...t.task.route, roleId: undefined } })).toThrow();
    const s = t.backend.createSchedule(t.task);
    if (reason === "moved") {
      t.store.insertProject({ id: "other", name: "Other", path: t.dir, setupScript: "", createdAt: 1 });
      t.backend.updateTemplate(t.role.id, { projectId: "other" });
    }
    if (reason === "deleted") {
      t.backend.deleteTemplate(t.role.id);
      t.backend.createTemplate({ kind: "role", name: t.role.name, projectId: null, text: "Replacement",
        permissionMode: null, workspace: null, model: null, effort: null });
    }
    if (reason === "browser") await t.backend.setAssistantBrowserProfile(t.owner.projectId, t.owner.id, 0, "off");
    t.backend.shutdown();
    t.advance(HOUR);
    const next = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    expect(next.store.getSchedule(s.id)).toMatchObject({ paused: true, lastThreadId: null, nextRunAt: null });
    expect(() => next.backend.setSchedulePaused(s.id, false)).toThrow();
    expect(next.runnersCreated()).toBe(0);
    next.backend.shutdown();
  });

  it("stops when the watched thread becomes private during lookup", async () => {
    const t = await roleSchedule();
    const watched = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(watched.id) === "idle", "idle worker");
    const s = t.backend.createSchedule({ ...t.task, threadId: watched.id, route: { ...t.task.route, targetMode: "plan" } });
    t.advance(MINUTE);
    const pending = t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)?.nextRunAt).toBeNull();
    t.store["db"].prepare("UPDATE threads SET privacy = 'private' WHERE id = ?").run(watched.id);
    await pending;
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, lastThreadId: null });
    expect(t.threads().filter(thread => thread.id !== watched.id)).toHaveLength(0);
    expect(t.runnersCreated()).toBe(1);
    t.backend.shutdown();
  });

  it.each(["delete", "role", "mode", "model", "effort"])("rechecks %s after worker setup yields", async reason => {
    const t = await roleSchedule();
    const s = t.backend.createSchedule(t.task);
    t.advance(MINUTE);
    const pending = t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)?.nextRunAt).toBeNull();
    if (reason === "delete") t.backend.deleteSchedule(s.id);
    if (reason === "role") t.backend.deleteTemplate(t.role.id);
    if (reason === "mode") t.store.updateThread(t.owner.id, { permissionMode: "bypassPermissions" });
    if (reason === "model") t.store.updateThread(t.owner.id, { model: "changed" });
    if (reason === "effort") t.store.updateThread(t.owner.id, { effort: "low" });
    await pending;
    expect(t.threads()).toHaveLength(0);
    if (reason === "delete") expect(t.store.getSchedule(s.id)).toBeUndefined();
    else expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null, lastError: expect.any(String) });
    t.backend.shutdown();
  });

  it.each(["provider", "reduction"])("retries with current settings after a mid-launch change (%s)", async reason => {
    const t = await roleSchedule("codex", "auto");
    const s = t.backend.createSchedule(t.task);
    t.advance(MINUTE);
    const pending = t.backend.runDueSchedules();
    const settings = reason === "provider" ? { provider: "claude", model: PROVIDERS.claude.defaultModel, effort: "low" } as const
      : { permissionMode: "plan" } as const;
    if ("provider" in settings && settings.provider) t.store.switchProvider(t.owner.id, settings, "Continue here");
    else t.store.updateThread(t.owner.id, settings);
    await pending;
    expect(t.threads()).toHaveLength(0);
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: false, nextRunAt: t.now() + MINUTE });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    await waitFor(() => t.threads()[0]?.status === "idle", "retried worker");
    expect(t.threads()).toHaveLength(1);
    expect(t.runnerThreads[0]).toMatchObject(settings);
    t.backend.shutdown();
  });

  it("delivers a schedule only to its chosen assistant across restarts", async () => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    expect(t.store["db"].prepare("SELECT next_run_at, delegated_next_run_at, idle_check_at, assistant_check_at FROM schedules WHERE id = ?").get(s.id))
      .toMatchObject({ next_run_at: null, delegated_next_run_at: null, idle_check_at: null, assistant_check_at: s.nextRunAt });
    expect(t.backend.listSchedules()[0].nextRunAt).toBe(s.nextRunAt);
    t.backend.shutdown();
    const restart = () => makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    t.advance(HOUR);
    const second = await restart();
    await Promise.all([second.backend.runDueSchedules(), second.backend.runDueSchedules()]);
    await waitFor(() => second.results(t.owner.id).length === 1, "the delivery");
    expect(second.backend.getEvents(t.owner.id).find(e => e.event.kind === "user")?.event).toMatchObject({ text: expect.stringContaining(t.task.prompt + "\n\n") });
    expect(second.backend.getEvents(t.first.id)).toEqual([]);
    expect(second.backend.listSchedules()).toMatchObject([{ route: t.route, nextRunAt: null, lastThreadId: t.owner.id }]);
    second.backend.shutdown();
    const third = await restart();
    expect(third.backend.getEvents(t.owner.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    expect(third.runnersCreated()).toBe(0);
    third.backend.shutdown();
  });

  it.each(["thread", "assistant"] as const)("checks attention, edits and delivers an idle follow-up to the %s", async delivery => {
    const t = await owned();
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.thread(worker.id)?.attentionAt != null && t.statusOf(worker.id) === "idle", "worker finished");
    const input = { ...t.task, when: { kind: "idle" }, threadId: worker.id, route: { ...t.route, targetMode: worker.permissionMode, delivery, condition: "attention" } } as const;
    const s = t.backend.createSchedule(input);
    expect(t.backend.scheduleTools.listFor(worker.id, t.project.id)).toEqual([expect.objectContaining({ id: s.id, managed: false, user: true, delivery, prompt: input.prompt })]);
    t.backend.setSchedulePaused(s.id, true);
    const edited = t.backend.updateSchedule(s.id, { ...input, prompt: "report progress" });
    expect(edited).toMatchObject({ paused: true, nextRunAt: null, route: input.route });
    expect(() => t.backend.updateSchedule(s.id, { ...input, route: undefined })).toThrow(/ownership/);
    t.backend.setSchedulePaused(s.id, false);
    t.store.updateThread(worker.id, { attentionAt: null });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ lastRunAt: null, nextRunAt: t.now() + MINUTE });
    t.store.updateThread(worker.id, { attentionAt: t.now() });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    const recipient = delivery === "thread" ? worker.id : t.owner.id;
    expect(t.store.getSchedule(s.id)).toMatchObject({ lastThreadId: recipient, nextRunAt: null, lastError: null });
    expect(t.backend.getEvents(recipient).filter(e => e.event.kind === "user").at(-1)?.event).toMatchObject({ text: expect.stringContaining("report progress") });
    const unselected = delivery === "thread" ? t.owner.id : worker.id;
    expect(t.backend.getEvents(unselected).filter(e => e.event.kind === "user")).toHaveLength(delivery === "thread" ? 0 : 1);
    expect(t.backend.getEvents(t.first.id)).toEqual([]);
    t.backend.shutdown();
  });

  it("retains a paused assistant watch until deletion releases the settled thread", async () => {
    const t = await owned();
    await t.backend.updateSettings({ cleanUpAfterHours: 1 });
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(worker.id) === "idle", "worker finished");
    const s = t.backend.createSchedule({ ...t.task, threadId: worker.id, route: { ...t.route, targetMode: worker.permissionMode } });
    t.backend.setSchedulePaused(s.id, true);
    await t.backend.settleThread(worker.id);
    t.advance(2 * HOUR);
    await t.backend.sweepSettled();
    expect(t.thread(worker.id)).toBeDefined();
    t.backend.deleteSchedule(s.id);
    await t.backend.sweepSettled();
    expect(t.thread(worker.id)).toBeUndefined();
    t.backend.shutdown();
  });

  it("keeps the pending one-time check only on an active unchanged task", async () => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    t.store.updateThread(t.owner.id, { snoozedUntil: t.now() + 10 * HOUR });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.backend.updateSchedule(s.id, { ...t.task, name: "Renamed" }).nextRunAt).toBe(t.now() + MINUTE);
    expect(() => t.backend.updateSchedule(s.id, { ...t.task, prompt: "Different" })).toThrow(/time has passed/);
    t.backend.setSchedulePaused(s.id, true);
    expect(() => t.backend.updateSchedule(s.id, t.task)).toThrow(/time has passed/);
    t.backend.shutdown();
  });

  it("coalesces missed checks while the owner is snoozed and resumes the cron cadence", async () => {
    const t = await owned();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "0 * * * *" } });
    t.store.updateThread(t.owner.id, { snoozedUntil: t.now() + 10 * HOUR });
    t.advance(3 * HOUR);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ nextRunAt: t.now() + MINUTE, lastRunAt: null });
    expect(t.backend.updateSchedule(s.id, { ...t.task, when: s.when, name: "Renamed" }).nextRunAt).toBe(t.now() + MINUTE);
    t.store.updateThread(t.owner.id, { snoozedUntil: null });
    t.advance(MINUTE);
    await Promise.all([t.backend.runDueSchedules(), t.backend.runDueSchedules()]);
    expect(t.store.getSchedule(s.id)).toMatchObject({ nextRunAt: nextHour(t.now()), lastThreadId: t.owner.id });
    expect(t.backend.getEvents(t.owner.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    t.backend.deleteSchedule(s.id);
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.backend.getEvents(t.owner.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    t.backend.shutdown();
  });

  it("keeps a recurring schedule's last run on rename and identifies the project", async () => {
    const t = await owned();
    const task = { ...t.task, when: { kind: "cron", cron: "@hourly" } } as const;
    const s = t.backend.createSchedule(task);
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.backend.getEvents(t.owner.id).find(e => e.event.kind === "user")?.event)
      .toMatchObject({ text: expect.stringContaining(t.project.id) });
    expect(t.backend.updateSchedule(s.id, { ...task, name: "Daily summary" })).toMatchObject({
      lastThreadId: t.owner.id, lastRunAt: t.now(),
    });
    t.backend.shutdown();
  });

  it("lets any thread pause, resume, edit and delete the user's assistant follow-ups with userRequested, within its permissions", async () => {
    const t = await owned();
    const tools = t.backend.scheduleTools;
    const s = t.backend.createSchedule(t.task);
    // Another assistant, whose home is another project, sees it in full.
    expect(tools.listFor(t.first.id, t.project.id)).toEqual([expect.objectContaining({ id: s.id, user: true, managed: false, primaryId: t.owner.id, prompt: t.task.prompt })]);
    expect(() => tools.pauseFor(t.first.id, s.id, s.updatedAt, true)).toThrow(/userRequested/);
    const paused = tools.pauseFor(t.first.id, s.id, s.updatedAt, true, true);
    const resumed = tools.pauseFor(t.first.id, s.id, paused.updatedAt, false, true);
    expect(resumed.paused).toBe(false);
    const request = { name: "Renamed", prompt: "report again", when: t.task.when, projectId: t.project.id, threadId: null,
      delivery: "assistant", condition: "ready", workspace: t.task.workspace, primaryId: t.owner.id } as const;
    expect(() => tools.updateFor(t.first.id, s.id, resumed.updatedAt, request)).toThrow(/userRequested/);
    const edited = tools.updateFor(t.first.id, s.id, resumed.updatedAt, request, true);
    expect(edited).toMatchObject({ name: "Renamed", prompt: "report again", route: { primaryId: t.owner.id, delivery: "assistant" } });
    // Editing it to run above the caller's permissions stays refused.
    t.store.updateThread(t.owner.id, { permissionMode: "bypassPermissions" });
    expect(() => tools.updateFor(t.first.id, s.id, edited.updatedAt, request, true)).toThrow(/exceeds delegated permissions/);
    t.store.updateThread(t.owner.id, { permissionMode: "auto" });
    tools.deleteFor(t.first.id, s.id, edited.updatedAt, true);
    expect(t.backend.listSchedules()).toEqual([]);
    t.backend.shutdown();
  });

  it("requires a requested edit within the caps for a permission increase even during a provider switch", async () => {
    const t = await owned("plan");
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const when = { kind: "cron", cron: "@hourly" } as const;
    const task = { ...t.task, when };
    const s = t.backend.createSchedule(task);
    await t.backend.startNewSession(t.owner.id, PROVIDERS.codex.defaultModel);
    t.store.updateThread(t.owner.id, { permissionMode: "auto" });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    const failed = t.store.getSchedule(s.id)!;
    expect(failed).toMatchObject({ paused: true, lastError: expect.stringMatching(/permissions changed/) });
    const tools = t.backend.scheduleTools;
    const request = { name: "Reports", prompt: t.task.prompt, when, projectId: t.project.id, threadId: null,
      delivery: "assistant", condition: "ready", workspace: t.task.workspace, primaryId: t.owner.id } as const;
    // The schedule editor, and an edit without the request, keep refusing.
    expect(() => t.backend.updateSchedule(s.id, { ...task, permissionMode: "auto", route: { ...t.route, provider: "codex" } })).toThrow(/access changed/);
    expect(() => tools.updateFor(t.first.id, s.id, failed.updatedAt, request)).toThrow(/userRequested/);
    // Above the caller's mode it stays refused even on request.
    t.store.updateThread(t.owner.id, { permissionMode: "bypassPermissions" });
    expect(() => tools.updateFor(t.first.id, s.id, failed.updatedAt, request, true)).toThrow(/exceeds delegated permissions/);
    t.store.updateThread(t.owner.id, { permissionMode: "auto" });
    const rebound = tools.updateFor(t.first.id, s.id, failed.updatedAt, request, true);
    expect(rebound).toMatchObject({ permissionMode: "auto", route: { provider: "codex", primaryId: t.owner.id } });
    expect(tools.pauseFor(t.first.id, s.id, rebound.updatedAt, false, true)).toMatchObject({ paused: false, lastError: null });
    // A changed browser profile still needs a new schedule.
    saveAssistantBrowser(t.store, t.owner.projectId, t.owner.id, readAssistantBrowser(t.store, t.owner.projectId, t.owner.id).revision, "off");
    const resumed = t.store.getSchedule(s.id)!;
    expect(() => tools.updateFor(t.first.id, s.id, resumed.updatedAt, request, true)).toThrow(/browser profile/);
    t.backend.shutdown();
  });

  it("refuses a userRequested edit of an assistant follow-up whose assistant runs above the caller", async () => {
    const t = await owned("bypassPermissions");
    const s = t.backend.createSchedule(t.task);
    const request = { name: "Renamed", prompt: "report again", when: t.task.when, projectId: t.project.id, threadId: null,
      delivery: "assistant", condition: "ready", workspace: t.task.workspace, primaryId: t.owner.id } as const;
    expect(() => t.backend.scheduleTools.updateFor(t.first.id, s.id, s.updatedAt, request, true)).toThrow(/exceeds delegated permissions/);
    expect(() => t.backend.scheduleTools.pauseFor(t.first.id, "missing", 0, true, true)).toThrow(/No schedule with that id/);
    t.backend.shutdown();
  });

  it.each([false, true])("requires user direction for previously over-limit schedules (paused=%s)", async paused => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "lead", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "lead ready");
    const tools = t.backend.scheduleTools;
    const task = await tools.createFor(id, "new", t.input());
    if (paused) tools.pauseFor(id, task.id, task.updatedAt, true);
    // Reopen the same database as an installation where the owner lowered its limit.
    t.store["db"].prepare("UPDATE threads SET permission_mode='default' WHERE id=?").run(id);
    rerunPermissionUpgrade(t.store);
    const [saved] = tools.listFor(id, t.project.id);
    expect(saved).toMatchObject({ paused: true, managed: false, user: true });
    await expect(tools.runFor(id, task.id, saved.updatedAt)).rejects.toThrow(/cannot manage/);
    expect(() => tools.pauseFor(id, task.id, saved.updatedAt, false)).toThrow(/cannot manage/);
    expect(tools.pauseFor(id, task.id, saved.updatedAt, false, true).paused).toBe(false);
    t.backend.shutdown();
  });

  it("keeps the user's assistant follow-ups out of delegated duplicate checks", async () => {
    const t = await owned();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    const tools = t.backend.scheduleTools;
    const route = t.backend.createSchedule(t.task);
    const input = { ...t.task, route: undefined };
    const created = await tools.createFor(id, "new", input);
    const paused = tools.pauseFor(id, created.id, created.updatedAt, true);
    const edited = await tools.updateFor(id, created.id, paused.updatedAt, { ...input, name: "Edited" });
    expect(tools.pauseFor(id, created.id, edited.updatedAt, false)).toMatchObject({ paused: false });
    expect(tools.listFor(id, t.project.id).map(s => s.id).sort()).toEqual([route.id, created.id].sort());
    expect(() => tools.createFor(id, "another", input)).toThrow(/already sends/);
    t.backend.shutdown();
  });

  it("pauses if a recipient gains permissions within the owner's ceiling", async () => {
    const t = await owned();
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(worker.id) === "idle", "worker ready");
    const s = t.backend.createSchedule({ ...t.task, threadId: worker.id, route: { ...t.route, targetMode: worker.permissionMode, delivery: "thread" } });
    expect(t.store.getSchedule(s.id)?.route?.targetMode).toBe("plan");
    t.store.updateThread(worker.id, { permissionMode: "auto" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, lastRunAt: null, lastError: expect.stringMatching(/permissions changed/) });
    expect(t.backend.getEvents(worker.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each(["widened", "missing", "stale"])("fails closed across edits, resume and restart with a %s target mode", async reason => {
    const t = await owned();
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(worker.id) === "idle", "worker ready");
    const task = { ...t.task, when: { kind: "cron", cron: "@hourly" }, threadId: worker.id, route: { ...t.route, targetMode: worker.permissionMode, delivery: "thread" } } as const;
    const active = t.backend.createSchedule(task);
    const paused = t.backend.createSchedule({ ...task, prompt: "paused" });
    t.backend.setSchedulePaused(paused.id, true);
    if (reason === "widened") t.store.updateThread(worker.id, { permissionMode: "auto" });
    else t.store["db"].prepare("UPDATE schedules SET assistant_target_mode = ?").run(reason === "missing" ? null : "stale-mode");
    for (const row of [active, paused]) {
      await expect(t.backend.runScheduleNow(row.id)).rejects.toThrow(/permissions changed/);
      expect(() => t.backend.updateSchedule(row.id, { ...task, name: "rename", route: { ...task.route, targetMode: t.thread(worker.id)!.permissionMode } })).toThrow(/permissions changed/);
    }
    expect(() => t.backend.setSchedulePaused(paused.id, false)).toThrow(/permissions changed/);
    expect(t.store.getSchedule(paused.id)?.paused).toBe(true);
    t.backend.shutdown();
    t.advance(2 * HOUR);
    const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    expect(reopened.store.getSchedule(active.id)).toMatchObject({ paused: true, nextRunAt: null, lastError: expect.stringMatching(/permissions changed/) });
    expect(() => reopened.backend.setSchedulePaused(active.id, false)).toThrow(/permissions changed/);
    expect(reopened.runnersCreated()).toBe(0);
    expect(reopened.backend.getEvents(worker.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    for (const id of [t.first.id, t.owner.id]) expect(reopened.backend.getEvents(id)).toEqual([]);
    reopened.backend.shutdown();
  });

  it("does not transfer a pending retry to a different assistant", async () => {
    const t = await owned();
    const task = { ...t.task, when: { kind: "cron", cron: "@hourly" } } as const;
    const s = t.backend.createSchedule(task);
    t.store.updateThread(t.owner.id, { snoozedUntil: t.now() + 10 * HOUR });
    t.setClock(s.nextRunAt! + MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)?.nextRunAt).toBe(t.now() + MINUTE);
    const route = { ...t.route, assistantId: t.first.projectId, primaryId: t.first.id };
    expect(t.backend.updateSchedule(s.id, { ...task, route }).nextRunAt).toBe(nextHour(t.now()));
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.runnersCreated()).toBe(0);
    t.backend.shutdown();
  });

  it("does not downgrade a missing home to legacy behavior on restart or edit", async () => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    t.store["db"].prepare("UPDATE schedules SET assistant_home = NULL WHERE id = ?").run(s.id);
    t.backend.shutdown();
    t.advance(MINUTE);
    const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    expect(reopened.store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null });
    await expect(reopened.backend.runScheduleNow(s.id)).rejects.toThrow(/assistant|access/i);
    expect(() => reopened.backend.setSchedulePaused(s.id, false)).toThrow(/assistant/i);
    expect(() => reopened.backend.updateSchedule(s.id, t.task)).toThrow(/owner binding/);
    expect(() => reopened.backend.updateSchedule(s.id, { ...t.task, route: undefined })).toThrow(/ownership/);
    expect(reopened.backend.scheduleTools.listFor(t.first.id, t.project.id)).toEqual([expect.objectContaining({ id: s.id, paused: true, user: true })]);
    expect(reopened.runnersCreated()).toBe(0);
    reopened.backend.shutdown();
  });

  it("replaces old provider rebind advice in both lists without resuming saved schedules", async () => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    const lastError = "Assistant provider changed. Ask an agent to rebind the follow-up, or create a new schedule.";
    t.store.saveSchedule({ ...s, paused: true, nextRunAt: null, lastError });
    const advice = { paused: true, lastError: expect.stringMatching(/current provider.*Run now/) };
    expect(t.backend.listSchedules()[0]).toMatchObject(advice);
    expect(t.backend.scheduleTools.listFor(t.first.id, t.project.id)[0]).toMatchObject(advice);
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, lastError });
    t.backend.shutdown();
  });

  for (const mode of ["auto", "plan"] as const) {
    it("follows a provider switch on the same " + mode + " primary across edit, resume and restart", async () => {
      const t = await owned(mode);
      await t.backend.updateSettings({ providers: ["claude", "codex"] });
      const task = { ...t.task, when: { kind: "cron", cron: "@hourly" } } as const;
      const active = t.backend.createSchedule(task);
      const paused = t.backend.createSchedule({ ...task, prompt: "second" });
      t.backend.setSchedulePaused(paused.id, true);
      await t.backend.startNewSession(t.owner.id, PROVIDERS.codex.defaultModel);
      expect(t.backend.setSchedulePaused(paused.id, false).paused).toBe(false);
      expect(t.backend.updateSchedule(paused.id, { ...task, prompt: "second" }).route?.provider).toBe("codex");
      t.backend.setSchedulePaused(paused.id, true);
      t.backend.shutdown();
      t.advance(HOUR);
      const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
      await waitFor(() => reopened.results(t.owner.id).length === 1, "follow-up after provider switch");
      expect(reopened.store.getSchedule(active.id)).toMatchObject({ lastThreadId: t.owner.id, lastError: null, nextRunAt: nextHour(t.now()) });
      expect(reopened.runnerThreads[0]).toMatchObject({ id: t.owner.id, provider: "codex", permissionMode: mode });
      expect(reopened.backend.getEvents(t.first.id)).toEqual([]);
      reopened.backend.shutdown();
    });

    it.each(["claude", "codex"] as const)("keeps %s through a fresh " + mode + " session", async provider => {
      const t = await owned(mode, provider);
      expect(t.owner.provider).toBe(provider);
      const s = t.backend.createSchedule(t.task);
      t.backend.setSchedulePaused(s.id, true);
      await t.backend.startNewSession(t.owner.id);
      t.backend.updateSchedule(s.id, { ...t.task, name: "renamed" });
      t.backend.setSchedulePaused(s.id, false);
      t.advance(MINUTE);
      await t.backend.runDueSchedules();
      expect(t.store.getSchedule(s.id)).toMatchObject({ lastThreadId: t.owner.id, lastError: null, nextRunAt: null });
      expect(t.runnerThreads[0]).toMatchObject({ id: t.owner.id, provider: t.owner.provider, permissionMode: mode });
      t.backend.shutdown();
    });
  }

  it("runs a worker manually with the live provider and lower permissions, preserving the next time", async () => {
    const t = await roleSchedule();
    t.store.updateThread(t.owner.id, { permissionMode: "auto" });
    const s = t.backend.createSchedule({ ...t.task, permissionMode: "auto" });
    await t.backend.startNewSession(t.owner.id, PROVIDERS.claude.defaultModel);
    t.store.updateThread(t.owner.id, { permissionMode: "plan" });
    const pending = t.backend.runScheduleNow(s.id);
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/dispatching/);
    const worker = await pending;
    expect(worker).toMatchObject({ provider: "claude", permissionMode: "plan", parentId: t.owner.id });
    expect(t.store.getSchedule(s.id)).toMatchObject({ nextRunAt: s.nextRunAt, lastThreadId: worker.id, lastError: null });
    t.backend.shutdown();
  });

  it.each(["assistant", "thread"] as const)("queues one %s delivery through manual and timed runs, pause and restart", async delivery => {
    const t = await owned();
    const target = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(target.id) === "idle", "watched thread");
    const s = t.backend.createSchedule({ ...t.task, threadId: target.id, when: { kind: "cron", cron: "@hourly" },
      route: { ...t.route, targetMode: "auto", delivery } });
    const id = delivery === "thread" ? target.id : t.owner.id;
    t.store.updateThread(target.id, { permissionMode: "plan" });
    t.backend.pauseForUser(id);
    t.backend.setSchedulePaused(s.id, true);
    expect((await t.backend.runScheduleNow(s.id)).id).toBe(id);
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null, lastThreadId: id });
    expect(t.backend.getQueue(id).paused).toBeTruthy();
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/already queued/);
    t.backend.setSchedulePaused(s.id, false);
    t.backend.shutdown();
    t.advance(2 * HOUR);
    const next = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await next.backend.runDueSchedules();
    expect(next.backend.getQueue(id).paused).toBeTruthy();
    expect(next.store.listQueue(id)).toMatchObject([{ origin: { scheduled: { id: s.id } } }]);
    expect(next.store.getSchedule(s.id)).toMatchObject({ nextRunAt: nextHour(t.now()), lastError: null });
    next.backend.resumeQueue(id);
    await waitFor(() => next.backend.getEvents(id).some(e => e.event.kind === "user" && e.event.scheduled?.id === s.id), "queued delivery");
    expect(next.store.listQueue(id)).toEqual([]);
    next.backend.shutdown();
  });

  it("sends a queued follow-up once after its owner and paused recipient switch providers", async () => {
    const t = await owned();
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(id) === "idle", "recipient");
    const s = t.backend.createSchedule({ ...t.task, threadId: id,
      route: { ...t.route, targetMode: "plan", delivery: "thread" } });
    t.backend.pauseForUser(id);
    await t.backend.runScheduleNow(s.id);
    await t.backend.startNewSession(t.owner.id, PROVIDERS.codex.defaultModel);
    await t.backend.switchProvider(id, { provider: "codex", model: PROVIDERS.codex.defaultModel });
    expect(t.backend.getQueue(id).paused).toBeTruthy();
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/already queued/);
    t.backend.resumeQueue(id);
    await waitFor(() => t.results(id).length === 2, "delivery on Codex");
    expect(t.runnerThreads.at(-1)).toMatchObject({ id, provider: "codex", permissionMode: "plan" });
    const events = t.backend.getEvents(id).filter(e => e.event.kind === "user" && e.event.scheduled?.id === s.id);
    expect(events).toMatchObject([{ event: { scheduled: { check: { mode: "auto", target: "plan" } } } }]);
    expect(t.store.listQueue(id)).toHaveLength(0);
    t.backend.shutdown();
  });

  it("keeps one queued delivery through a rename and permission reduction", async () => {
    const t = await owned();
    const id = t.owner.id;
    const s = t.backend.createSchedule(t.task);
    t.backend.pauseForUser(id);
    await t.backend.runScheduleNow(s.id);
    t.store.updateThread(id, { permissionMode: "plan" });
    t.backend.updateSchedule(s.id, { ...t.task, name: "Renamed" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.listQueue(id)).toHaveLength(1);
    expect(t.backend.listSchedules()[0]).toMatchObject({ queuedThreadId: id, permissionMode: "plan" });
    t.store.updateThread(id, { permissionMode: "auto" });
    t.backend.resumeQueue(id);
    expect(t.backend.getQueue(id).paused).toMatch(/permissions changed/);
    t.store.updateThread(id, { permissionMode: "plan" });
    t.backend.resumeQueue(id);
    await waitFor(() => t.results(id).length === 1, "renamed delivery");
    expect(t.store.listQueue(id)).toHaveLength(0);
    t.backend.shutdown();
  });

  it("links to an earlier ordinary delivery after changing its recipient or prompt", async () => {
    const t = await scheduling();
    const [a, b] = await Promise.all(["a", "b"].map(prompt => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" })));
    await waitFor(() => [a, b].every(th => t.statusOf(th.id) === "idle"), "targets");
    t.backend.pauseForUser(a.id);
    const input = t.input({ threadId: a.id });
    const s = t.backend.createSchedule(input);
    await t.backend.runScheduleNow(s.id);
    for (const change of [{ threadId: b.id }, { prompt: "edited" }]) {
      t.backend.updateSchedule(s.id, { ...input, ...change });
      const [current] = t.backend.listSchedules();
      expect(current.queuedThreadId).toBeUndefined();
      expect(current.reviewQueue).toBe(a.id);
    }
    t.backend.updateSchedule(s.id, input);
    expect(t.backend.listSchedules()[0]).toMatchObject({ queuedThreadId: a.id, lastThreadId: null });
    t.backend.shutdown();
  });

  it("keeps edited one-offs distinct from stale scheduled work and identical user input", async () => {
    const t = await owned();
    const id = t.owner.id;
    const s = t.backend.createSchedule(t.task);
    t.backend.pauseForUser(id);
    await t.backend.runScheduleNow(s.id);
    const [old] = t.store.listQueue(id);
    const prompt = "changed";
    t.store.enqueue({ ...old, id: "ordinary", text: old.text.replace(s.prompt, prompt), origin: undefined, fromUser: true });
    t.backend.updateSchedule(s.id, { ...t.task, prompt });
    expect(t.backend.listSchedules()[0].queuedThreadId).toBeUndefined();
    expect(t.backend.listSchedules()[0].reviewQueue).toBe(id);
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    const queue = t.store.listQueue(id);
    expect(queue).toHaveLength(3);
    expect(t.backend.getQueue(id).items.map(m => m.staleSchedule)).toEqual([true, undefined, undefined]);
    expect(queue[2]).toMatchObject({ text: queue[1].text, origin: { scheduled: { id: s.id } } });
    t.backend.resumeQueue(id);
    expect(t.backend.getQueue(id).paused).toMatch(/Schedule changed/);
    t.backend.removeQueuedMessage(old.id);
    t.backend.removeQueuedMessage("ordinary");
    t.backend.resumeQueue(id);
    await waitFor(() => t.results(id).length === 1, "updated delivery");
    expect(t.store.listQueue(id)).toHaveLength(0);
    t.backend.shutdown();
  });

  it.each([true, false])("can send a paused attention prompt from Schedules before opening its recipient (opened: %s)", async opened => {
    const t = await owned();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "recipient");
    const s = t.backend.createSchedule({ ...t.task, threadId: id,
      route: { ...t.route, targetMode: "auto", delivery: "thread", condition: "attention" } });
    t.store.updateThread(id, { attentionAt: t.now() });
    t.backend.pauseForUser(id);
    await t.backend.runScheduleNow(s.id);
    const queued = t.backend.listSchedules().find(row => row.id === s.id)!.queuedAttentionId!;
    expect(queued).toBe(t.store.listQueue(id)[0].id);
    if (!opened) {
      await t.backend.sendQueuedMessage(queued, "scheduled");
      expect(t.store.listQueue(id)).toHaveLength(0);
      expect(t.backend.getQueue(id).paused).toBeTruthy();
      t.backend.shutdown();
      return;
    }
    t.backend.markThreadSeen(id);
    await expect(t.backend.sendQueuedMessage(queued, "scheduled")).rejects.toThrow(/no longer needs attention/);
    t.backend.resumeQueue(id);
    expect(t.backend.getQueue(id).paused).toMatch(/no longer needs attention.*Remove the prompt and resume/);
    expect(t.store.listQueue(id)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("checks attention and browser authority for manual runs and again at queue dispatch", async () => {
    const t = await owned();
    const target = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(target.id) === "idle", "watched thread");
    const s = t.backend.createSchedule({ ...t.task, threadId: target.id,
      route: { ...t.route, targetMode: "auto", condition: "attention" } });
    t.store.updateThread(target.id, { attentionAt: null });
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/not ready/);
    expect(t.store.getSchedule(s.id)).toEqual(s);
    t.store.updateThread(target.id, { attentionAt: t.now() });
    t.backend.pauseForUser(t.owner.id);
    await t.backend.runScheduleNow(s.id);
    t.store.updateThread(target.id, { attentionAt: null });
    t.backend.resumeQueue(t.owner.id);
    expect(t.backend.getQueue(t.owner.id).paused).toMatch(/not ready/);
    t.store.updateThread(target.id, { attentionAt: t.now() });
    await t.backend.setAssistantBrowserProfile(t.owner.projectId, t.owner.id, 0, "off");
    t.backend.resumeQueue(t.owner.id);
    expect(t.backend.getQueue(t.owner.id).paused).toMatch(/access changed/);
    expect(t.store.listQueue(t.owner.id)).toHaveLength(1);
    expect(t.backend.getEvents(t.owner.id)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps a paused idle failure visible after a rename", async () => {
    const t = await owned();
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(worker.id) === "running", "worker running");
    const task = { ...t.task, when: { kind: "idle" }, threadId: worker.id, route: { ...t.route, targetMode: worker.permissionMode } } as const;
    const s = t.backend.createSchedule(task);
    await t.backend.interruptThread(worker.id);
    await waitFor(() => t.statusOf(worker.id) === "idle", "worker stopped");
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.backend.updateSchedule(s.id, { ...task, name: "Renamed" })).toMatchObject({ paused: true, lastError: expect.stringMatching(/stopped/) });
    t.backend.shutdown();
  });

  it("never replays an uncertain recurring assistant delivery", async () => {
    const t = await owned();
    const s = t.backend.createSchedule({ ...t.task, when: { kind: "cron", cron: "@hourly" } });
    const host = t.backend.scheduleTools["host"];
    const send = host.sendMessage.bind(host);
    vi.spyOn(host, "sendMessage").mockImplementationOnce((...args) => {
      send(...args);
      throw new Error("lost acknowledgement");
    });
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    await waitFor(() => t.results(t.owner.id).length === 1, "assistant sent");
    t.backend.shutdown();
    t.advance(3 * HOUR);
    const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await reopened.backend.runDueSchedules();
    expect(reopened.store.getSchedule(s.id)).toMatchObject({ nextRunAt: null, paused: false, lastError: expect.stringMatching(/unconfirmed/) });
    expect(() => reopened.backend.setSchedulePaused(s.id, true)).toThrow(/already dispatched/);
    expect(reopened.backend.getEvents(t.owner.id).filter(e => e.event.kind === "user")).toHaveLength(1);
    expect(reopened.runnersCreated()).toBe(0);
    reopened.backend.shutdown();
  });

  it.each(["unchanged", "revoked", "restored", "mismatched", "missing", "provider", "identity", "bad", "negative", "incomplete", "overflow"])("rechecks a %s legacy browser binding after restart", async reason => {
    const t = await owned();
    const { projectId, id } = t.owner;
    await t.backend.setAssistantBrowserProfile(projectId, id, 0, "alternate");
    const s = t.backend.createSchedule(t.task);
    const malformed: Record<string, string> = { bad: "07:1:alternate", negative: "-1:1:alternate", incomplete: "7:1", overflow: "999999999999999999999:1:alternate" };
    t.store["db"].prepare("UPDATE schedules SET assistant_access_revision = ? WHERE id = ?").run(malformed[reason] ?? "7:1:alternate", s.id);
    if (reason === "provider") t.store["db"].prepare("UPDATE schedules SET assistant_provider = 'codex' WHERE id = ?").run(s.id);
    if (reason === "identity") t.store["db"].prepare("UPDATE schedules SET assistant_primary = ? WHERE id = ?").run(t.first.id, s.id);
    if (reason === "revoked" || reason === "restored") await t.backend.setAssistantBrowserProfile(projectId, id, 1, "off");
    if (reason === "restored") await t.backend.setAssistantBrowserProfile(projectId, id, 2, "alternate");
    if (reason === "mismatched") t.store.setSetting(`assistantBrowser:${projectId}`, { revision: 1, profile: "home" });
    if (reason === "missing") t.store.setSetting(`assistantBrowser:${projectId}`, null);
    t.backend.shutdown();
    t.advance(MINUTE);
    const reopened = await makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    await reopened.backend.runDueSchedules();
    if (reason === "unchanged" || reason === "provider") {
      await waitFor(() => reopened.results(id).length === 1, "scheduled delivery");
      expect(reopened.store.getSchedule(s.id)).toMatchObject({ lastThreadId: id, nextRunAt: null, lastError: null });
      expect(reopened.runnersCreated()).toBe(1);
    } else {
      expect(reopened.store.getSchedule(s.id)).toMatchObject({ paused: true, lastThreadId: null, lastError: expect.any(String) });
      expect(() => reopened.backend.setSchedulePaused(s.id, false)).toThrow();
      expect(() => reopened.backend.updateSchedule(s.id, t.task)).toThrow();
      await expect(reopened.backend.runScheduleNow(s.id)).rejects.toThrow(/assistant|access|browser profile/i);
      expect(reopened.runnersCreated()).toBe(0);
    }
    expect(reopened.backend.getEvents(t.first.id)).toEqual([]);
    reopened.backend.shutdown();
  });

  it("ignores legacy MCP grant records when creating and resuming schedules", async () => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    t.backend.setSchedulePaused(s.id, true);
    t.store["db"].prepare("UPDATE schedules SET assistant_access_revision = ? WHERE id = ?").run("7:0:home", s.id);
    t.store.setSetting("integrationGrants:" + JSON.stringify([t.owner.projectId, t.owner.id]), { revision: 1, grants: [crypto.randomUUID()] });
    expect(() => t.backend.setSchedulePaused(s.id, false)).not.toThrow();
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    await waitFor(() => t.results(t.owner.id).length === 1, "scheduled delivery");
    expect(t.store.getSchedule(s.id)?.lastThreadId).toBe(t.owner.id);
    expect(t.backend.getEvents(t.first.id)).toEqual([]);
    await t.backend.shutdown();
  });

  it.each(["disabled", "replaced", "mode", "browser", "private"])("does not reroute when owner is %s", async reason => {
    const t = await owned();
    const s = t.backend.createSchedule(t.task);
    if (reason === "disabled") await t.backend.manageAssistant(t.owner.id, "disable");
    if (reason === "replaced") {
      await t.backend.manageAssistant(t.owner.id, "delete");
      await t.backend.createAssistant({ profile: { ...t.profile, assistantId: t.owner.projectId }, permissionMode: "auto" });
    }
    if (reason === "mode") t.store.updateThread(t.owner.id, { permissionMode: "bypassPermissions" });
    if (reason === "browser") await t.backend.setAssistantBrowserProfile(t.owner.projectId, t.owner.id, 0, "alternate");
    if (["mode", "replaced", "browser"].includes(reason)) {
      const live = t.store.getAssistantThread(t.owner.projectId)!;
      const input = { ...t.task, permissionMode: live.permissionMode, route: { ...t.route, primaryId: live.id } };
      expect(() => t.backend.updateSchedule(s.id, input)).toThrow(/access changed/);
      expect(t.store.getSchedule(s.id)?.route).toEqual(s.route);
      t.backend.setSchedulePaused(s.id, true);
      expect(() => t.backend.setSchedulePaused(s.id, false)).toThrow();
      // Independently exercise a due row with its original binding.
      t.store.saveSchedule(s);
    }
    if (reason === "private") t.store["db"].prepare("UPDATE threads SET privacy = 'private' WHERE id = ?").run(t.owner.id);
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, nextRunAt: null, lastThreadId: null, lastError: expect.any(String) });
    expect(t.runnersCreated()).toBe(0);
    t.backend.deleteSchedule(s.id);
    expect(t.backend.listSchedules()).toEqual([]);
    t.backend.shutdown();
  });

  it("rejects default fallback, project impersonation, private input and delegated route creation", async () => {
    const t = await owned();
    const hidden = legacyPrivateAssistant(t.store, "Private");
    expect(() => t.backend.createSchedule({ ...t.task, route: { ...t.route, assistantId: hidden.projectId, primaryId: hidden.id } })).toThrow(/unavailable/);
    for (const assistantId of [undefined, "", t.project.id, t.first.projectId]) {
      expect(() => t.backend.createSchedule({ ...t.task, route: { ...t.route, assistantId: assistantId! } })).toThrow();
    }
    expect(() => t.backend.createSchedule({ ...t.task, privacy: "private" } as ScheduleInput)).toThrow(/ordinary/);
    // A private thread made on the new thread page, not an assistant, can't be a schedule's thread.
    const own = withhold(t.store, (await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", fromUser: true })).id);
    await waitFor(() => t.statusOf(own.id) === "idle", "private turn");
    expect(() => t.backend.createSchedule({ ...t.task, threadId: own.id })).toThrow(/ordinary thread|isn't in this project/);
    const shared = t.backend.createSchedule(t.task);
    expect(() => t.backend.updateSchedule(shared.id, { ...t.task, threadId: own.id })).toThrow(/ordinary thread|isn't in this project/);
    t.backend.deleteSchedule(shared.id);
    // Nor of one sent straight to the thread, without an assistant.
    const plain = { ...t.task, route: undefined };
    expect(() => t.backend.createSchedule({ ...plain, threadId: own.id })).toThrow(/isn't in this project/);
    const direct = t.backend.createSchedule(plain);
    expect(() => t.backend.updateSchedule(direct.id, { ...plain, threadId: own.id })).toThrow(/isn't in this project/);
    t.backend.deleteSchedule(direct.id);
    expect(() => t.backend.scheduleTools.createFor(t.owner.id, "attempt", t.task)).toThrow(/editor/);
    expect(t.backend.listSchedules()).toEqual([]);
    t.backend.shutdown();
  });

  it("waits for idle and an empty queue, then claims once across restarts", async () => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const input = t.input({ when: { kind: "idle" }, threadId: id, permissionMode: "auto" });
    const s = t.backend.createSchedule(input);
    expect(s.nextRunAt).toBe(t.now() + MINUTE);
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/only when/);
    t.store.updateThread(id, { status: "running" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.queued(id)).toEqual([]);
    t.store.updateThread(id, { status: "idle" });
    t.store.enqueue({ id: "pending", threadId: id, text: "wait", attachments: [], createdAt: t.now() });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: t.now() + MINUTE, lastRunAt: null });
    t.store.dequeue("pending");
    t.backend.setSchedulePaused(s.id, true);
    t.backend.updateSchedule(s.id, { ...input, prompt: "follow up" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.results(id)).toHaveLength(1);
    t.backend.setSchedulePaused(s.id, false);
    t.backend.shutdown();

    const restart = () => makeBackend(t.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: t.now } });
    t.advance(MINUTE);
    const second = await restart();
    await Promise.all([second.backend.runDueSchedules(), second.backend.runDueSchedules()]);
    await waitFor(() => second.results(id).length === 2, "follow-up");
    expect(second.backend.getEvents(id).filter(e => e.event.kind === "user").at(-1)?.event).toMatchObject({ text: "follow up" });
    expect(second.backend.listSchedules()[0]).toMatchObject({ lastThreadId: id, nextRunAt: null, lastError: null });
    expect(() => second.backend.updateSchedule(s.id, input)).toThrow(/already dispatched/);
    expect(() => second.backend.setSchedulePaused(s.id, true)).toThrow(/already dispatched/);
    second.backend.shutdown();
    t.advance(HOUR);
    const third = await restart();
    await third.backend.runDueSchedules();
    expect(third.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(2);
    third.backend.shutdown();
  });

  it.each(["send", "save"])("does not replay a cancelled or unconfirmed follow-up after %s throws", async failure => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const input = t.input({ when: { kind: "idle" }, threadId: id });
    const cancelled = t.backend.createSchedule(input);
    t.backend.deleteSchedule(cancelled.id);
    const s = t.backend.createSchedule(input);
    const timed = t.backend.createSchedule(t.input({ when: { kind: "once", at: t.now() + 1000 } }));
    if (failure === "send") {
      const host = t.backend.scheduleTools["host"];
      const send = host.sendMessage.bind(host);
      vi.spyOn(host, "sendMessage").mockImplementationOnce((...args) => {
        send(...args);
        throw new Error("lost acknowledgement");
      });
    } else {
      const save = t.store.saveSchedule.bind(t.store);
      vi.spyOn(t.store, "saveSchedule").mockImplementation(row => {
        if (row.id === s.id && row.lastThreadId !== null) throw new Error("completion write failed");
        save(row);
      });
    }
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(timed.id)?.lastThreadId).toBeTruthy();
    await waitFor(() => t.results(id).length === 2, "delivery");
    t.backend.shutdown();
    t.advance(HOUR);
    const reopened = await makeBackend(t.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: t.now } });
    expect(() => reopened.backend.setSchedulePaused(s.id, true)).toThrow(/already dispatched/);
    expect(() => reopened.backend.updateSchedule(s.id, input)).toThrow(/already dispatched/);
    expect(reopened.store.getSchedule(s.id)).toMatchObject({ paused: false, nextRunAt: null, lastError: expect.stringMatching(/unconfirmed/) });
    expect(reopened.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(2);
    reopened.backend.shutdown();
  });

  it("does not restart stopped work even after relaunch", async () => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "running", "slow turn");
    const s = t.backend.createSchedule(t.input({ when: { kind: "idle" }, threadId: id }));
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "stop");
    t.backend.shutdown();
    t.advance(MINUTE);
    const reopened = await makeBackend(t.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: t.now } });
    expect(reopened.store.getSchedule(s.id)).toMatchObject({ paused: true, lastError: expect.stringMatching(/stopped/) });
    expect(reopened.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(1);
    reopened.backend.shutdown();
  });

  it("remembers Stop before resume through another restart", async () => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "approval");
    const s = t.backend.createSchedule(t.input({ when: { kind: "idle" }, threadId: id }));
    t.backend.shutdown();
    const restart = () => makeBackend(t.dir, { backend: { scheduleTimer: false, sweepIntervalMs: 0, now: t.now } });
    const second = await restart();
    await second.backend.interruptThread(id);
    expect(second.backend.getEvents(id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/stopped before it resumed/) });
    second.backend.shutdown();
    t.advance(MINUTE);
    const third = await restart();
    expect(third.store.getSchedule(s.id)).toMatchObject({ paused: true, lastError: expect.stringMatching(/unfinished|stopped/) });
    expect(third.runnersCreated()).toBe(0);
    third.backend.shutdown();
  });

  it("never sends without a durable claim or to an assistant or settled thread", async () => {
    const t = await scheduling();
    const assistant = await t.backend.createAssistant({});
    expect(() => t.backend.createSchedule(t.input({ when: { kind: "idle" }, projectId: assistant.projectId, threadId: assistant.id }))).toThrow(/ordinary/);
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const input = t.input({ when: { kind: "idle" }, threadId: id });
    const s = t.backend.createSchedule(input);
    vi.spyOn(t.store, "saveSchedule").mockImplementationOnce(() => { throw new Error("claim failed"); });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ paused: true, lastError: "claim failed" });
    expect(t.backend.getEvents(id).filter(e => e.event.kind === "user")).toHaveLength(1);
    await t.backend.settleThread(id);
    expect(() => t.backend.createSchedule(input)).toThrow(/ordinary/);
    t.backend.shutdown();
  });

  it("defers while the thread has background work", async () => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "background", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(id) === "idle" && t.results(id).length === 1, "background task");
    const s = t.backend.createSchedule(t.input({ when: { kind: "idle" }, threadId: id, permissionMode: "bypassPermissions" }));
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.store.getSchedule(s.id)).toMatchObject({ nextRunAt: t.now() + MINUTE, lastRunAt: null });
    t.backend.shutdown();
  });

  it("pauses on increased authority or missing targets and never reroutes", async () => {
    const t = await scheduling();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const input = t.input({ when: { kind: "idle" }, threadId: id, permissionMode: "auto" });
    expect(() => t.backend.createSchedule({ ...input, threadId: null })).toThrow(/ordinary/);
    expect(() => t.backend.scheduleTools.createFor(id, "request", input)).toThrow(/userRequested/);
    const s = t.backend.createSchedule(input);
    t.store.updateThread(id, { permissionMode: "bypassPermissions" });
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.backend.listSchedules()[0]).toMatchObject({ paused: true, lastError: expect.stringMatching(/permissions increased/) });
    expect(t.results(id)).toHaveLength(1);
    t.backend.setSchedulePaused(s.id, false);
    await t.backend.deleteThread(id, false);
    t.advance(MINUTE);
    await t.backend.runDueSchedules();
    expect(t.backend.listSchedules()[0]).toMatchObject({ paused: true, lastError: expect.stringMatching(/ordinary/) });
    t.backend.deleteSchedule(s.id);
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.threads()).toEqual([]);
    expect(t.backend.listSchedules()).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["0 * * * *", "0 12 * * *"])("reports missed runs across paused edits (%s) without dispatching duplicates", async cron => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    t.backend.setSchedulePaused(s.id, true);
    t.advance(2 * HOUR);
    t.backend.updateSchedule(s.id, t.input({ name: "during pause", when: { kind: "cron", cron } }));
    const resumed = t.backend.setSchedulePaused(s.id, false);
    expect(resumed).toMatchObject({ skippedAt: s.nextRunAt, lastError: null });
    expect(resumed.nextRunAt).toBeGreaterThan(t.now());
    expect(t.backend.updateSchedule(s.id, t.input({ name: "renamed" })).skippedAt).toBe(s.nextRunAt);
    expect(t.threads()).toHaveLength(0);
    t.backend.shutdown();
  });

  it("checks what it's given, and names a schedule after its prompt", async () => {
    const t = await scheduling();
    expect(() => t.backend.createSchedule(t.input({ prompt: "  " }))).toThrow(/needs a prompt/);
    expect(() => t.backend.createSchedule(t.input({ when: { kind: "once", at: t.now() - 1 } }))).toThrow(/has passed/);
    expect(() => t.backend.createSchedule(t.input({ when: { kind: "cron", cron: "0 9 * *" } }))).toThrow(/five fields/);
    expect(() => t.backend.createSchedule(t.input({ when: { kind: "cron", cron: "0 0 31 2 *" } }))).toThrow(/never matches/);
    expect(() => t.backend.createSchedule(t.input({ threadId: "nope" }))).toThrow(/isn't in this project/);
    expect(() => t.backend.createSchedule(t.input({ projectId: "nope" }))).toThrow(/Unknown project/);
    expect(() => t.backend.createSchedule(t.input({ permissionMode: "yolo" as never }))).toThrow(/Invalid permission mode/);

    const s = t.backend.createSchedule(t.input({ prompt: "check my PRs\nand fix them" }));
    expect(s).toMatchObject({ name: "check my PRs", paused: false, nextRunAt: nextHour(t.now()), lastRunAt: null });
    expect(t.events.at(-1)).toEqual({ type: "schedules-changed", schedules: [s] });
  });

  it("starts a new thread with its settings when due, then waits for its next time", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(0); // not due yet

    t.setClock(s.nextRunAt!);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    const thread = t.threads()[0];
    expect(thread).toMatchObject({ workspace: "local", permissionMode: "auto", effort: "low" });
    // The fake agent reports a model of its own once it runs; the session was started with the schedule's.
    expect(t.runnerThreads[0]).toMatchObject({ model: "claude-haiku-5-5" });
    expect(t.backend.getEvents(thread.id)[0].event).toMatchObject({ kind: "user", text: "check my PRs", scheduled: { id: s.id, name: s.name } });
    expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: s.nextRunAt! + HOUR, lastRunAt: s.nextRunAt, lastThreadId: thread.id, lastError: null });
    // It finishes like any thread, and then needs the user.
    await waitFor(() => t.statusOf(thread.id) === "idle", "the scheduled turn");
    await waitFor(() => t.thread(thread.id)!.attentionAt !== null, "the thread to need the user");

    // Running again at the same moment doesn't run it twice.
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("runs once when the timer and the sweep's backstop find it due together", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    t.setClock(s.nextRunAt!);
    await Promise.all([t.backend.runDueSchedules(), t.backend.runDueSchedules()]);
    expect(t.threads()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("runs by itself on its timer while nimis is open", async () => {
    const t = await makeProject({ backend: { sweepIntervalMs: 0 } });
    const s = t.backend.createSchedule({
      projectId: t.project.id,
      name: "",
      prompt: "on time",
      when: { kind: "once", at: Date.now() + 300 },
      threadId: null,
      workspace: "local",
      model: "claude-haiku-5-5",
      permissionMode: "auto",
      effort: "low",
    });
    await waitFor(() => t.backend.listThreads(t.project.id).length === 1, "the scheduled thread");
    expect(t.backend.listSchedules()[0]).toMatchObject({ id: s.id, nextRunAt: null, lastThreadId: t.backend.listThreads(t.project.id)[0].id });
    t.backend.shutdown();
  });

  it("stops running once deleted", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    t.backend.deleteSchedule(s.id);
    expect(t.events.at(-1)).toEqual({ type: "schedules-changed", schedules: [] });
    t.setClock(s.nextRunAt!);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(0);
  });

  it("runs a one-off once, after which it's done and can't be resumed without a new time", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input({ when: { kind: "once", at: t.now() + 30 * MINUTE } }));
    t.advance(30 * MINUTE);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: null, paused: false });
    t.backend.setSchedulePaused(s.id, true);
    expect(() => t.backend.setSchedulePaused(s.id, false)).toThrow(/has passed.*Run now/);
    t.backend.shutdown();
  });

  it("catches up once at launch on runs missed while nimis was closed, then goes on from then", async () => {
    const first = await scheduling();
    const s = first.backend.createSchedule(first.input());
    first.backend.shutdown();
    // Closed for five and a half hours: five runs missed.
    const reopened = first.now() + 5.5 * HOUR;
    const second = await makeBackend(first.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: () => reopened } }); // same database
    await waitFor(() => second.backend.listThreads(first.project.id).length === 1, "the caught-up run");
    await new Promise((r) => setTimeout(r, 50));
    expect(second.backend.listThreads(first.project.id)).toHaveLength(1);
    expect(second.backend.listSchedules()[0]).toMatchObject({ id: s.id, nextRunAt: nextHour(reopened), lastRunAt: reopened });
    second.backend.shutdown();
  });

  it("skips its runs while paused, and resuming goes on from its next time", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    expect(t.backend.setSchedulePaused(s.id, true)).toMatchObject({ paused: true, nextRunAt: null });
    t.advance(3 * HOUR);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(0);
    expect(t.backend.setSchedulePaused(s.id, false)).toMatchObject({ paused: false, nextRunAt: nextHour(t.now()) });
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(0);
  });

  it("runs now without moving its next run, and resolves with the thread", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    const thread = await t.backend.runScheduleNow(s.id);
    expect(t.threads().map((th) => th.id)).toEqual([thread.id]);
    expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: s.nextRunAt, lastRunAt: t.now(), lastThreadId: thread.id });
    t.backend.shutdown();
  });

  it("sends its prompt to the thread it's for, and pauses once that thread is deleted", async () => {
    const t = await scheduling();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    await t.backend.settleThread(thread.id);
    const s = t.backend.createSchedule(t.input({ threadId: thread.id, prompt: "check again" }));

    t.setClock(s.nextRunAt!);
    await t.backend.runDueSchedules();
    expect(t.threads()).toHaveLength(1);
    // Sent as the user would, which takes it back from the settled threads.
    expect(t.thread(thread.id)!.settledAt).toBeNull();
    await waitFor(() => t.results(thread.id).length === 2, "the scheduled turn");
    expect(t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user").map((e) => (e.event as { text: string }).text)).toEqual(["first", "check again"]);
    expect(t.backend.listSchedules()[0]).toMatchObject({ lastThreadId: thread.id, lastError: null });

    await t.backend.deleteThread(thread.id, false);
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.backend.listSchedules()[0]).toMatchObject({ paused: true, nextRunAt: null, lastError: expect.stringMatching(/thread was deleted/) });
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/thread was deleted/);
    // Editing it to start new threads clears the reason; it stays paused until resumed.
    expect(t.backend.updateSchedule(s.id, t.input({ threadId: null }))).toMatchObject({ paused: true, lastError: null });
  });

  it("doesn't pile up copies in a busy thread's queue: a run whose last copy is still waiting is skipped", async () => {
    const t = await scheduling();
    // Held at an approval, so messages to it wait in its queue.
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    // Something else waiting in the queue doesn't hold the schedule back; only its own last prompt does.
    t.backend.sendMessage(thread.id, "something else");
    const s = t.backend.createSchedule(t.input({ threadId: thread.id, prompt: "check again" }));
    t.setClock(s.nextRunAt!);
    await t.backend.runDueSchedules();
    expect(t.queued(thread.id)).toEqual(["something else", "check again"]);
    expect(t.backend.listSchedules()[0].lastError).toBeNull();
    t.advance(HOUR);
    await t.backend.runDueSchedules();
    expect(t.queued(thread.id)).toEqual(["something else", "check again"]);
    expect(t.backend.listSchedules()[0]).toMatchObject({ nextRunAt: s.nextRunAt! + 2 * HOUR, lastError: expect.stringMatching(/still waiting in the thread's queue/) });
    t.backend.shutdown();
  });

  it("marks the turns it starts as scheduled, directly and through the stored queue", async () => {
    const t = await scheduling();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const s = t.backend.createSchedule(t.input({ threadId: thread.id, prompt: "check again", name: "Nightly check" }));
    t.setClock(s.nextRunAt!);
    await t.backend.runDueSchedules();
    expect(t.queued(thread.id)).toEqual(["check again"]);
    // The stored queue entry keeps where it came from, as a restarted Nimis would read it.
    expect(new Store(t.store.file).listQueue(thread.id)[0].origin).toEqual({ scheduled: { id: s.id, name: "Nightly check" } });
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.results(thread.id).length === 2, "the scheduled turn");
    const users = () => t.backend.getEvents(thread.id).flatMap(({ event }) => event.kind === "user" ? [event] : []);
    expect(users()[1]).toMatchObject({ text: "check again", scheduled: { id: s.id, name: "Nightly check" } });
    expect(users()[0]).not.toHaveProperty("scheduled");
    // Unnamed, straight to an idle thread.
    const unnamed = t.backend.createSchedule(t.input({ threadId: thread.id, prompt: "and again" }));
    t.setClock(unnamed.nextRunAt! + HOUR);
    await t.backend.runScheduleNow(unnamed.id);
    await waitFor(() => users().length === 3, "the second scheduled message");
    expect(users()[2]).toMatchObject({ text: "and again", scheduled: { id: unnamed.id, name: "and again" } });
    t.backend.shutdown();
  });

  it("is refused while work is stopped at the usage limit, says why, and runs again at its next time", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    t.store.setSetting("planUsage", { windows: [{ id: "seven_day", utilization: 0.95, resetsAt: t.now() + 10 * HOUR, status: "allowed" }], at: t.now() } satisfies PlanUsage);
    await t.backend.updateSettings({ usageStopPercent: 90 });
    // The backend reads usage at start; a reopened one sees it.
    const reopened = await makeBackend(t.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: () => s.nextRunAt! } });
    await waitFor(() => reopened.backend.listSchedules()[0].lastRunAt !== null, "the run at launch");
    expect(reopened.backend.listThreads(t.project.id)).toHaveLength(0);
    expect(reopened.backend.listSchedules()[0]).toMatchObject({ paused: false, nextRunAt: s.nextRunAt! + HOUR, lastError: expect.stringMatching(/Nimis stopped Claude Code's threads/) });
  });

  it("is refused while work is stopped when it writes to an existing thread", async () => {
    const t = await scheduling();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const s = t.backend.createSchedule(t.input({ threadId: thread.id, prompt: "check again" }));
    t.backend.shutdown();
    t.store.setSetting("planUsage", { windows: [{ id: "seven_day", utilization: 0.95, resetsAt: s.nextRunAt! + 10 * HOUR, status: "allowed" }], at: t.now() } satisfies PlanUsage);
    t.store.setSetting("usageStopPercent", 90);
    const reopened = await makeBackend(t.dir, { backend: { sweepIntervalMs: 0, scheduleTimer: false, now: () => s.nextRunAt! } });
    await waitFor(() => reopened.backend.listSchedules()[0].lastRunAt !== null, "the run at launch");
    expect(reopened.backend.listSchedules()[0].lastError).toMatch(/Nimis stopped Claude Code's threads/);
    expect(reopened.eventKinds(thread.id).filter((k) => k === "user")).toHaveLength(1);
  });

  it("goes with its project", async () => {
    const t = await scheduling();
    t.backend.createSchedule(t.input());
    await t.backend.removeProject(t.project.id);
    expect(t.backend.listSchedules()).toEqual([]);
    expect(t.events.findLast((e) => e.type === "schedules-changed")).toEqual({ type: "schedules-changed", schedules: [] });
  });

  it("keeps a paused schedule paused when it's edited, and checks the edit", async () => {
    const t = await scheduling();
    const s = t.backend.createSchedule(t.input());
    t.backend.setSchedulePaused(s.id, true);
    expect(() => t.backend.updateSchedule(s.id, t.input({ when: { kind: "once", at: t.now() - 1 } }))).toThrow(/has passed/);
    expect(t.backend.updateSchedule(s.id, t.input({ name: "Renamed", when: { kind: "cron", cron: "30 * * * *" } }))).toMatchObject({ name: "Renamed", paused: true, nextRunAt: null });
    const half = new Date(t.now());
    half.setMinutes(half.getMinutes() < 30 ? 30 : 90, 0, 0);
    expect(t.backend.setSchedulePaused(s.id, false).nextRunAt).toBe(half.getTime());
  });
});

describe("the schedule timer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits in steps for a run further off than a timer can wait, and runs it once when due", async () => {
    const t = await makeProject({ backend: { sweepIntervalMs: 0, scheduleTimer: false } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = Date.now();
    const started: string[] = [];
    const scheduler = new Scheduler(t.store, () => {}, {
      now: () => clock,
      workerRoles: () => [],
      recovering: () => false,
      followUpInput: () => { throw new Error("Unexpected delegated follow-up"); },
      checkParticipants: () => { throw new Error("Unexpected delegated follow-up"); },
      assistantRevision: () => { throw new Error("Unexpected assistant schedule"); },
      followUpReady: () => false, usageStopped: () => false,
      getThread: () => undefined,
      createThread: async (input) => {
        started.push(input.prompt);
        return { id: "t" } as never;
      },
      sendMessage: () => {},
    });
    const due = clock + 40 * 24 * HOUR;
    scheduler.create({ projectId: t.project.id, name: "", prompt: "monthly", when: { kind: "once", at: due }, threadId: null, workspace: "local", model: "m", permissionMode: "auto", effort: "low" });
    expect(vi.getTimerCount()).toBe(1);

    // The longest a timer waits: nothing's due yet, and it waits again.
    clock += MAX_TIMER_MS;
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS);
    expect(started).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // A timer that fires a moment early waits again too.
    clock = due - 1;
    await vi.runOnlyPendingTimersAsync();
    expect(started).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    clock = due;
    await vi.runOnlyPendingTimersAsync();
    expect(started).toEqual(["monthly"]);
    expect(vi.getTimerCount()).toBe(0);
    scheduler.stop();
  });
});

describe("cleanup of settled threads", () => {
  it("leaves a settled thread that a schedule still writes to", async () => {
    const t = await scheduling();
    await t.backend.updateSettings({ cleanUpAfterHours: 1 });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    await t.backend.settleThread(thread.id);
    const s = t.backend.createSchedule(t.input({ threadId: thread.id, when: { kind: "cron", cron: "0 0 1 1 *" } }));
    t.advance(2 * HOUR);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeDefined();
    // Once the schedule is paused, the thread is cleaned up as usual.
    t.backend.setSchedulePaused(s.id, true);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
  });
});
