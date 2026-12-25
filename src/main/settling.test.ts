import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { holdNextTurn, makeBackend, makeProject, sh, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import type { RunnerHooks } from "./runner";

describe("settling", () => {
  const DAY = 86_400_000;

  /** A backend whose cleanup sweep only runs when the test calls it, on a clock the test moves. */
  async function settlingProject() {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => clock } });
    return { ...t, advance: (ms: number) => (clock += ms), now: () => clock };
  }

  async function worktreeThread(t: Awaited<ReturnType<typeof settlingProject>>, prompt = "hello") {
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    return t.thread(thread.id)!;
  }

  it("settling stops the session, and sending a message takes the thread back to the top", async () => {
    const t = await settlingProject();
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle", "a's turn");
    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "b", workspace: "local" });
    await waitFor(() => t.statusOf(b.id) === "idle", "b's turn");
    const before = t.thread(a.id)!;

    await t.backend.settleThread(a.id);
    expect(t.thread(a.id)).toMatchObject({ settledAt: t.now(), updatedAt: before.updatedAt });

    t.backend.sendMessage(a.id, "back to it");
    // The settled session was stopped, so the message starts a new one.
    expect(t.runnersCreated()).toBe(3);
    expect(t.thread(a.id)!.settledAt).toBeNull();
    expect(t.backend.listThreads(t.project.id).map((th) => th.id)).toEqual([a.id, b.id]);
    await waitFor(() => t.statusOf(a.id) === "idle", "the next turn");
    // A new session resumes the stored one.
    expect(t.runnerThreads.at(-1)?.sessionId).toBe(before.sessionId);
  });

  it("settling a thread mid-approval cancels the approval and marks where the turn ended", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.settleThread(thread.id);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the session to end");
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.eventKinds(thread.id)).not.toContain("denied");
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/ended before this turn finished/) });
  });

  it("won't settle a thread that's still being set up", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await expect(t.backend.settleThread(thread.id)).rejects.toThrow(/still being set up/);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  });

  it("won't settle a thread that's being deleted", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const deleting = t.backend.deleteThread(thread.id, false);
    await expect(t.backend.settleThread(thread.id)).rejects.toThrow(/being deleted/);
    await deleting;
  });

  it("unsettling keeps the thread and moves it to the top of its project", async () => {
    const t = await settlingProject();
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "b", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle" && t.statusOf(b.id) === "idle", "the turns");
    const before = t.thread(a.id)!.updatedAt;
    await t.backend.settleThread(a.id);
    t.backend.unsettleThread(a.id);
    expect(t.thread(a.id)).toMatchObject({ settledAt: null, updatedAt: before });
    expect(t.backend.listThreads(t.project.id).map((th) => th.id)).toEqual([a.id, b.id]);
    // Nothing cleans it up later.
    t.advance(30 * DAY);
    await t.backend.sweepSettled();
    expect(t.thread(a.id)).toBeDefined();
  });

  it("settling while a name is being generated cancels it", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello there", workspace: "local" });
    await waitFor(() => t.backend.titlingThreads().includes(thread.id), "the name to start generating");
    await t.backend.settleThread(thread.id);
    expect(t.backend.titlingThreads()).toEqual([]);
  });

  it("migrates an existing database with no thread settled", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 5)) old.exec(m);
    old.exec("PRAGMA user_version = 5");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();
    expect(new Store(file).getThread("t")).toMatchObject({ settledAt: null, cleanupBlocked: null });
  });

  it.each([false, true])("keeps a settled thread while messages wait in its queue, and cleans it up once they're gone (worktree removed: %s)", async (gone) => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    const later = holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(thread.id, "now");
    t.backend.sendMessage(thread.id, "later");
    expect(t.queued(thread.id)).toEqual(["later"]);
    await t.backend.settleThread(thread.id);
    later();
    // Also with its worktree gone already, which a thread left alone for good can look like too.
    if (gone) await t.backend.removeDiskWorktree(thread.worktreePath!);
    const { updatedAt } = t.thread(thread.id)!;

    t.advance(3 * DAY);
    await t.backend.sweepSettled();
    expect(t.queued(thread.id)).toEqual(["later"]);
    expect(t.thread(thread.id)).toMatchObject({ cleanupBlocked: "It has queued messages.", updatedAt });
    expect(existsSync(thread.worktreePath!)).toBe(!gone);

    t.backend.removeQueuedMessage(t.store.listQueue(thread.id)[0]!.id);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(thread.worktreePath!)).toBe(false);
  });

  it("cleans up a settled thread once it's due, with its worktree and branch", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    await t.backend.settleThread(thread.id);

    t.advance(3 * DAY - 60_000);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeDefined();

    t.advance(60_000);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(thread.worktreePath!)).toBe(false);
    expect(sh(t.repo, "branch", "--list", thread.branch!)).toBe("");
    expect(t.events).toContainEqual({ type: "thread-deleted", threadId: thread.id });
  });

  it("still holds a thread for uncommitted work, and leaves other worktrees alone, while the folder they're in is missing", async () => {
    const t = await settlingProject();
    const [settled, active] = [await worktreeThread(t), await worktreeThread(t)];
    writeFileSync(join(settled.worktreePath!, "notes.txt"), "not committed\n");
    writeFileSync(join(active.worktreePath!, "wip.txt"), "staged\n");
    sh(active.worktreePath!, "add", "wip.txt");
    await t.backend.settleThread(settled.id);
    t.advance(3 * DAY);
    await t.backend.sweepSettled();
    const held = { cleanupBlocked: expect.stringMatching(/uncommitted changes/) };
    expect(t.thread(settled.id)).toMatchObject(held);
    const root = t.backend.getSettings().worktreesDir;
    renameSync(root, `${root}.away`);
    t.advance(DAY);
    await t.backend.sweepSettled();
    expect(t.thread(settled.id)).toMatchObject(held);
    // As when it was moved to a disk that's away, with a link left in its place.
    mkdirSync(dirname(settled.worktreePath!), { recursive: true });
    symlinkSync(join(root, "elsewhere"), settled.worktreePath!, "dir");
    t.advance(DAY);
    await t.backend.sweepSettled();
    expect(t.thread(settled.id)).toMatchObject(held);
    rmSync(root, { recursive: true });
    // Deleting it by hand still works, and leaves the other thread's worktree alone.
    await t.backend.deleteThread(settled.id, true);
    expect(t.thread(settled.id)).toBeUndefined();
    renameSync(`${root}.away`, root);
    expect(existsSync(join(settled.worktreePath!, "notes.txt"))).toBe(true);
    expect(sh(active.worktreePath!, "status", "--porcelain")).toContain("A  wip.txt");
  });

  it("reads only the threads that are due, since it runs every minute", async () => {
    const t = await settlingProject();
    const local = () => t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const [open, recent, due] = [await local(), await local(), await local()];
    await waitFor(() => [open, recent, due].every((th) => t.statusOf(th.id) === "idle"), "the first turns");
    await t.backend.settleThread(due.id);
    t.advance(2 * DAY);
    await t.backend.settleThread(recent.id);
    t.advance(DAY);
    const read = vi.spyOn(t.store, "getThread");
    await t.backend.sweepSettled();
    expect(new Set(read.mock.calls.map(([id]) => id))).toEqual(new Set([due.id]));
    // With none due it reads none, and doesn't list them either.
    read.mockClear();
    const list = vi.spyOn(t.store, "listThreads");
    await t.backend.sweepSettled();
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(t.thread(due.id)).toBeUndefined();
    expect(t.thread(recent.id)).toBeDefined();
  });

  it("goes by the current delay setting, and does nothing while cleanup is off", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    await t.backend.settleThread(thread.id);
    t.advance(2 * 3_600_000);

    await t.backend.updateSettings({ cleanUpAfterHours: null });
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeDefined();

    await t.backend.updateSettings({ cleanUpAfterHours: 1 });
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("rejects a cleanup delay that isn't a positive number of hours", async () => {
    const t = await settlingProject();
    await expect(t.backend.updateSettings({ cleanUpAfterHours: 0 })).rejects.toThrow(/positive/);
    await expect(t.backend.updateSettings({ cleanUpAfterHours: "3" as unknown as number })).rejects.toThrow(/positive/);
    expect(t.backend.getSettings().cleanUpAfterHours).toBe(72);
  });

  it("keeps a settled thread whose worktree has uncommitted work, says why, and tries again an hour later", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    await t.backend.settleThread(thread.id);
    writeFileSync(join(thread.worktreePath!, "work.txt"), "unsaved\n");

    t.advance(3 * DAY);
    const before = t.thread(thread.id)!.updatedAt;
    await t.backend.sweepSettled();
    // Being kept by cleanup isn't activity.
    expect(t.thread(thread.id)!.updatedAt).toBe(before);
    expect(t.thread(thread.id)!.cleanupBlocked).toMatch(/^The worktree wasn't removed because it has uncommitted changes.*\.$/);
    expect(t.thread(thread.id)!.cleanupBlocked).not.toMatch(/thread was kept/);
    expect(existsSync(join(thread.worktreePath!, "work.txt"))).toBe(true);

    // The user commits it; the next sweeps within the hour leave it be.
    sh(thread.worktreePath!, "add", "work.txt");
    sh(thread.worktreePath!, "commit", "-qm", "Keep the work");
    t.advance(30 * 60_000);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeDefined();

    t.advance(30 * 60_000);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
    // The branch has commits of its own, so it's kept.
    expect(sh(t.repo, "branch", "--list", thread.branch!)).toContain(thread.branch!);
  });

  it("settling again clears a refused cleanup and starts the delay over", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    await t.backend.settleThread(thread.id);
    writeFileSync(join(thread.worktreePath!, "work.txt"), "unsaved\n");
    t.advance(3 * DAY);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)!.cleanupBlocked).toBeTruthy();

    t.backend.unsettleThread(thread.id);
    await t.backend.settleThread(thread.id);
    expect(t.thread(thread.id)).toMatchObject({ settledAt: t.now(), cleanupBlocked: null });
  });

  it("won't take back a thread that cleanup is deleting", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    await t.backend.settleThread(thread.id);
    t.advance(3 * DAY);
    const sweep = t.backend.sweepSettled();
    expect(() => t.backend.unsettleThread(thread.id)).toThrow(/being deleted/);
    await sweep;
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("spares a thread taken back while the sweep was deleting another", async () => {
    const t = await settlingProject();
    const a = await worktreeThread(t, "first");
    const b = await worktreeThread(t, "second");
    await t.backend.settleThread(a.id);
    await t.backend.settleThread(b.id);
    t.advance(3 * DAY);
    const sweep = t.backend.sweepSettled();
    // The sweep is deleting one of them (taking it back is refused); take back the other.
    const takenBack = [a, b].filter((x) => {
      try {
        t.backend.unsettleThread(x.id);
        return true;
      } catch {
        return false;
      }
    });
    expect(takenBack).toHaveLength(1);
    await sweep;
    expect([a, b].filter((x) => t.thread(x.id)).map((x) => x.id)).toEqual([takenBack[0].id]);
    expect(t.thread(takenBack[0].id)!.settledAt).toBeNull();
  });

  it("a delete that keeps the worktree, asked for while cleanup removes it, is refused rather than broken", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    await t.backend.settleThread(thread.id);
    t.advance(3 * DAY);
    const sweep = t.backend.sweepSettled();
    await expect(t.backend.deleteThread(thread.id, false)).rejects.toThrow(/Cleanup is removing this thread/);
    await sweep;
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("stops a sweep that's under way when cleanup is turned off", async () => {
    const t = await settlingProject();
    const a = await worktreeThread(t, "first");
    const b = await worktreeThread(t, "second");
    await t.backend.settleThread(a.id);
    await t.backend.settleThread(b.id);
    t.advance(3 * DAY);
    const sweep = t.backend.sweepSettled();
    void t.backend.updateSettings({ cleanUpAfterHours: null });
    await sweep;
    expect([a, b].filter((x) => t.thread(x.id))).toHaveLength(1);
  });

  it("leaves a thread whose worktree cleanup only partly removed for the user", async () => {
    const t = await settlingProject();
    const thread = await worktreeThread(t);
    // An ignored folder git can't delete: git forgets the worktree, then fails on the files.
    writeFileSync(join(thread.worktreePath!, ".gitignore"), "out/\n");
    sh(thread.worktreePath!, "add", ".gitignore");
    sh(thread.worktreePath!, "commit", "-qm", "Ignore out");
    const locked = join(thread.worktreePath!, "out", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "f"), "x\n");
    chmodSync(locked, 0o555);
    try {
      await t.backend.settleThread(thread.id);
      t.advance(3 * DAY);
      await t.backend.sweepSettled();
      expect(t.thread(thread.id)!.cleanupBlocked).toMatch(/^The worktree was only partly removed.*left in/);
      t.advance(2 * 3_600_000);
      await t.backend.sweepSettled();
      expect(t.thread(thread.id)).toBeDefined();
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("catches up on cleanups that came due while nimis was closed", async () => {
    const first = await settlingProject();
    const thread = await worktreeThread(first);
    await first.backend.settleThread(thread.id);
    first.backend.shutdown();

    const later = first.now() + 4 * DAY;
    // A long interval, so only the sweep at startup can delete it in time.
    const second = await makeBackend(first.dir, { backend: { sweepIntervalMs: 3_600_000, now: () => later } });
    await waitFor(() => second.thread(thread.id) === undefined, "the startup sweep", 3000);
    expect(existsSync(thread.worktreePath!)).toBe(false);
    second.backend.shutdown();
  });
});
