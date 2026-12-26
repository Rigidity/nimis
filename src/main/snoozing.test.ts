import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_SNOOZE_MINUTES } from "@shared/types";
import { describe, expect, it, vi } from "vitest";
import { makeBackend, makeProject, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";

describe("snoozing", () => {
  const HOUR = 3_600_000;

  /** A backend that wakes snoozed threads only when the test says, on a clock the test moves. */
  async function snoozingProject() {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, snoozeTimer: false, now: () => clock } });
    const idleThread = async (prompt: string) => {
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
      await waitFor(() => t.statusOf(thread.id) === "idle", `${prompt}'s turn`);
      return t.thread(thread.id)!;
    };
    return { ...t, idleThread, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  it("hides a thread until its time is up, then brings it back to the top", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    const b = await t.idleThread("b");
    const ids = () => t.backend.listThreads(t.project.id).map((th) => th.id);
    expect(ids()).toEqual([b.id, a.id]);

    t.backend.snoozeThread(b.id, 60);
    // Snoozing isn't activity, so the thread keeps its age.
    expect(t.thread(b.id)).toMatchObject({ snoozedUntil: t.now() + HOUR, updatedAt: b.updatedAt, settledAt: null });
    // Moved below a while it was snoozed.
    t.backend.reorderThreads(t.project.id, [a.id, b.id]);

    t.advance(HOUR - 1);
    t.backend.wakeSnoozed();
    expect(t.thread(b.id)!.snoozedUntil).not.toBeNull();

    t.advance(1);
    t.backend.wakeSnoozed();
    expect(t.thread(b.id)).toMatchObject({ snoozedUntil: null, updatedAt: b.updatedAt });
    expect(ids()).toEqual([b.id, a.id]);
  });

  it("snoozing again sets a new time, and unsnoozing brings it back now, to the top", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    const b = await t.idleThread("b");
    t.backend.snoozeThread(b.id, 60);
    t.backend.snoozeThread(b.id, 180);
    expect(t.thread(b.id)!.snoozedUntil).toBe(t.now() + 3 * HOUR);
    t.backend.reorderThreads(t.project.id, [a.id, b.id]);
    t.backend.unsnoozeThread(b.id);
    expect(t.thread(b.id)).toMatchObject({ snoozedUntil: null, updatedAt: b.updatedAt });
    expect(t.backend.listThreads(t.project.id).map((th) => th.id)).toEqual([b.id, a.id]);
  });

  it("resuming its paused queue, or sending a queued message early, wakes a snoozed thread", async () => {
    const t = await snoozingProject();
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "running", "the turn to start");
    t.backend.sendMessage(a.id, "queued");
    await t.backend.interruptThread(a.id, { pauseQueue: true });
    await waitFor(() => t.statusOf(a.id) === "idle", "the stop");
    expect(t.backend.getQueue(a.id).paused).toMatch(/stopped/);
    t.backend.snoozeThread(a.id, 60);
    t.backend.resumeQueue(a.id);
    expect(t.thread(a.id)!.snoozedUntil).toBeNull();
    await waitFor(() => t.backend.getQueue(a.id).items.length === 0 && t.statusOf(a.id) === "idle", "the queued turn");

    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "slow two", workspace: "local" });
    await waitFor(() => t.statusOf(b.id) === "running", "b's turn to start");
    t.backend.sendMessage(b.id, "steer me");
    t.backend.snoozeThread(b.id, 60);
    await t.backend.sendQueuedMessage(t.backend.getQueue(b.id).items[0].id, "steer");
    expect(t.thread(b.id)!.snoozedUntil).toBeNull();
    await waitFor(() => t.statusOf(b.id) === "idle", "b's turn");
  });

  it("the minute sweep wakes due threads too, in case the wake timer ran late", async () => {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 50, snoozeTimer: false, now: () => clock } });
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle", "a's turn");
    t.backend.snoozeThread(a.id, 60);
    await new Promise((r) => setTimeout(r, 150));
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
    clock += HOUR;
    await waitFor(() => t.thread(a.id)!.snoozedUntil === null, "the sweep", 3000);
  });

  it("a thread due back while it's being deleted doesn't spin the wake timer, and comes back if the delete is refused", async () => {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => clock } });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { worktreePath } = t.thread(thread.id)!;
    // Uncommitted work, so removing the worktree is refused and the thread kept.
    writeFileSync(join(worktreePath!, "work.txt"), "unsaved");
    t.backend.snoozeThread(thread.id, 60);
    clock += HOUR;
    const listed = vi.spyOn(t.store, "snoozedThreads");
    // Caught at once: the refusal comes before the test waits for it.
    const deleting = t.backend.deleteThread(thread.id, true).catch((err: unknown) => err);
    expect(() => t.backend.snoozeThread(thread.id, 60)).toThrow(/being deleted/);
    t.backend.wakeSnoozed();
    expect(t.thread(thread.id)!.snoozedUntil).not.toBeNull();
    const before = listed.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    // Without the thread being deleted left out, a 0ms timer would read the snoozes over and over.
    expect(listed.mock.calls.length - before).toBeLessThan(3);
    expect(String(await deleting)).toMatch(/kept/);
    expect(t.thread(thread.id)!.snoozedUntil).toBeNull();
  });

  it("your own message wakes a snoozed thread; another thread's doesn't", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    const sender = await t.idleThread("sender");
    t.backend.snoozeThread(a.id, 60);
    t.backend.sendMessage(a.id, "from another thread", sender.id);
    await waitFor(() => t.statusOf(a.id) === "idle", "the agent's message's turn");
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
    t.backend.sendMessage(a.id, "back to it");
    expect(t.thread(a.id)!.snoozedUntil).toBeNull();
    await waitFor(() => t.statusOf(a.id) === "idle", "the next turn");
  });

  it("keeps a snoozed approval pending and directly answerable", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    const sender = await t.idleThread("sender");
    t.backend.snoozeThread(a.id, 60);
    t.backend.sendMessage(a.id, "use a tool", sender.id);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.statusOf(a.id) === "idle", "the turn");
  });

  it("settling ends a snooze, and a settled thread can't be snoozed", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    t.backend.snoozeThread(a.id, 60);
    await t.backend.settleThread(a.id);
    expect(t.thread(a.id)).toMatchObject({ snoozedUntil: null });
    expect(t.thread(a.id)!.settledAt).not.toBeNull();
    expect(() => t.backend.snoozeThread(a.id, 60)).toThrow(/settled/);
  });

  it("can snooze an existing approval without answering it", async () => {
    const t = await snoozingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.snoozeThread(thread.id, 60);
    expect(t.thread(thread.id)!.snoozedUntil).not.toBeNull();
    t.backend.unsnoozeThread(thread.id);
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
  });

  it("waits out a snooze longer than a timer can hold in steps, rather than firing at once", async () => {
    const clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => clock } });
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle", "a's turn");
    const listed = vi.spyOn(t.store, "snoozedThreads");
    t.backend.snoozeThread(a.id, 60 * 24 * 60); // 60 days, past setTimeout's ~24.8-day limit
    await new Promise((r) => setTimeout(r, 50));
    // A delay over the limit would fire after 1ms, and again and again.
    expect(listed.mock.calls.length).toBeLessThan(3);
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
    t.backend.shutdown();
  });

  it("stops waking threads once it shuts down", async () => {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => clock } });
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle", "a's turn");
    t.backend.snoozeThread(a.id, 0.002); // 120ms
    t.backend.shutdown();
    clock += 60_000;
    await new Promise((r) => setTimeout(r, 300));
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
  });

  it("rejects a snooze that isn't a positive length", async () => {
    const t = await snoozingProject();
    const a = await t.idleThread("a");
    for (const minutes of [0, -5, Number.NaN, Infinity, 10_000_000]) expect(() => t.backend.snoozeThread(a.id, minutes)).toThrow(/positive number of minutes/);
    expect(t.thread(a.id)!.snoozedUntil).toBeNull();
  });

  it("wakes threads on its own once their time is up, one after another", async () => {
    const t = await makeProject({ backend: { sweepIntervalMs: 0 } });
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "b", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle" && t.statusOf(b.id) === "idle", "the turns");
    t.backend.snoozeThread(a.id, 0.002); // 120ms
    t.backend.snoozeThread(b.id, 0.02); // 1.2s, so a stalled test run doesn't wake both at once
    expect(t.thread(a.id)!.snoozedUntil).not.toBeNull();
    await waitFor(() => t.thread(a.id)!.snoozedUntil === null, "the first wake", 3000);
    expect(t.thread(b.id)!.snoozedUntil).not.toBeNull();
    // The timer is set again for the next one.
    await waitFor(() => t.thread(b.id)!.snoozedUntil === null, "the second wake", 3000);
  });

  it("brings back threads whose snooze ended while nimis was closed", async () => {
    const first = await snoozingProject();
    const a = await first.idleThread("a");
    const b = await first.idleThread("b");
    first.backend.snoozeThread(a.id, 60);
    first.backend.snoozeThread(b.id, 600);
    first.backend.shutdown();

    const later = first.now() + 2 * HOUR;
    const second = await makeBackend(first.dir, { backend: { sweepIntervalMs: 0, now: () => later } });
    expect(second.thread(a.id)!.snoozedUntil).toBeNull();
    expect(second.thread(b.id)!.snoozedUntil).toBe(first.now() + 10 * HOUR);
    second.backend.shutdown();
  });

  it("sets the wake timer at launch for threads still snoozed", async () => {
    const first = await snoozingProject();
    const a = await first.idleThread("a");
    first.backend.snoozeThread(a.id, 60);
    first.backend.shutdown();
    const due = first.thread(a.id)!.snoozedUntil!;
    // Launched 300ms before it's due, on a clock that then jumps to the due time, so only a timer
    // set at launch (300ms on the real clock) can wake it.
    let clock = due - 300;
    const second = await makeBackend(first.dir, { backend: { sweepIntervalMs: 0, now: () => clock } });
    expect(second.thread(a.id)!.snoozedUntil).toBe(due);
    clock = due;
    await waitFor(() => second.thread(a.id)!.snoozedUntil === null, "the wake timer", 3000);
    second.backend.shutdown();
  });

  it("migrates an existing database with no thread snoozed", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    // Every migration before the one that added snoozed_until.
    const before = 9;
    for (const m of MIGRATIONS.slice(0, before)) old.exec(m);
    old.exec(`PRAGMA user_version = ${before}`);
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();
    expect(new Store(file).getThread("t")).toMatchObject({ snoozedUntil: null });
  });

  it("keeps the snooze lengths in Settings sorted, without repeats, and refuses ones that won't do", async () => {
    const t = await makeBackend(tempDir());
    expect(t.backend.getSettings().snoozeMinutes).toEqual([60, 180, 1440, 4320, 10080]);
    expect((await t.backend.updateSettings({ snoozeMinutes: [1440, 30, 30] })).snoozeMinutes).toEqual([30, 1440]);
    await expect(t.backend.updateSettings({ snoozeMinutes: [] })).rejects.toThrow(/at least one/);
    for (const bad of [[1.5], [0], [-5], [MAX_SNOOZE_MINUTES + 1], "60" as unknown as number[]]) {
      await expect(t.backend.updateSettings({ snoozeMinutes: bad })).rejects.toThrow(/whole numbers/);
    }
    await expect(t.backend.updateSettings({ snoozeMinutes: Array.from({ length: 13 }, (_, i) => i + 1) })).rejects.toThrow(/at most 12/);
    expect(t.backend.getSettings().snoozeMinutes).toEqual([30, 1440]);
  });
});
