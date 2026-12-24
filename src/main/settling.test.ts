import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";

describe("settling", () => {
  const DAY = 86_400_000;

  /** A backend whose cleanup sweep only runs when the test calls it, on a clock the test moves. */
  async function settlingProject() {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => clock } });
    return { ...t, advance: (ms: number) => (clock += ms), now: () => clock };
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
});
