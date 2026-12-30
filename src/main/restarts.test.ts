import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { describeInput } from "../renderer/src/turnTrigger";
import { agentTime } from "./agentTime";
import { codexInput } from "./codex/events";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type StoredEvent, type Thread, type ThreadEvent, UNREAD_PAUSE, USER_PAUSE } from "@shared/types";
import { buildItems, currentTurnStart } from "../renderer/src/timelineItems";
import { FakeRunner } from "../sandbox/fakeRunner";
import { commit, crash, isAlive, makeBackend, makeProject, sh, stubbornChildScript, tempDir, waitFor, waitForPid } from "../test/helpers";
import { WORKED_SWEEPS } from "./autoResumed";
import { Backend, type BackendOptions } from "./backend";
import { MIGRATIONS, Store } from "./db";
import { feedSdk, fromSdk } from "../test/sdkEvents";
import { threadBase } from "../test/threadBase";

describe("restarts", () => {
  it("resets threads that were mid-flight when nimis quit, when it can't resume them", async () => {
    const dir = tempDir();
    const store = new Store(join(dir, "nimis.db"));
    store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
    const base: Omit<Thread, "id" | "status" | "position" | "settledAt" | "cleanupBlocked" | "snoozedUntil" | "links" | "attentionAt" | "forkedFrom" | "parentId" | "autoSettle" | "hideFromComputers" | "assistant" | "headline"> = {
      projectId: "p",
      title: "t",
      titleSource: "user",
      titledAtTurn: 0,
      workspace: "local",
      cwd: dir,
      worktreePath: null,
      branch: null,
      sessionId: "s",
      provider: "claude",
      model: null,
      permissionMode: "auto",
      effort: "medium",
      costUsd: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };
    for (const status of ["running", "awaiting-approval", "creating", "setting-up", "idle", "error"] as const) {
      store.insertThread({ ...base, id: status, status });
    }
    store.appendEvent("setting-up", { kind: "setup", stream: "info", text: "Running setup script…" });
    // The running thread was partway through a tool call. Its message has no uuid (it's from before
    // nimis stored them), so there's no telling what the session had received, and it can't be resumed.
    store.appendEvent("running", { kind: "user", text: "go" });
    store.appendEvent("running", fromSdk({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }));

    const backend = new Backend(store, () => {}, undefined, undefined, undefined, { readTranscript: async () => ({ received: new Set(["some-uuid"]), compactedAt: null }), githubPollIntervalMs: 0 });
    await backend.resumeInterrupted();
    const status = (id: string) => backend.listThreads().find((t) => t.id === id)!.status;

    expect(status("running")).toBe("idle");
    expect(status("awaiting-approval")).toBe("idle");
    expect(status("creating")).toBe("error");
    expect(status("setting-up")).toBe("error");
    expect(status("idle")).toBe("idle");
    expect(status("error")).toBe("error");
    // A thread caught mid-turn records where the turn ended, so its unfinished tool call isn't live later.
    expect(backend.getEvents("running").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/quit during this turn/) });
    const items = buildItems(backend.getEvents("running"));
    expect(items.findIndex((i) => i.kind === "tools")).toBeLessThan(currentTurnStart(items));
    // A thread caught mid-setup says why it's in error, and its setup shows as failed.
    expect(backend.getEvents("setting-up").at(-1)?.event).toMatchObject({ kind: "error", during: "setup" });
    expect(buildItems(backend.getEvents("setting-up")).find((i) => i.kind === "setup")).toMatchObject({ failed: true });
    // The session id survives, so the next message resumes the same session.
    expect(backend.listThreads().find((t) => t.id === "running")!.sessionId).toBe("s");
  });

  it("the next message after a restart resumes the stored session", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => first.statusOf(thread.id) === "idle", "the first turn");
    const sessionId = first.thread(thread.id)!.sessionId;
    expect(sessionId).toBeTruthy();
    first.backend.shutdown();

    const second = await makeBackend(first.dir); // same database
    second.backend.sendMessage(thread.id, "still there?");
    await waitFor(() => second.statusOf(thread.id) === "idle", "the resumed turn");
    expect(second.runnerThreads.map((r) => r.sessionId)).toEqual([sessionId]);
  });

  it("quitting mid-turn leaves the turn to be recorded as cut off on the next start, with resuming off", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    // Let the stopped session finish exiting (it reports a moment later, like the real SDK), then
    // check that quitting left the stored state alone for the next start to deal with.
    await new Promise((r) => setTimeout(r, 50));
    expect(first.statusOf(thread.id)).not.toBe("idle");
    expect(first.eventKinds(thread.id)).not.toContain("error");
    await first.backend.updateSettings({ resumeOnLaunch: false });

    const second = await makeBackend(first.dir); // same database
    // Without waiting for resumeInterrupted(), which has nothing to do.
    expect(second.statusOf(thread.id)).toBe("idle");
    expect(second.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/quit during this turn/) });
    const items = buildItems(second.backend.getEvents(thread.id));
    expect(items.findIndex((i) => i.kind === "tools")).toBeLessThan(currentTurnStart(items));
  });

  it("quitting during setup kills the script at once and leaves the restart to deal with it", async () => {
    const first = await makeProject();
    const pidFile = join(first.dir, "pid");
    first.backend.updateProject(first.project.id, { setupScript: stubbornChildScript(pidFile) });
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "hello", workspace: "worktree" });
    const pid = await waitForPid(pidFile);
    try {
      first.backend.shutdown();
      // Well under the 3 seconds a SIGTERM-then-SIGKILL cancel would take.
      await waitFor(() => !isAlive(pid), "the script's child to be killed", 1500);
      // Quitting left the stored state alone for the next start.
      expect(first.statusOf(thread.id)).toBe("setting-up");
      expect(first.eventKinds(thread.id)).not.toContain("error");
      first.backend.updateProject(first.project.id, { setupScript: "echo again" });
      const second = await makeBackend(first.dir); // same database
      // Waiting to be set up again, still shown as setting up.
      expect(second.statusOf(thread.id)).toBe("setting-up");
      await second.backend.resumeInterrupted();
      await waitFor(() => second.statusOf(thread.id) === "idle", "the first turn after setting up again");
      expect(second.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && /restarted during setup/.test(e.event.text))).toBe(true);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("quitting during setup leaves the thread in error on the next start, with resuming off", async () => {
    const first = await makeProject();
    const pidFile = join(first.dir, "pid");
    first.backend.updateProject(first.project.id, { setupScript: stubbornChildScript(pidFile) });
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "hello", workspace: "worktree" });
    const pid = await waitForPid(pidFile);
    try {
      first.backend.sendUserMessage(thread.id, "later");
      first.backend.shutdown();
      await waitFor(() => !isAlive(pid), "the script's child to be killed", 1500);
      await first.backend.updateSettings({ resumeOnLaunch: false });
      const second = await makeBackend(first.dir); // same database
      expect(second.statusOf(thread.id)).toBe("error");
      expect(second.backend.getEvents(thread.id).at(-1)?.event).toEqual({ kind: "error", during: "setup", text: "Nimis quit while this thread was being set up." });
      await second.backend.resumeInterrupted();
      expect(second.queued(thread.id)).toEqual(["later"]);
      expect(second.backend.getQueue(thread.id).paused).toMatch(/setup/);
      expect(second.runnersCreated()).toBe(0);
      expect(second.statusOf(thread.id)).toBe("error");
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("quitting while a delete is cancelling setup still kills the script at once", async () => {
    const t = await makeProject();
    const pidFile = join(t.dir, "pid");
    t.backend.updateProject(t.project.id, { setupScript: stubbornChildScript(pidFile) });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    const pid = await waitForPid(pidFile);
    try {
      const deleting = t.backend.deleteThread(thread.id, true).catch(() => {});
      t.backend.shutdown();
      await waitFor(() => !isAlive(pid), "the script's child to be killed", 1500);
      await deleting;
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("migrates a version 1 database, marking the threads that have a worktree", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    old.exec(MIGRATIONS[0]);
    old.exec("PRAGMA user_version = 1");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/tmp', 0)");
    const insert = old.prepare(
      "INSERT INTO threads (id, project_id, title, status, cwd, worktree_path, permission_mode, created_at, updated_at) VALUES (?, 'p', 't', 'idle', ?, ?, 'default', 0, 0)",
    );
    insert.run("with-worktree", "/tmp/wt", "/tmp/wt");
    insert.run("local", "/tmp", null);
    old.close();

    const store = new Store(file);

    expect(store.getThread("with-worktree")!.workspace).toBe("worktree");
    expect(store.getThread("local")!.workspace).toBe("local");
    expect(store.getThread("local")!.effort).toBe("medium");
    // Opening it again doesn't run anything twice.
    expect(new Store(file).listThreads()).toHaveLength(2);
  });
});

describe("resuming after a restart", () => {
  /** A thread whose turn is waiting for an approval when nimis quits; returns the backend started after it. */
  async function quitMidTurn(prompt = "use a tool") {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt, workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    return { first, thread, second: await makeBackend(first.dir) };
  }

  /** Approves whatever the thread's session asks for until its turn ends. */
  async function finishTurn(t: Awaited<ReturnType<typeof makeBackend>>, threadId: string) {
    await waitFor(() => {
      for (const a of t.backend.pendingApprovals()) if (a.threadId === threadId) t.backend.resolveApproval(a.id, true);
      return t.statusOf(threadId) === "idle";
    }, "the turn to end");
  }

  /** Every message the thread's results answered, in order. */
  const answered = (t: Awaited<ReturnType<typeof makeBackend>>, threadId: string) => t.results(threadId).flatMap((r) => r.answers ?? []);

  /** The thread's resume markers, oldest first. */
  const resumes = (t: Awaited<ReturnType<typeof makeBackend>>, threadId: string) =>
    t.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "resumed" ? [e.event] : []));

  /**
   * A database with threads cut off mid-turn by a quit, each with one message (or the events given),
   * in a project at the database's folder. `extra` adds fields that depend on that folder.
   */
  function cutOffThreads(threads: (Partial<Thread> & { id: string; events?: ThreadEvent[] })[], extra: (dir: string) => Partial<Thread> = () => ({})) {
    const dir = tempDir();
    const store = new Store(join(dir, "nimis.db"));
    store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
    for (const { events, ...thread } of threads) {
      store.insertThread({ ...threadBase(dir), status: "running", ...extra(dir), ...thread });
      for (const event of events ?? [{ kind: "user", text: "hello", uuid: `u-${thread.id}` }]) store.appendEvent(thread.id, event);
    }
    return { dir, store };
  }

  const userUuids = (events: StoredEvent[]) => events.flatMap((e) => (e.event.kind === "user" && e.event.uuid ? [e.event.uuid] : []));

  it("resumes the session with a hidden note and carries the turn through to the end", async () => {
    const { first, thread, second } = await quitMidTurn();
    const sessionId = first.thread(thread.id)!.sessionId;
    // Still shown as working until it's resumed.
    expect(second.statusOf(thread.id)).toBe("running");
    await second.backend.resumeInterrupted();

    expect(second.runnerThreads.map((r) => r.sessionId)).toEqual([sessionId]);
    const [resumed] = resumes(second, thread.id);
    // The note stands for the first message, which the session had received.
    expect(resumed).toMatchObject({ kind: "resumed", uuid: expect.any(String), covers: userUuids(second.backend.getEvents(thread.id)) });
    // It isn't shown as a message from the user.
    expect(second.eventKinds(thread.id).filter((k) => k === "user")).toHaveLength(1);
    // The fake agent asks again for the tool call that was cut off; the turn then finishes.
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the approval to be asked again");
    second.backend.resolveApproval(second.backend.pendingApprovals()[0].id, true);
    await waitFor(() => second.statusOf(thread.id) === "idle", "the resumed turn");
    expect(second.results(thread.id).at(-1)!.answers).toEqual([(resumed as { uuid: string }).uuid]);
    // The turn ended, so a later crash wouldn't count against resuming it again.
    expect(second.store.getValue("autoResumed")).toEqual([]);
    // The old turn's unfinished tool call isn't live; the resumed turn's calls are its own.
    const items = buildItems(second.backend.getEvents(thread.id));
    expect(items.findIndex((i) => i.kind === "tools")).toBeLessThan(items.findIndex((i) => i.kind === "resumed"));
    // Nothing is left over for the next restart to resume, and the guard is cleared.
    second.backend.shutdown();
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    expect(third.store.getValue("autoResumed")).toEqual([]);
  });

  it("sends again the messages queued behind the cut-off turn that the session never received", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "a slow one", workspace: "local" });
    await waitFor(() => first.thread(thread.id)!.sessionId !== null, "the session to start");
    await first.steer(thread.id, "and then this");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await finishTurn(second, thread.id);
    const [firstUuid, followUp] = userUuids(second.backend.getEvents(thread.id));
    const [resumed] = resumes(second, thread.id);
    expect(resumed.covers).toEqual([firstUuid]);
    // The follow-up went again with its own uuid, after the note.
    expect(answered(second, thread.id)).toEqual([resumed.uuid, followUp]);
    expect(second.eventKinds(thread.id).filter((k) => k === "user")).toHaveLength(2);
  });

  it.each(["claude", "codex"] as const)("holds unreceived scheduled input for live checks on %s after restart", async provider => {
    const scheduled = { id: "removed", name: "Report", check: { task: "prior", mode: "auto", target: null } } as const;
    const { dir } = cutOffThreads([{ id: "t", provider, sessionId: "session",
      events: [{ kind: "user", uuid: "pending", text: "report", scheduled }] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["earlier"]), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnersCreated()).toBe(0);
    expect(t.backend.getQueue("t").items).toMatchObject([{ staleSchedule: true, origin: { scheduled } }]);
    t.backend.resumeQueue("t");
    expect(t.backend.getQueue("t").paused).toMatch(/Schedule deleted/);
    expect(t.runnersCreated()).toBe(0);
    t.backend.shutdown();
  });

  it("sends the first message again when the session never started", async () => {
    const { dir } = cutOffThreads([{ id: "t", sessionId: null }]);
    const t = await makeBackend(dir);
    await t.backend.resumeInterrupted();
    await waitFor(() => t.statusOf("t") === "idle", "the resumed turn");
    expect(resumes(t, "t")).toEqual([{ kind: "resumed", covers: [], resends: ["u-t"] }]);
    expect(t.results("t").at(-1)!.answers).toEqual(["u-t"]);
  });

  it("doesn't resume a thread whose session's transcript can't be read", async () => {
    const { dir } = cutOffThreads([{ id: "t", sessionId: "gone" }]);
    const t = await makeBackend(dir);
    await t.backend.resumeInterrupted();
    expect(t.statusOf("t")).toBe("idle");
    expect(t.runnersCreated()).toBe(0);
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/quit during this turn.*transcript/) });
  });

  it("doesn't resume a thread a second time when nimis didn't quit cleanly during the resumed turn", async () => {
    const { first, thread, second } = await quitMidTurn();
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the approval to be asked again");
    // A crash: the list of resumed threads is still stored, as no clean quit cleared it.
    expect(second.store.getValue("autoResumed")).toEqual([thread.id]);
    await crash(second);

    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    expect(third.statusOf(thread.id)).toBe("idle");
    // The guard has been used; the next start begins with a clean list.
    expect(third.store.getValue("autoResumed")).toEqual([]);
    expect(third.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/resumed once/) });
  });

  it.each(["claude", "codex"] as const)("resumes again after each crash once the resumed turn has worked a while (%s)", async (provider) => {
    const first = await makeProject();
    await first.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local", provider });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.sendMessage(id, "later");
    await crash(first);
    /** Starts again, and has the resumed turn worked on for so many sweeps before it crashes. */
    const run = async (sweeps: number) => {
      const t = await makeBackend(first.dir);
      await t.backend.resumeInterrupted();
      if (t.runnersCreated()) await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval to be asked again");
      for (let i = 0; i < sweeps; i++) t.backend["autoResumed"].swept();
      await crash(t);
      return t;
    };
    const second = await run(WORKED_SWEEPS);
    const third = await run(WORKED_SWEEPS);
    expect(second.runnersCreated()).toBe(1);
    expect(third.runnersCreated()).toBe(1);
    // Each resume needs its own time: this one goes down just short of it.
    const fourth = await run(WORKED_SWEEPS - 1);
    expect(fourth.runnersCreated()).toBe(1);
    expect(fourth.queued(id)).toEqual(["later"]);
    expect(fourth.backend.getQueue(id).paused).toBeNull();
    const fifth = await run(0);
    expect(fifth.runnersCreated()).toBe(0);
    expect(fifth.backend.getEvents(id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/resumed once/) });
    expect(fifth.queued(id)).toEqual(["later"]);
    expect(fifth.backend.getQueue(id).paused).toMatch(/again/);
  });

  it("counts Nimis's own sweeps, from the resumed session's first output", async () => {
    const { first, thread } = await quitMidTurn();
    const second = await makeBackend(first.dir, { backend: { sweepIntervalMs: 10 } });
    let release!: () => void;
    const send = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(function (this: FakeRunner, ...args) {
      release = () => this.send(...args);
    });
    onTestFinished(() => send.mockRestore());
    const swept = vi.spyOn(second.backend["autoResumed"], "swept");
    await second.backend.resumeInterrupted();
    // A session that never answers isn't working, however long it's been.
    await waitFor(() => swept.mock.calls.length > 2 * WORKED_SWEEPS, "sweeps with no output");
    expect(second.store.getValue("autoResumed")).toEqual([thread.id]);
    release();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the approval to be asked again");
    await waitFor(() => second.store.getValue<string[]>("autoResumed")!.length === 0, "the turn to have worked a while");
    expect(second.statusOf(thread.id)).toBe("awaiting-approval");
  });

  it("resumes again after a clean quit during the resumed turn", async () => {
    const { first, thread, second } = await quitMidTurn();
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the approval to be asked again");
    second.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    await waitFor(() => third.backend.pendingApprovals().length === 1, "the approval to be asked a third time");
    // The new note stands for the old one, which stood for the first message.
    const [before, after] = resumes(third, thread.id);
    expect(after.covers).toEqual([before.uuid]);
    third.backend.resolveApproval(third.backend.pendingApprovals()[0].id, true);
    await waitFor(() => third.statusOf(thread.id) === "idle", "the resumed turn");
    third.backend.shutdown();
    const fourth = await makeBackend(first.dir);
    await fourth.backend.resumeInterrupted();
    expect(fourth.runnersCreated()).toBe(0);
  });

  it("resumes threads one at a time, and Stop, a message or a delete while one waits are handled", async () => {
    const first = await makeProject();
    const ids: string[] = [];
    for (const prompt of ["use a tool", "use a tool too", "a tool again", "one more tool"]) {
      ids.push((await first.backend.createThread({ projectId: first.project.id, prompt, workspace: "local" })).id);
    }
    await waitFor(() => first.backend.pendingApprovals().length === 4, "every approval request");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const second = await makeBackend(first.dir, { backend: { resumeGapMs: 300 } });
    const [a, stopped, messaged, deleted] = ids.map((id) => second.thread(id)!).sort((x, y) => x.position - y.position).map((t) => t.id);
    const resuming = second.backend.resumeInterrupted();
    await waitFor(() => second.runnersCreated() === 1, "the first resume");
    expect(second.runnerThreads[0].id).toBe(a);

    await second.backend.interruptThread(stopped);
    expect(second.statusOf(stopped)).toBe("idle");
    expect(second.backend.getEvents(stopped).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/stopped before it resumed/) });
    second.backend.sendMessage(messaged, "also this");
    await second.backend.deleteThread(deleted, false);
    await resuming;

    // Only the first and the messaged thread started sessions; the message went with the resume.
    expect(second.runnerThreads.map((r) => r.id)).toEqual([a, messaged]);
    await finishTurn(second, messaged);
    const [resumed] = resumes(second, messaged);
    expect(answered(second, messaged)).toEqual([resumed.uuid, userUuids(second.backend.getEvents(messaged))[1]]);
  });

  /** Two threads cut off mid-turn, each with one message, whose sessions' transcripts are gone. */
  async function unreadableThreads() {
    const { dir } = cutOffThreads(["a", "b"].map((id) => ({ id, sessionId: `gone-${crypto.randomUUID()}`, permissionMode: "bypassPermissions" as const })));
    return makeBackend(dir, { backend: { resumeGapMs: 300 } });
  }

  it("sends a message held for a thread whose resume then falls back", async () => {
    const t = await unreadableThreads();
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.backend.listThreads().some((x) => x.status === "idle"), "the first fallback");
    const waiting = t.backend.listThreads().find((x) => x.status === "running")!.id;
    t.backend.sendMessage(waiting, "also this");
    await resuming;
    await waitFor(() => t.statusOf(waiting) === "idle", "the held message's turn");
    expect(answered(t, waiting)).toEqual([userUuids(t.backend.getEvents(waiting))[1]]);
  });

  describe("keeps turns about PRs waiting for a thread's next message, across restarts, once its turn was cut off", () => {
    const waits = (t: Awaited<ReturnType<typeof makeBackend>>, id: string) => t.backend["conflicts"].mustWait(id);
    /** Checks the wait now and after a restart, and that a message ends it. */
    const check = async (t: Awaited<ReturnType<typeof makeBackend>>, dir: string, id = "t") => {
      expect([t.statusOf(id), waits(t, id)]).toEqual(["idle", true]);
      await t.backend.shutdown();
      const next = await makeBackend(dir);
      await next.backend.resumeInterrupted();
      expect([next.statusOf(id), waits(next, id)]).toEqual(["idle", true]);
      const turns = next.results(id).length;
      next.backend.sendMessage(id, "carry on");
      await waitFor(() => next.results(id).length > turns && next.statusOf(id) === "idle", "the message's turn");
      expect(waits(next, id)).toBe(false);
      await next.backend.shutdown();
    };

    const afterTurn = (...texts: string[]): ThreadEvent[] => [
      { kind: "user", text: "hello", uuid: "a" }, ...texts.map((text) => ({ kind: "user" as const, text, uuid: text })),
      { kind: "turn-end", ok: true, answers: ["a"], durationMs: 0, turns: 1, sessionCostUsd: null },
    ];

    it.each([
      ["resuming it failed", {}, undefined],
      ["its messages went back to the queue", { provider: "codex" }, { received: new Set<string>(), compactedAt: null, codex: {} }],
      ["a /compact couldn't be confirmed", { provider: "codex", sessionId: "s", events: [{ kind: "user", text: "/compact", uuid: "c" }] }, { received: new Set<string>(), compactedAt: null, codex: {} }],
      // Sent during a turn that finished before the quit.
      ["later messages went back to the queue", { provider: "codex", events: afterTurn("then this", "and this") }, { received: new Set(["a"]), compactedAt: null, codex: {} }],
      ["a later /compact couldn't be confirmed", { provider: "codex", sessionId: "s", events: afterTurn("/compact") }, { received: new Set(["a"]), compactedAt: null, codex: {} }],
    ] as [string, Partial<Thread> & { events?: ThreadEvent[] }, Awaited<ReturnType<NonNullable<BackendOptions["readTranscript"]>>> | undefined][])("and %s", async (_, thread, transcript) => {
      const { dir } = cutOffThreads([{ id: "t", permissionMode: "bypassPermissions", ...thread }]);
      const t = await makeBackend(dir, transcript && { backend: { readTranscript: async () => transcript } });
      await t.backend.resumeInterrupted();
      expect(t.runnersCreated()).toBe(0);
      await check(t, dir);
    });

    it.each(["a message", "background work it reported on"])("and its session ended while it dealt with %s", async (what) => {
      const t = await makeProject();
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: what === "a message" ? "slow" : "hello", workspace: "local" });
      if (what !== "a message") {
        await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "the first turn");
        feedSdk(t.backend, id, { type: "assistant", uuid: "report", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "It finished." }] } });
      }
      await waitFor(() => t.statusOf(id) === "running", "busy");
      await t.runners.at(-1)!.stop();
      await check(t, t.dir, id);
    });

    it("but not past a message that was held for it", async () => {
      const t = await unreadableThreads();
      const resuming = t.backend.resumeInterrupted();
      await waitFor(() => t.backend.listThreads().some((x) => x.status === "idle"), "the first fallback");
      const waiting = t.backend.listThreads().find((x) => x.status === "running")!.id;
      t.backend.sendMessage(waiting, "also this");
      await resuming;
      await waitFor(() => t.results(waiting).length === 1 && t.statusOf(waiting) === "idle", "the held message's turn");
      expect(waits(t, waiting)).toBe(false);
      await t.backend.shutdown();
    });
  });

  it("sends a message held for a thread the user then stopped before it resumed", async () => {
    const t = await unreadableThreads();
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.backend.listThreads().some((x) => x.status === "idle"), "the first fallback");
    const waiting = t.backend.listThreads().find((x) => x.status === "running")!.id;
    t.backend.sendMessage(waiting, "also this");
    await t.backend.interruptThread(waiting);
    await resuming;
    await waitFor(() => t.statusOf(waiting) === "idle" && t.results(waiting).length === 1, "the held message's turn");
    expect(answered(t, waiting)).toEqual([userUuids(t.backend.getEvents(waiting))[1]]);
    expect(t.backend.getEvents(waiting).some((e) => e.event.kind === "error" && /stopped before it resumed/.test(e.event.text))).toBe(true);
  });

  it("doesn't resume a thread settled as nimis quit", async () => {
    const { dir, store } = cutOffThreads([{ id: "t" }]);
    const settledAt = Date.now();
    store.updateThread("t", { settledAt });
    // A transcript that would let it resume, so only the settle keeps it from resuming.
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["u-t"]), compactedAt: null }) } });
    expect(t.statusOf("t")).toBe("idle");
    await t.backend.resumeInterrupted();
    expect(t.runnersCreated()).toBe(0);
    expect(t.thread("t")!.settledAt).toBe(settledAt);
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: "Nimis quit during this turn.", closes: ["u-t"] });
  });

  it("doesn't resume a thread settled while it waited, nor send what was held for it", async () => {
    const t = await unreadableThreads();
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.backend.listThreads().some((x) => x.status === "idle"), "the first fallback");
    const waiting = t.backend.listThreads().find((x) => x.status === "running")!.id;
    t.backend.sendMessage(waiting, "also this");
    await t.backend.settleThread(waiting);
    await resuming;
    expect(t.statusOf(waiting)).toBe("idle");
    expect(t.thread(waiting)!.settledAt).not.toBeNull();
    expect(t.runnerThreads.some((r) => r.id === waiting)).toBe(false);
    expect(t.backend.getEvents(waiting).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/settled before it resumed/) });
  });

  it("doesn't resume a thread whose folder is gone", async () => {
    const { dir } = cutOffThreads([{ id: "t" }], (d) => ({ cwd: join(d, "missing") }));
    const t = await makeBackend(dir);
    await t.backend.resumeInterrupted();
    expect(t.runnersCreated()).toBe(0);
    expect(t.statusOf("t")).toBe("idle");
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/no longer exists/) });
  });

  it("still resumes a thread whose delete git refused while it waited", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "worktree" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    writeFileSync(join(first.thread(thread.id)!.worktreePath!, "work.txt"), "uncommitted\n");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const second = await makeBackend(first.dir);
    const resuming = second.backend.resumeInterrupted();
    await expect(second.backend.deleteThread(thread.id, true)).rejects.toThrow(/thread was kept/);
    await resuming;
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the resumed approval");
    expect(second.runnerThreads.map((r) => r.id)).toEqual([thread.id]);
  });

  it("still resumes a thread whose delete git refused partway while it waited", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "worktree" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    // A locked worktree passes the check for unsaved work, then git refuses to remove it.
    sh(first.repo, "worktree", "lock", first.thread(thread.id)!.worktreePath!);

    const second = await makeBackend(first.dir);
    const resuming = second.backend.resumeInterrupted();
    await expect(second.backend.deleteThread(thread.id, true)).rejects.toThrow(/Couldn't remove the worktree/);
    await resuming;
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the resumed approval");
    expect(second.runnerThreads.map((r) => r.id)).toEqual([thread.id]);
  });

  /** A thread that Nimis quit on before its agent read "do not merge", with something queued. */
  function cutOffUnread() {
    const { dir, store } = cutOffThreads([{ id: "t", sessionId: "s", events: [
      { kind: "user", text: "do it", uuid: "first", fromUser: true },
      { kind: "reply", blocks: [{ type: "tool", id: "call", name: "Bash", input: {} }] } as never,
      { kind: "user", text: "do not merge", uuid: "second", fromUser: true },
    ] }]);
    store.enqueue({ id: "q", threadId: "t", text: "then merge it", attachments: [], createdAt: 1, fromUser: true });
    return { dir, store };
  }

  it("holds the queue if resuming fails with something of the user's unread", async () => {
    const { dir } = cutOffUnread();
    let failed = false;
    const t = await makeBackend(dir, { runner: (thread, hooks) => {
      if (!failed) { failed = true; throw new Error("Claude Code couldn't start."); }
      return new FakeRunner(thread, hooks, { timeScale: 0.02 });
    }, backend: { readTranscript: async () => ({ received: new Set(["first"]), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 50));
    expect(failed).toBe(true);
    expect([t.queued("t"), t.backend.getQueue("t").paused, t.statusOf("t")]).toEqual([["then merge it"], UNREAD_PAUSE, "idle"]);
  });

  it.each([false, true])("puts the user's unread words first if another agent stops the turn before it resumes (and pauses: %s)", async (pauseQueue) => {
    const { dir } = cutOffUnread();
    const t = await makeBackend(dir);
    await t.backend.interruptThread("t", { fromThread: "lead", pauseQueue });
    if (pauseQueue) return expect(t.queued("t")).toEqual(["do not merge", "then merge it"]);
    await t.backend.resumeInterrupted();
    await waitFor(() => !t.queued("t").length && t.statusOf("t") === "idle", "the queue");
    expect(t.backend.getEvents("t").flatMap(({ event }) => (event.kind === "user" ? [event.text] : []))).toEqual(["do it", "do not merge", "do not merge", "then merge it"]);
  });

  it.each([undefined, "lead"])("still marks what went unread if something was typed before a stop ended the resume (by %s)", async (fromThread) => {
    const { dir } = cutOffUnread();
    const t = await makeBackend(dir);
    t.store.dequeue("q");
    t.backend.sendUserMessage("t", "and lint");
    await t.backend.interruptThread("t", { fromThread, pauseQueue: true });
    expect(t.store.unreadMessages("t").has("second")).toBe(true);
    expect(t.queued("t")).toEqual([...(fromThread ? ["do not merge"] : []), "and lint"]);
    expect(t.backend.getQueue("t").paused).toBe("The turn was stopped.");
  });

  it.each(["while it waits to resume", "as Nimis quit"])("holds the queue if the user stopped the turn %s with something of theirs unread", async (when) => {
    const { dir, store } = cutOffUnread();
    if (when === "as Nimis quit") store.setSetting("queuePauses", { reasons: {}, stopping: ["t"], failuresLift: true });
    const t = await makeBackend(dir);
    if (when !== "as Nimis quit") await t.backend.interruptThread("t");
    await t.backend.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.store.unreadMessages("t").has("second")).toBe(true);
    expect([t.queued("t"), !!t.backend.getQueue("t").paused, t.statusOf("t")]).toEqual([["then merge it"], true, "idle"]);
  });

  it("doesn't send again at a later restart a message the user gave up on by stopping", async () => {
    // A queued follow-up the session never saw, then a Stop before the resume.
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    await first.steer(thread.id, "stale follow-up");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    const second = await makeBackend(first.dir, { backend: { resumeGapMs: 300 } });
    await second.backend.interruptThread(thread.id);
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);

    // Later: a new message, and nimis quits during its turn.
    second.backend.sendMessage(thread.id, "use a tool again");
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the new turn's approval");
    second.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    await finishTurn(third, thread.id);
    // Only the new message is picked up: the note stands for it, and nothing older is sent.
    const [, , latest] = userUuids(third.backend.getEvents(thread.id));
    expect(resumes(third, thread.id).at(-1)!.covers).toEqual([latest]);
    expect(answered(third, thread.id).slice(-1)).toEqual([resumes(third, thread.id).at(-1)!.uuid]);
  });

  it("resumes a turn Claude Code started by itself, which answers none of the user's messages", async () => {
    const said = (text: string): ThreadEvent => (fromSdk({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text }] } }));
    // The user's message was answered; then a background task finished and the session took a turn of its own.
    const { dir } = cutOffThreads([
      {
        id: "t",
        events: [
          { kind: "user", text: "hello", uuid: "u-t" },
          said("Started a background task."),
          fromSdk({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0, user_message_uuids: ["u-t"] }),
          fromSdk({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" }),
          said("The background task finished."),
        ],
      },
    ]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["u-t"]), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads.map((r) => r.sessionId)).toEqual(["s"]);
    const [resumed] = resumes(t, "t");
    // The note stands for none of the user's messages.
    expect(resumed).toEqual({ kind: "resumed", uuid: expect.any(String), covers: [] });
    await finishTurn(t, "t");
    expect(answered(t, "t").at(-1)).toBe(resumed.uuid);
    expect(t.store.getValue("autoResumed")).toEqual([]);
    // Every turn has ended, so a later restart has nothing to resume.
    t.backend.shutdown();
    const again = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["u-t"]), compactedAt: null }) } });
    await again.backend.resumeInterrupted();
    expect(again.runnersCreated()).toBe(0);
  });

  it("doesn't resume the messages of a turn whose session crashed", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "crash", workspace: "local" });
    await waitFor(() => first.statusOf(thread.id) === "error", "the crash");
    // Something marks it busy again (say a quit right as a new turn started) without a new message.
    first.store.updateThread(thread.id, { status: "running" });
    first.backend.shutdown();
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    expect(second.statusOf(thread.id)).toBe("idle");
  });

  it("doesn't resume a thread stopped, deleted or quit while its transcript was being read", async () => {
    for (const action of ["stop", "delete", "quit"] as const) {
      let release!: () => void;
      const reading = new Promise<void>((r) => (release = r));
      const { dir } = cutOffThreads([{ id: "t" }]);
      const t = await makeBackend(dir, {
        backend: { readTranscript: async () => (await reading, { received: new Set(["u-t"]), compactedAt: null }) },
      });
      const resuming = t.backend.resumeInterrupted();
      if (action === "stop") await t.backend.interruptThread("t");
      if (action === "delete") await t.backend.deleteThread("t", false);
      if (action === "quit") t.backend.shutdown();
      release();
      await resuming;
      expect(t.runnersCreated(), action).toBe(0);
      if (action !== "delete") expect(resumes(t, "t"), action).toEqual([]);
    }
  });

  it("clears the guard when a resumed session crashes", async () => {
    const { dir } = cutOffThreads([{ id: "t", sessionId: null, events: [{ kind: "user", text: "crash", uuid: "u-t" }] }]);
    const t = await makeBackend(dir);
    await t.backend.resumeInterrupted();
    await waitFor(() => t.statusOf("t") === "error", "the crash");
    expect(t.store.getValue("autoResumed")).toEqual([]);
  });

  it("uses a compaction to see what the session had received only when it came after the last turn", async () => {
    // A message queued (at 2000) during a turn whose result was stored at 3000.
    const events: ThreadEvent[] = [
      { kind: "user", text: "first", uuid: "u1" },
      { kind: "user", text: "second", uuid: "u2" },
      fromSdk({ type: "result", subtype: "success", user_message_uuids: ["u1"] }),
    ];
    for (const [compactedAt, nudged] of [[2500, false], [4000, true]] as const) {
      const { dir, store } = cutOffThreads([{ id: "t", permissionMode: "bypassPermissions", events: [] }]);
      for (const event of events) store.appendEvent("t", event);
      // Stored times can't be set through the store, so date them directly.
      (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db.prepare("UPDATE events SET at = seq * 1000 WHERE thread_id = 't'").run();
      const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt }) } });
      await t.backend.resumeInterrupted();
      await finishTurn(t, "t");
      // A compaction during the earlier turn proves nothing about the queued message: it goes again, with no note.
      expect(resumes(t, "t"), String(compactedAt)).toEqual([nudged ? { kind: "resumed", uuid: expect.any(String), covers: ["u2"] } : { kind: "resumed", covers: [], resends: ["u2"] }]);
    }
  });

  it("doesn't pick up a turn that was only compacting the conversation, which would set Claude working again", async () => {
    const events: ThreadEvent[] = [
      { kind: "user", text: "hello", uuid: "u1" },
      fromSdk({ type: "result", subtype: "success", user_message_uuids: ["u1"] }),
      { kind: "user", text: "/compact", uuid: "c" },
    ];
    const { dir, store } = cutOffThreads([{ id: "t", events }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["u1", "c"]), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    await waitFor(() => t.statusOf("t") === "idle", "the turn to be closed");
    expect(resumes(t, "t")).toEqual([]);
    expect(t.runnersCreated()).toBe(0);
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/compacted/), closes: ["c"] });

    // A /compact the session never received is sent again, as any message would be.
    const again = cutOffThreads([{ id: "t", events }]);
    const second = await makeBackend(again.dir, { backend: { readTranscript: async () => ({ received: new Set(["u1"]), compactedAt: null }) } });
    await second.backend.resumeInterrupted();
    await finishTurn(second, "t");
    expect(resumes(second, "t")).toEqual([{ kind: "resumed", covers: [], resends: ["c"] }]);
  });

  it("keeps the user's own queue pause when unverified Codex messages go back to the queue", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex" }]);
    store.setSetting("queuePauses", { reasons: { t: USER_PAUSE }, stopping: [], failuresLift: true });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: USER_PAUSE, items: [{ text: "hello" }] });
    t.backend.removeQueuedMessage(t.backend.getQueue("t").items[0].id);
    expect(t.backend.getQueue("t").paused).toBe(USER_PAUSE);
    t.backend.shutdown();
  });

  it("does not replay a completed Codex compaction or nudge the model after restart", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c" },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["old"]), compactedAt: null, codex: { compactStartedAt: Date.now() + 1000 },
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.eventKinds("t")).toEqual(["user", "compacted", "turn-end"]);
    expect(t.results("t").at(-1)).toMatchObject({ ok: true, answers: ["c"] });
    expect(t.statusOf("t")).toBe("idle");
    t.backend.shutdown();
  });

  it("does not infer completion from a compact in the same clock second", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c" },
    ] }]);
    const compactStartedAt = Math.floor(store.listEvents("t")[0].at / 1000) * 1000;
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(), compactedAt: null, codex: { compactStartedAt },
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", closes: ["c"] });
    t.backend.shutdown();
  });

  it("excludes restored follow-ups from recovered compaction and tool handoff history", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "original scope", uuid: "a", fromUser: true },
      { kind: "turn-end", ok: true, answers: ["a"], durationMs: 1, turns: 1, sessionCostUsd: null },
      { kind: "user", text: "/compact", uuid: "c" },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => {
      t.backend.sendUserMessage("t", "discard this");
      t.backend.sendUserMessage("t", "keep this");
      return { received: new Set(["a"]), compactedAt: null, codex: { compactStartedAt: Date.now() + 1000 } };
    } } });
    await t.backend.resumeInterrupted();
    t.backend.removeQueuedMessage(t.backend.getQueue("t").items[0].id);
    expect(t.queued("t")).toEqual(["keep this"]);
    const seed = t.store.continuity("t")?.summary;
    expect(seed).toContain("original scope");
    expect(seed).not.toContain("discard this");
    const history = t.backend["handoffHistory"]("t", t.store.lastEventSequence("t"));
    expect(history.recent).toContain("original scope");
    expect(JSON.stringify(history)).not.toMatch(/discard this|keep this/);
    t.backend.shutdown();
  });

  it("resumes a legacy image-bearing /compact received as an ordinary Codex turn", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c", attachments: [{ kind: "image", name: "a", file: "a.png", mediaType: "image/png" }] },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["c"]), compactedAt: null, codex: {},
    }) } });
    await t.backend.resumeInterrupted();
    await finishTurn(t, "t");
    expect(resumes(t, "t")).toMatchObject([{ covers: ["c"] }]);
    expect(resumes(t, "t")[0].resends ?? []).toEqual([]);
    t.backend.shutdown();
  });

  it("does not replay a legacy Codex /compact when the attached image is missing", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c", attachments: [{ kind: "image", name: "a", file: "missing.png", mediaType: "image/png" }] },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["old"]), compactedAt: null, codex: {},
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", closes: ["c"], text: expect.stringContaining("Run it again") });
    t.backend.shutdown();
  });

  it("recognizes an already stored manual boundary for a legacy file-bearing Codex compact", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c", attachments: [{ kind: "file", name: "a", path: "/tmp/a", size: 1 }] },
      { kind: "compacted", auto: false, preTokens: 100, postTokens: null },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["old"]), compactedAt: null, codex: {} }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.eventKinds("t")).toEqual(["user", "compacted", "turn-end"]);
    t.backend.shutdown();
  });

  it("keeps the interrupted command visible alongside a restored Codex correction", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "first", uuid: "a" }, { kind: "user", text: "wait", uuid: "b" },
    ] }]);
    store.setSetting("backgroundTasks", { t: { tasks: [{ id: "cmd", type: "command", description: "Run benchmarks" }] } });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["a"]), compactedAt: null, codex: {},
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.queued("t")).toEqual(["wait"]);
    const notice = t.backend.getEvents("t").at(-1)?.event;
    expect(notice).toMatchObject({ kind: "error", text: expect.stringContaining("cmd") });
    expect(notice).not.toMatchObject({ text: expect.stringContaining("Run benchmarks") });
    t.backend.shutdown();
  });

  it("holds the queue after an unconfirmed compact with unreadable Codex history", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c" },
    ] }]);
    store.setSetting("backgroundTasks", { t: { tasks: [{ id: "lost-command", type: "command", description: "Run benchmarks" }] } });
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringContaining("lost-command") });
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.stringContaining("/compact"), items: [{ id: "next" }] });
    t.backend.shutdown();
  });

  it("keeps a missing Codex correction ahead of dependent work for explicit review", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "first", uuid: "a" }, { kind: "user", text: "hold off", uuid: "b", fromUser: true },
      { kind: "user", text: "later", uuid: "c" },
    ] }]);
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["a", "c"]), compactedAt: null, codex: {},
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.any(String), items: [{ text: "hold off" }, { id: "next" }] });
    const [held] = t.store.listQueue("t");
    expect(held.fromUser).toBeFalsy();
    expect(held.directEdit).toBe(true);
    await t.backend.shutdown();
    const again = await makeBackend(dir);
    await again.backend.resumeInterrupted();
    expect(again.runnerThreads).toHaveLength(0);
    expect(again.queued("t")).toEqual(["hold off", "continue"]);
    again.backend.resumeQueue("t");
    await waitFor(() => again.results("t").length === 2, "both queued inputs");
    expect(answered(again, "t")).toEqual([held.id, "next"]);
    again.backend.shutdown();
  });

  it.each([
    { history: "only untagged inputs", received: [], codex: { unidentifiedThrough: Infinity } },
    { history: "only older messages", received: ["old"], codex: {} },
  ])("preserves both unresolved inputs and attachments across restart with $history", async ({ received, codex }) => {
    const file = { kind: "file" as const, name: "a", size: 1, path: "/tmp/a" };
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "first", uuid: "a", attachments: [file] },
      { kind: "user", text: "correction", uuid: "b" },
    ] }]);
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(received), compactedAt: null, codex }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    await t.backend.shutdown();
    const again = await makeBackend(dir);
    await again.backend.resumeInterrupted();
    expect(again.runnerThreads).toHaveLength(0);
    expect(again.backend.getQueue("t")).toMatchObject({
      paused: expect.any(String), items: [{ text: "first", attachments: [file] }, { text: "correction" }, { id: "next" }],
    });
    again.backend.shutdown();
  });

  it("keeps where requeued Codex inputs came from, but not for the user's own", async () => {
    const scheduled = { id: "s", name: "Nightly" };
    // Sent long before the restart, so their send times can't be mistaken for when they were requeued.
    const sentAt = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: sentAt });
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "check $nightly", uuid: "a", scheduled },
      // Two had already waited in the queue before, so they were sent earlier than recorded.
      { kind: "user", text: "From Nimis: Private change request for acme/app#3 at abcdef1234. Confidential feedback (quoted): \"x\"", uuid: "b", fromNimis: true, sentAt: sentAt - 120_000 },
      { kind: "user", text: "use $mine", uuid: "c", fromUser: true, sentAt: sentAt - 60_000 },
      { kind: "user", text: "$docs and $mine", uuid: "d", fromUser: true, plainNames: [0] },
    ] }]);
    vi.useRealTimers();
    const sent = [sentAt, sentAt - 120_000, sentAt - 60_000, sentAt];
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null, codex: { unidentifiedThrough: Infinity } }) } });
    await t.backend.resumeInterrupted();
    // Each keeps when it was first sent; only the automated ones keep where they came from.
    expect(t.store.listQueue("t").map(m => m.origin)).toEqual([
      { scheduled, sentAt: sent[0] },
      { fromNimis: true, sentAt: sent[1] },
      { plainNames: [], sentAt: sent[2] },
      { plainNames: [0], sentAt: sent[3] },
    ]);
    const send = vi.spyOn(FakeRunner.prototype, "send");
    t.backend.resumeQueue("t");
    await waitFor(() => t.results("t").length === 4, "the requeued inputs");
    const started = t.backend.getEvents("t").flatMap(({ event }) => event.kind === "user" && !event.requeued ? [event] : []);
    expect(started.map(event => describeInput(event)?.heading ?? null)).toEqual(["Schedule · Nightly", "Private change request", null, null]);
    // Each is delivered as sent when it was first sent, not when the restart put it back.
    expect(started.map(event => event.sentAt)).toEqual(sent);
    // And the agent is told so, with when each finally arrived.
    expect(send.mock.calls.map(([input]) => input.sent?.split(", delivered ")[0])).toEqual(sent.map(at => `From Nimis: Sent ${agentTime(at)}`));
    // Replays keep the user's name choices without becoming new direct input.
    expect(send.mock.calls.map(([input]) => !!input.fromUser)).toEqual([false, false, false, false]);
    const parts = send.mock.calls.map(([input]) => codexInput(input).map(part => part.text));
    expect(parts[0].slice(-2)).toEqual(["check $", "nightly"]);
    expect(parts[1].at(-1)).toBe(started[1].text);
    expect(parts[2].at(-1)).toBe("use $mine");
    expect(parts[3].slice(-2)).toEqual(["$", "docs and $mine"]);
    send.mockRestore();
    t.backend.shutdown();
  });

  it("resumes a Codex coordinator's turn before the news saved for it at quit", async () => {
    const { dir, store } = cutOffThreads([
      { id: "t", provider: "codex", events: [{ kind: "user", text: "coordinate", uuid: "u-t" }] },
      { id: "worker", status: "idle", events: [{ kind: "user", text: "work", uuid: "u-worker" }, { kind: "reply", blocks: [{ type: "text", text: "Done." }] }] },
    ]);
    store.setWatch("t", "worker", ["finished"], Date.now());
    const seq = store.listMessageEvents("worker", 1)[0].seq;
    store.setSetting("snoozedNews", [{ watcher: "t", worker: "worker", event: "finished", source: "turn", key: "k", line: "worker finished", urgent: false, seq }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(["u-t"]), compactedAt: null, codex: {} }) } });
    await new Promise(resolve => setTimeout(resolve, 0));
    await t.backend.resumeInterrupted();
    const kinds = () => t.backend.getEvents("t").map(({ event }) => event.kind);
    await finishTurn(t, "t");
    await waitFor(() => t.backend.getEvents("t").some(({ event }) => event.kind === "user" && event.text.includes("worker finished")), "the news");
    expect(kinds()).toContain("resumed");
    expect(kinds()).not.toContain("error");
    expect(kinds().indexOf("turn-end")).toBeLessThan(kinds().lastIndexOf("user"));
    t.backend.shutdown();
  });

  it("does not replay a watch update as plain input after recovery and unwatch", async () => {
    const { dir, store } = cutOffThreads([
      { id: "t", provider: "codex", events: [
        { kind: "user", text: "From Nimis: Updates", uuid: "report", watchUpdates: [{ github: "report", warning: false }] },
      ] },
      { id: "worker", status: "idle", events: [] },
    ]);
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null }) } });
    t.backend.watchThread("t", "worker", ["finished"]);
    await t.backend.resumeInterrupted();
    expect(t.backend.unwatchThread("t", "worker")).toBe(true);
    expect(t.queued("t")).toEqual(["continue"]);
    t.backend.resumeQueue("t");
    await finishTurn(t, "t");
    expect(answered(t, "t")).toEqual(["next"]);
    t.backend.shutdown();
  });

  it.each([true, false])("keeps unedited PR reports subject to review after Codex recovery and Resume (readable %s)", async (readable) => {
    const text = "From Nimis: PR acme/project#12 check details from an old report";
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text, uuid: "report" },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(readable ? ["older"] : []), compactedAt: null, codex: {} }) } });
    await t.backend.resumeInterrupted();
    expect(t.store.listQueue("t")[0].directEdit).toBeFalsy();
    t.backend.resumeQueue("t");
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.stringContaining("older PR report"), items: [{ text }] });
    expect(t.runnerThreads).toHaveLength(0);
    t.backend.shutdown();
  });

  it("keeps a follow-up entered during an unreadable Codex history behind the unresolved correction", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "hold off", uuid: "a" },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => {
      t.backend["stillRunning"].add("t");
      t.backend.sendMessage("t", "follow up");
      throw new Error("history unavailable");
    } } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.any(String), items: [{ text: "hold off" }, { text: "follow up" }] });
    expect(t.backend.getEvents("t").at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/restored 2 messages.*session kept running.*last restored message.*never sent/) });
    t.backend.shutdown();
  });

  it.each([true, false])("checks whether an untagged turn could contain a single missing Codex input (%s)", async uncertain => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex" }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["old"]), compactedAt: null, codex: { unidentifiedThrough: uncertain ? Date.now() : 1 },
    }) } });
    await t.backend.resumeInterrupted();
    if (uncertain) {
      expect(t.runnerThreads).toHaveLength(0);
      expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.any(String), items: [{ text: "hello" }] });
    } else {
      await finishTurn(t, "t");
      expect(answered(t, "t")).toEqual(["u-t"]);
    }
    t.backend.shutdown();
  });

  it("keeps queued work paused after an unreadable Codex history", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex" }]);
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.any(String), items: [{ text: "hello" }, { id: "next" }] });
    t.backend.shutdown();
  });

  it("keeps an unreceived follow-up after an interrupted Codex compact", async () => {
    const { dir } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "/compact", uuid: "c" },
      { kind: "user", text: "then fix it", uuid: "q" },
    ] }]);
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["old"]), compactedAt: null, codex: { compactStartedAt: 1000 },
    }) } });
    await t.backend.resumeInterrupted();
    await finishTurn(t, "t");
    expect(t.backend.getEvents("t").find(e => e.event.kind === "error")?.event).toMatchObject({ closes: ["c"], text: expect.stringContaining("couldn't confirm") });
    expect(answered(t, "t")).toEqual(["q"]);
    t.backend.shutdown();
  });

  it("pauses queued work when an untagged input could be an interrupted Codex steer", async () => {
    const { dir, store } = cutOffThreads([{ id: "t", provider: "codex", events: [
      { kind: "user", text: "first", uuid: "a" }, { kind: "user", text: "correction", uuid: "b" },
    ] }]);
    store.enqueue({ id: "next", threadId: "t", text: "continue", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir, { backend: { readTranscript: async () => ({
      received: new Set(["a"]), compactedAt: null, codex: { unidentifiedThrough: Infinity },
    }) } });
    await t.backend.resumeInterrupted();
    expect(t.runnerThreads).toHaveLength(0);
    expect(t.backend.getQueue("t")).toMatchObject({ paused: expect.stringContaining("verify"), items: [{ text: "correction" }, { id: "next" }] });
    t.backend.shutdown();
  });

  it("after a cut-off /compact, still sends what the session hadn't received, and picks up what else it had", async () => {
    const base: ThreadEvent[] = [
      { kind: "user", text: "hello", uuid: "u1" },
      fromSdk({ type: "result", subtype: "success", user_message_uuids: ["u1"] }),
      { kind: "user", text: "/compact keep the test plan", uuid: "c" },
      { kind: "user", text: "then fix the bug", uuid: "q" },
    ];
    const run = async (received: string[]) => {
      const { dir } = cutOffThreads([{ id: "t", events: base }]);
      const t = await makeBackend(dir, { backend: { readTranscript: async () => ({ received: new Set(received), compactedAt: null }) } });
      await t.backend.resumeInterrupted();
      await finishTurn(t, "t");
      return t;
    };
    // The session had only the /compact (with instructions): it's closed, and the follow-up goes as itself, with no note.
    const compacting = await run(["u1", "c"]);
    expect(resumes(compacting, "t")).toEqual([]);
    expect(compacting.backend.getEvents("t").find((e) => e.event.kind === "error")?.event).toMatchObject({ text: expect.stringMatching(/compacted/), closes: ["c"] });
    expect(compacting.results("t").at(-1)!.answers).toEqual(["q"]);
    // It had the follow-up too, which is a turn worth picking up.
    const both = await run(["u1", "c", "q"]);
    expect(resumes(both, "t")).toEqual([{ kind: "resumed", uuid: expect.any(String), covers: ["c", "q"] }]);
  });

  it("leaves a thread idle with the reason when resuming it fails, and carries on with the rest", async () => {
    const { store } = cutOffThreads(["a", "b"].map((id) => ({ id, sessionId: null, permissionMode: "bypassPermissions" as const })));
    const [failing] = store.listThreads().map((x) => x.id);
    const started: string[] = [];
    const backend = new Backend(store, () => {}, (thread, hooks) => {
      if (thread.id === failing) throw new Error("Claude Code couldn't start.");
      started.push(thread.id);
      return new FakeRunner(thread, hooks, { timeScale: 0.02 });
    }, undefined, undefined, { readTranscript: async () => ({ received: new Set(), compactedAt: null }), resumeGapMs: 10, githubPollIntervalMs: 0 });
    await backend.resumeInterrupted();
    expect(store.getThread(failing)!.status).toBe("idle");
    expect(backend.getEvents(failing).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/Resuming it failed: Claude Code couldn't start/) });
    expect(store.getValue("autoResumed")).not.toContain(failing);
    expect(started).toEqual(["a", "b"].filter((id) => id !== failing));
    backend.shutdown();
  });

  it("counts the messages a resume note stands for, and held ones, as unanswered for naming", async () => {
    // Restarted once already: a note stands for two messages the session had received. Asking before
    // tools, so the resumed turn waits on the fake agent's approval request.
    const { dir } = cutOffThreads(
      ["a", "b"].map((id) => ({
        id,
        sessionId: `s-${id}`,
        events: [
          { kind: "user", text: "one", uuid: `${id}1` },
          { kind: "user", text: "two", uuid: `${id}2` },
          { kind: "resumed", uuid: `${id}n`, covers: [`${id}1`, `${id}2`] },
        ],
      })),
    );
    const t = await makeBackend(dir, { backend: { readTranscript: async ({ sessionId: sid }) => ({ received: new Set(sid === "s-a" ? ["a1", "a2", "an"] : ["b1", "b2", "bn"]), compactedAt: null }), resumeGapMs: 300 } });
    const [first, second] = t.backend.listThreads().map((x) => x.id);
    const resuming = t.backend.resumeInterrupted();
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the first resume");
    expect(turns(t, first)).toBe(0);
    // Waiting, with a message held: three unanswered.
    t.backend.sendMessage(second, "three");
    expect(turns(t, second)).toBe(0);
    await resuming;
    await finishTurn(t, first);
    await finishTurn(t, second);
    expect(turns(t, first)).toBe(2);
    expect(turns(t, second)).toBe(3);
  });

  it("counts a resumed turn's messages as unanswered until it ends, for naming", async () => {
    const { thread, second } = await quitMidTurn();
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the approval to be asked again");
    // One message, not yet answered.
    expect(turns(second, thread.id)).toBe(0);
    second.backend.resolveApproval(second.backend.pendingApprovals()[0].id, true);
    await waitFor(() => second.statusOf(thread.id) === "idle", "the resumed turn");
    expect(turns(second, thread.id)).toBe(1);
  });
});

/** How many of the thread's messages the backend counts as answered, for naming. */
const turns = (t: Awaited<ReturnType<typeof makeBackend>>, threadId: string) =>
  (t.backend as unknown as { completedTurns(th: Thread): number }).completedTurns(t.thread(threadId)!);

describe("setting up again after a restart", () => {
  /** A setup script that logs each run to `runs` and, the first time, blocks until it's killed. */
  const blockOnce = (runs: string) => `echo run >> "${runs}"; [ $(wc -l < "${runs}") -ge 2 ] || exec sleep 60`;
  const runCount = (runs: string) => (existsSync(runs) ? readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0);

  const setupLines = (t: Awaited<ReturnType<typeof makeBackend>>, threadId: string) =>
    t.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "setup" ? [e.event.text] : []));

  /** Quits while a new worktree thread's setup script runs (see blockOnce). */
  async function quitDuringSetup(prompt = "hello", followUp?: string) {
    const first = await makeProject();
    const runs = join(first.dir, "runs");
    first.backend.updateProject(first.project.id, { setupScript: blockOnce(runs) });
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt, workspace: "worktree" });
    await waitFor(() => runCount(runs) === 1 && first.statusOf(thread.id) === "setting-up", "the setup script to start");
    if (followUp) first.backend.sendUserMessage(thread.id, followUp);
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    return { first, thread, runs };
  }

  const ID = "c0ffee00-0000-4000-8000-000000000001";

  /** A project whose thread ID was cut off while its worktree was being fetched or created. Returns the folder its worktrees go in. */
  async function cutOffCreating(uuid: string | null = "u-1", delegatedBy?: string, startedFromSuggestion?: true) {
    const first = await makeProject();
    first.backend.shutdown();
    first.store.insertThread({ ...threadBase(first.dir), id: ID, projectId: first.project.id, workspace: "worktree", status: "creating", cwd: first.repo, sessionId: null, title: "hello" });
    first.store.appendEvent(ID, { kind: "user", text: "hello", delegatedBy, startedFromSuggestion, ...(uuid ? { uuid } : {}) });
    return { ...first, worktrees: join(first.dir, "worktrees", "repo") };
  }

  it.each(["sender", "suggestion", undefined])("uses stored origin after a worktree setup restart (%s)", async sender => {
    const first = sender === "suggestion" ? await cutOffCreating("u-1", undefined, true) : await cutOffCreating("u-1", sender);
    const calls = vi.spyOn(FakeRunner.prototype, "send");
    try {
      const second = await makeBackend(first.dir);
      await second.backend.resumeInterrupted();
      await waitFor(() => second.statusOf(ID) === "idle", "first delivery");
      const input = calls.mock.calls.find(([, uuid]) => uuid === "u-1")?.[0];
      if (sender === "suggestion") expect(input?.origin).toMatch(/Another agent wrote the text.*ready-for-review PR/);
      else expect(input?.origin).toContain(sender ? "Recovered assignment from sender" : "Non-user input");
      second.backend.shutdown();
    } finally {
      calls.mockRestore();
    }
  });

  it("keeps follow-ups in order across a setup restart", async () => {
    const { first, thread: { id } } = await quitDuringSetup("first", "second");
    const second = await makeBackend(first.dir);
    second.backend.sendUserMessage(id, "third");
    expect(second.queued(id)).toEqual(["second", "third"]);
    const ids = second.backend.getQueue(id).items.map(m => m.id);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.results(id).length === 3 && second.statusOf(id) === "idle", "recovered turns");
    expect(second.results(id).slice(1).map(r => r.answers)).toEqual(ids.map(uuid => [uuid]));
    expect(second.queued(id)).toEqual([]);
  });

  it("runs the setup script again in the worktree and sends the first message", async () => {
    const { first, thread, runs } = await quitDuringSetup();
    const { worktreePath, branch } = first.thread(thread.id)!;
    const uuid = first.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "user" ? [e.event.uuid] : []))[0];

    const second = await makeBackend(first.dir);
    expect(second.statusOf(thread.id)).toBe("setting-up");
    // The first message is still unanswered while it waits.
    expect(turns(second, thread.id)).toBe(0);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(thread.id) === "idle", "the first turn");

    expect(runCount(runs)).toBe(2);
    expect(setupLines(second, thread.id)).toContain("Nimis restarted during setup, so the setup script is running again from the start.");
    // Same worktree and branch; the message went with its original uuid, once.
    expect(second.thread(thread.id)).toMatchObject({ worktreePath, branch });
    expect(second.runnerThreads.map((r) => r.cwd)).toEqual([worktreePath]);
    expect(second.results(thread.id).map((r) => r.answers)).toEqual([[uuid]]);
    expect(second.eventKinds(thread.id).filter((k) => k === "user")).toHaveLength(1);
    expect(turns(second, thread.id)).toBe(1);
    // The guard is cleared once the first turn ends.
    expect(second.store.getValue("autoResumed")).toEqual([]);
  });

  it("removes a worktree a cut-off setup left behind and sets the thread up from the start", async () => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "old-name-c0ffee");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/old-name-c0ffee", leftover);
    // git names the folder with symlinks resolved.
    const listed = realpathSync(leftover);
    // Another thread's worktree that ends the same way, and an unrelated one, are left alone.
    sh(t.repo, "worktree", "add", "-q", "-b", "test/mine-c0ffee", join(t.worktrees, "mine-c0ffee"));
    t.store.insertThread({ ...threadBase(t.dir), id: "c0ffee00-other", projectId: t.project.id, workspace: "worktree", status: "idle", branch: "test/mine-c0ffee", worktreePath: join(t.worktrees, "mine-c0ffee") });
    sh(t.repo, "worktree", "add", "-q", "-b", "elsewhere", join(t.dir, "elsewhere"));
    // Names that end the same way, but outside the project's worktrees folder or the branch prefix.
    sh(t.repo, "worktree", "add", "-q", "-b", "test/away-c0ffee", join(t.dir, "away-c0ffee"));
    sh(t.repo, "branch", "other/x-c0ffee");

    const second = await makeBackend(t.dir);
    expect(second.statusOf(ID)).toBe("creating");
    expect(turns(second, ID)).toBe(0);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");

    expect(existsSync(leftover)).toBe(false);
    expect(sh(t.repo, "branch", "--list", "test/old-name-c0ffee")).toBe("");
    expect(second.thread(ID)).toMatchObject({ branch: "test/hello", worktreePath: join(t.worktrees, "hello") });
    expect(second.runnerThreads.map((r) => r.cwd)).toEqual([join(t.worktrees, "hello")]);
    expect(second.results(ID).map((r) => r.answers)).toEqual([["u-1"]]);
    expect(setupLines(second, ID)).toEqual(
      expect.arrayContaining([expect.stringMatching(/while the worktree was being created/), `Removed the unfinished worktree ${listed} and its branch test/old-name-c0ffee.`]),
    );
    expect(existsSync(join(t.worktrees, "mine-c0ffee"))).toBe(true);
    expect(existsSync(join(t.dir, "elsewhere"))).toBe(true);
    expect(existsSync(join(t.dir, "away-c0ffee"))).toBe(true);
    expect(sh(t.repo, "branch", "--list", "other/x-c0ffee")).toContain("other/x-c0ffee");
    expect(second.store.getValue("autoResumed")).toEqual([]);
  });

  it("sets up from the start a thread cut off before it had a worktree, deleting a branch left without one", async () => {
    const t = await cutOffCreating();
    sh(t.repo, "branch", "test/old-name-c0ffee");
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");
    expect(sh(t.repo, "branch", "--list", "test/old-name-c0ffee")).toBe("");
    expect(setupLines(second, ID)).toContain("Removed the unfinished branch test/old-name-c0ffee.");
    expect(second.thread(ID)!.worktreePath).toBe(join(t.worktrees, "hello"));
    expect(second.results(ID).map((r) => r.answers)).toEqual([["u-1"]]);
  });

  it("sets up from the start a thread cut off with nothing left behind", async () => {
    const t = await cutOffCreating();
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");
    expect(setupLines(second, ID).some((l) => l.startsWith("Removed"))).toBe(false);
    expect(sh(t.repo, "worktree", "list").split("\n")).toHaveLength(2);
    expect(second.runnerThreads.map((r) => r.cwd)).toEqual([join(t.worktrees, "hello")]);
  });

  it("keeps the thread guarded until the first turn after a recovered setup ends", async () => {
    const { first, thread } = await quitDuringSetup("use a tool");
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    // Set up and waiting on an approval in its first turn: a crash now mustn't set it up or resume it again.
    await waitFor(() => second.statusOf(thread.id) === "awaiting-approval", "the first turn's approval");
    expect(second.store.getValue("autoResumed")).toEqual([thread.id]);
    second.backend.resolveApproval(second.backend.pendingApprovals()[0].id, true);
    await waitFor(() => second.statusOf(thread.id) === "idle", "the first turn");
    expect(second.store.getValue("autoResumed")).toEqual([]);
  });

  it("removes a leftover worktree whose folder is already gone, with its branch", async () => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "old-name-c0ffee");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/old-name-c0ffee", leftover);
    rmSync(leftover, { recursive: true });
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");
    expect(sh(t.repo, "branch", "--list", "test/old-name-c0ffee")).toBe("");
    expect(sh(t.repo, "worktree", "list").split("\n")).toHaveLength(2);
    expect(second.thread(ID)!.worktreePath).toBe(join(t.worktrees, "hello"));
  });

  it("keeps a leftover branch with commits of its own, says so, and leaves the thread in error", async () => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "old-name-c0ffee");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/old-name-c0ffee", leftover);
    commit(leftover, "work.txt", "work\n");
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "error", "setting up again to fail");
    expect(second.backend.getEvents(ID).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/the branch test\/old-name-c0ffee it had started creating may have commits of its own or be checked out elsewhere, so it was kept/) });
    // The clean folder went; the commits are safe on the branch, and the log says both.
    expect(sh(t.repo, "branch", "--list", "test/old-name-c0ffee")).toContain("test/old-name-c0ffee");
    expect(setupLines(second, ID)).toContain(`Removed the unfinished worktree ${realpathSync(t.worktrees)}/old-name-c0ffee.`);
    expect(second.runnersCreated()).toBe(0);
  });

  it("leaves a thread from an older nimis, whose message has no uuid, in error", async () => {
    const t = await cutOffCreating(null);
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    expect(second.statusOf(ID)).toBe("error");
    expect(second.backend.getEvents(ID).at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: expect.stringMatching(/wasn't set up again because it was started by an older version of Nimis/) });
    expect(second.runnersCreated()).toBe(0);
    expect(second.store.getValue("autoResumed")).toEqual([]);
  });

  it.each([
    { rules: null, why: "it has uncommitted changes" },
    // Git doesn't show these.
    { rules: "*\n", why: "it has files that may be hidden only by an untracked notes/.gitignore" },
  ])("leaves a worktree with work in it alone, and the thread in error: $why", async ({ rules, why }) => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "old-name-c0ffee");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/old-name-c0ffee", leftover);
    mkdirSync(join(leftover, "notes"));
    writeFileSync(join(leftover, "notes/work.txt"), "work\n");
    if (rules) writeFileSync(join(leftover, "notes/.gitignore"), rules);
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "error", "setting up again to fail");
    expect(second.backend.getEvents(ID).at(-1)?.event).toMatchObject({
      kind: "error",
      during: "setup",
      text: expect.stringMatching(/quit while.*Setting it up again failed: the worktree .*old-name-c0ffee it had started creating wasn't removed because /),
    });
    expect(second.thread(ID)!.error).toContain(why);
    expect(existsSync(join(leftover, "notes/work.txt"))).toBe(true);
    expect(sh(t.repo, "branch", "--list", "test/old-name-c0ffee")).toContain("test/old-name-c0ffee");
    expect(sh(t.repo, "worktree", "list").split("\n")).toHaveLength(2);
    expect(second.runnersCreated()).toBe(0);
    expect(second.store.getValue("autoResumed")).toEqual([]);
  });

  it("removes the worktree it had named before the cut-off, and only that one", async () => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "hello");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/hello", leftover);
    t.store.setSetting("pendingWorktrees", { [ID]: { branch: "test/hello", worktreePath: leftover } });
    // Named like an older nimis named this thread's worktree, but the record says what it made.
    sh(t.repo, "worktree", "add", "-q", "-b", "test/old-name-c0ffee", join(t.worktrees, "old-name-c0ffee"));
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");

    expect(setupLines(second, ID)).toContain(`Removed the unfinished worktree ${realpathSync(leftover)} and its branch test/hello.`);
    // Set up again under the same name, now free, and the record is gone.
    expect(second.thread(ID)).toMatchObject({ branch: "test/hello", worktreePath: leftover });
    expect(existsSync(join(t.worktrees, "old-name-c0ffee"))).toBe(true);
    expect(second.store.getValue("pendingWorktrees")).toEqual({});
  });

  it("deletes the branch it had named before the cut-off when it has no worktree", async () => {
    const t = await cutOffCreating();
    sh(t.repo, "branch", "test/hello");
    t.store.setSetting("pendingWorktrees", { [ID]: { branch: "test/hello", worktreePath: join(t.worktrees, "hello") } });
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "idle", "the first turn");
    expect(setupLines(second, ID)).toContain("Removed the unfinished branch test/hello.");
    expect(second.thread(ID)!.branch).toBe("test/hello");
  });

  it("keeps the branch it had named before the cut-off if it has commits, and leaves the thread in error", async () => {
    const t = await cutOffCreating();
    const leftover = join(t.worktrees, "hello");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/hello", leftover);
    commit(leftover, "work.txt", "work\n");
    t.store.setSetting("pendingWorktrees", { [ID]: { branch: "test/hello", worktreePath: leftover } });
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(ID) === "error", "setting up again to fail");
    expect(sh(t.repo, "branch", "--list", "test/hello")).toContain("test/hello");
    expect(second.runnersCreated()).toBe(0);
  });

  it("leaves a thread whose worktree is gone in error", async () => {
    const { first, thread } = await quitDuringSetup();
    rmSync(first.thread(thread.id)!.worktreePath!, { recursive: true, force: true });
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(thread.id) === "error", "setting up again to fail");
    expect(second.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: expect.stringMatching(/quit while.*worktree .* is gone/) });
    expect(second.runnersCreated()).toBe(0);
  });

  it("doesn't set a thread up a second time when nimis didn't quit cleanly during the first", async () => {
    const { first, thread, runs } = await quitDuringSetup();
    // The script blocks on its third run too.
    first.backend.updateProject(first.project.id, { setupScript: `echo run >> "${runs}"; exec sleep 60` });
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => runCount(runs) === 2, "the setup script to run again");
    // A crash: the guard is still stored, as no clean quit cleared it.
    expect(second.store.getValue("autoResumed")).toEqual([thread.id]);
    await crash(second);

    const third = await makeBackend(first.dir);
    expect(third.statusOf(thread.id)).toBe("error");
    expect(third.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: expect.stringMatching(/restarted once/) });
    await third.backend.resumeInterrupted();
    expect(runCount(runs)).toBe(2);
    expect(third.runnersCreated()).toBe(0);
  });

  it("sets a thread up again after another crash once setup has worked a while", async () => {
    const { first, thread, runs } = await quitDuringSetup();
    first.backend.updateProject(first.project.id, { setupScript: `echo run >> "${runs}"; echo working; [ $(wc -l < "${runs}") -ge 3 ] || exec sleep 60` });
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && e.event.text.includes("working")), "the setup script to run again");
    for (let i = 0; i < WORKED_SWEEPS; i++) second.backend["autoResumed"].swept();
    await crash(second);

    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    await waitFor(() => third.results(thread.id).length === 1, "the first turn");
    expect(runCount(runs)).toBe(3);
  });

  it("counts a set-up thread's first turn from its own start, not its setup's", async () => {
    const { first, thread, runs } = await quitDuringSetup("use a tool");
    const go = join(first.dir, "go");
    first.backend.updateProject(first.project.id, { setupScript: `echo working; until [ -e "${go}" ]; do sleep 0.02; done; echo run >> "${runs}"` });
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && e.event.text.includes("working")), "the setup script's output");
    for (let i = 0; i < WORKED_SWEEPS; i++) second.backend["autoResumed"].swept();
    expect(second.store.getValue("autoResumed")).toEqual([]);
    writeFileSync(go, "");
    await waitFor(() => second.backend.pendingApprovals().length === 1, "the first turn's approval");
    await waitFor(() => second.store.getValue<string[]>("autoResumed")!.length === 1, "the first turn to count as resumed");
    await crash(second);

    const third = await makeBackend(first.dir);
    await third.backend.resumeInterrupted();
    expect(third.runnersCreated()).toBe(0);
    expect(third.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/resumed once/) });
  });

  it("sets a thread up again after a clean quit during the first try", async () => {
    const { first, thread, runs } = await quitDuringSetup();
    first.backend.updateProject(first.project.id, { setupScript: `echo run >> "${runs}"; [ $(wc -l < "${runs}") -ge 3 ] || exec sleep 60` });
    const second = await makeBackend(first.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => runCount(runs) === 2, "the setup script to run again");
    second.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const third = await makeBackend(first.dir);
    expect(third.statusOf(thread.id)).toBe("setting-up");
    await third.backend.resumeInterrupted();
    await waitFor(() => third.statusOf(thread.id) === "idle", "the first turn");
    expect(runCount(runs)).toBe(3);
  });

  /**
   * A worktree thread quit during its setup script, then a local thread quit mid-turn, which is
   * newer and so goes first in the same pass. The setup waits behind it for a while.
   */
  async function setupBehindATurn() {
    const first = await makeProject();
    const runs = join(first.dir, "runs");
    first.backend.updateProject(first.project.id, { setupScript: blockOnce(runs) });
    const setUp = await first.backend.createThread({ projectId: first.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => runCount(runs) === 1 && first.statusOf(setUp.id) === "setting-up", "the setup script to start");
    const turn = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    const second = await makeBackend(first.dir, { backend: { resumeGapMs: 300 } });
    const resuming = second.backend.resumeInterrupted();
    await waitFor(() => second.runnersCreated() === 1, "the turn to resume");
    expect(second.runnerThreads[0].id).toBe(turn.id);
    expect(second.statusOf(setUp.id)).toBe("setting-up");
    return { second, runs, setUp, turn, resuming, worktree: first.thread(setUp.id)!.worktreePath! };
  }

  it("doesn't set up a thread deleted while it waited", async () => {
    const { second, runs, setUp, turn, resuming, worktree } = await setupBehindATurn();
    await second.backend.deleteThread(setUp.id, true);
    await resuming;
    expect(second.thread(setUp.id)).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    expect(runCount(runs)).toBe(1);
    expect(second.runnerThreads.map((r) => r.id)).toEqual([turn.id]);
  });

  it("still sets up a thread whose delete git refused while it waited", async () => {
    const { second, runs, setUp, turn, resuming, worktree } = await setupBehindATurn();
    writeFileSync(join(worktree, "work.txt"), "uncommitted\n");
    await expect(second.backend.deleteThread(setUp.id, true)).rejects.toThrow(/thread was kept/);
    await resuming;
    await waitFor(() => second.statusOf(setUp.id) === "idle", "the first turn");
    expect(runCount(runs)).toBe(2);
    expect(second.runnerThreads.map((r) => r.id)).toEqual([turn.id, setUp.id]);
  });
});
