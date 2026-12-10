import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import { buildItems, currentTurnStart, toolCallState } from "../renderer/src/timelineItems";
import { FakeRunner, type FakeRunnerOptions, resetFakeUsage } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { commit, isAlive, makeBackend, makeProject, makeRepo, sh, stubbornChildScript, tempDir, waitFor, waitForPid } from "../test/helpers";
import { Backend } from "./backend";
import { MIGRATIONS, Store } from "./db";
import type { Calibration } from "./usage";

describe("worktree threads", () => {
  it("won't run a worktree thread whose worktree was never created", async () => {
    const dir = tempDir();
    // A repository with no commits has no base to branch from, so creating the worktree fails.
    const repo = join(dir, "empty");
    sh(dir, "init", "-q", "-b", "main", repo);
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });

    await waitFor(() => t.statusOf(thread.id) === "error", "the worktree to fail");
    expect(() => t.backend.sendMessage(thread.id, "try again")).toThrow(/never created/);
    expect(t.runnersCreated()).toBe(0);
  });

  it("runs a worktree thread's session in its worktree, not the project folder", async () => {
    const t = await makeProject();
    const { repo, project } = t;
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { worktreePath } = t.thread(thread.id)!;
    expect(worktreePath).toBeTruthy();
    expect(worktreePath).not.toBe(repo);
    expect(t.runnerThreads.map((r) => r.cwd)).toEqual([worktreePath]);
  });

  it("a failing setup script stops the thread before any session starts", async () => {
    const t = await makeProject();
    const { project } = t;
    t.backend.updateProject(project.id, { setupScript: "echo out; echo err >&2; exit 1" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });

    await waitFor(() => t.statusOf(thread.id) === "error", "setup to fail");
    expect(t.runnersCreated()).toBe(0);
    const events = t.backend.getEvents(thread.id);
    expect(events.at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: expect.stringMatching(/exited with code 1/) });
    expect(buildItems(events).find((i) => i.kind === "setup")).toMatchObject({ failed: true });
  });

  // Deleting while `git worktree add` itself runs takes a cleanup branch in setUpWorktree that a
  // test can't time reliably; this covers deleting before the worktree exists.
  it("deleting a thread before its worktree exists leaves no worktree or branch behind", async () => {
    const t = await makeProject();
    const { repo, project } = t;
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    // The checkbox to remove the worktree isn't shown yet, so the UI passes false.
    await t.backend.deleteThread(thread.id, false);
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(sh(repo, "branch", "--list", "test/*")).toBe("");
    expect(t.runnersCreated()).toBe(0);
  });

  it("deleting a thread whose setup script ignores SIGTERM still finishes", async () => {
    const t = await makeProject();
    const { project } = t;
    t.backend.updateProject(project.id, { setupScript: "trap '' TERM; echo stubborn; while true; do sleep 1; done" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && e.event.text.includes("stubborn")), "the script to start");

    const started = Date.now();
    await t.backend.deleteThread(thread.id, true);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("removing a project during a thread's setup stops the script", async () => {
    const t = await makeProject();
    const { dir, project } = t;
    const marker = join(dir, "still-running");
    t.backend.updateProject(project.id, { setupScript: `echo started; sleep 2; touch "${marker}"` });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && e.event.text.includes("started")), "the script to start");

    await t.backend.removeProject(project.id);

    expect(t.backend.listProjects()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 2500));
    expect(existsSync(marker)).toBe(false);
    expect(t.runnersCreated()).toBe(0);
  });

  it("a delete that fails after cancelling setup leaves the thread in error, not still setting up", async () => {
    const t = await makeProject();
    const { project } = t;
    // An untracked file makes git refuse to remove the worktree.
    t.backend.updateProject(project.id, { setupScript: "touch junk.txt; echo started; sleep 30" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.backend.getEvents(thread.id).some((e) => e.event.kind === "setup" && e.event.text.includes("started")), "the script to start");

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/thread was kept/);

    expect(t.statusOf(thread.id)).toBe("error");
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: "Setup was cancelled." });
    // The user can still delete it, keeping the worktree.
    await t.backend.deleteThread(thread.id, false);
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it.each([
    ["an edit to a tracked file", "README.md"],
    ["a new untracked file", "work.txt"],
  ])("a delete refused for uncommitted changes (%s) leaves the session running", async (_case, file) => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "worktree" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    writeFileSync(join(t.thread(thread.id)!.worktreePath!, file), "unsaved\n");

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/uncommitted changes/);

    // Nothing was stopped: the approval is still waiting and answering it finishes the turn.
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    expect(t.eventKinds(thread.id)).not.toContain("error");
  });

  it("a delete that stops a turn and then fails marks where the turn ended", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "worktree" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    // A locked worktree is clean, so the delete goes ahead and stops the session, but git refuses to remove it.
    sh(t.repo, "worktree", "lock", t.thread(thread.id)!.worktreePath!);

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/thread was kept/);

    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/ended before this turn finished/) });
    const items = buildItems(t.backend.getEvents(thread.id));
    expect(items.findIndex((i) => i.kind === "tools")).toBeLessThan(currentTurnStart(items));
  });

  it("a delete that stops an idle session and then fails adds no error", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    sh(t.repo, "worktree", "lock", t.thread(thread.id)!.worktreePath!);

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/thread was kept/);

    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.eventKinds(thread.id)).not.toContain("error");
  });

  it("a delete with removal refuses untracked files hidden by the user's git config", async () => {
    const t = await makeProject();
    sh(t.repo, "config", "status.showUntrackedFiles", "no");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    const file = join(t.thread(thread.id)!.worktreePath!, "new-file.txt");
    writeFileSync(file, "agent's work\n");

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/uncommitted changes/);
    expect(existsSync(file)).toBe(true);
  });

  it("refuses messages while a thread is being deleted, so no session outlives it", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");

    const deleting = t.backend.deleteThread(thread.id, true);
    expect(() => t.backend.sendMessage(thread.id, "one more thing")).toThrow(/being deleted/);
    await deleting;

    expect(t.thread(thread.id)).toBeUndefined();
    expect(t.runnersCreated()).toBe(1);
  });

  it("a second delete of the same thread shares the first one's outcome", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const path = t.thread(thread.id)!.worktreePath!;

    const deleting = t.backend.deleteThread(thread.id, true);
    // A second click while the first delete runs joins it rather than racing it.
    expect(t.backend.deleteThread(thread.id, true)).toBe(deleting);
    const [first, second] = await Promise.allSettled([deleting, t.backend.deleteThread(thread.id, true)]);

    expect(first).toEqual({ status: "fulfilled", value: { keptBranch: null } });
    expect(second).toEqual(first);
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  it("checks again for work at risk once the session has exited, before removing the worktree", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    // A personal ignore rule hides the session's last write from git status, but not from nimis.
    const globalIgnore = join(dir, "global-ignore");
    writeFileSync(globalIgnore, "*.notes\n");
    sh(repo, "config", "core.excludesFile", globalIgnore);
    const store = new Store(join(dir, "nimis.db"));
    // A session that writes one more file as it exits.
    const backend = new Backend(store, () => {}, (thread, hooks) => {
      const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
      const stop = runner.stop.bind(runner);
      // Like a tool that's still finishing when the session is told to stop.
      runner.stop = () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            writeFileSync(join(thread.cwd, "last-words.notes"), "written while stopping\n");
            void stop().then(resolve);
          }, 50),
        );
      return runner;
    });
    await backend.updateSettings({ worktreesDir: join(dir, "worktrees"), branchPrefix: "test/" });
    const project = await backend.addProject(repo);
    const thread = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => store.getThread(thread.id)?.status === "idle", "the first turn");
    const path = store.getThread(thread.id)!.worktreePath!;

    await expect(backend.deleteThread(thread.id, true)).rejects.toThrow(/untracked files/);
    expect(existsSync(join(path, "last-words.notes"))).toBe(true);
  });

  it("a worktree git only partly removed is reported, and the thread won't run there again", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const path = t.thread(thread.id)!.worktreePath!;
    // An ignored folder git can't delete: git forgets the worktree, then fails on the files.
    writeFileSync(join(path, ".gitignore"), "out/\n");
    sh(path, "add", ".gitignore");
    sh(path, "commit", "-qm", "Ignore out");
    const locked = join(path, "out", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "f"), "x\n");
    chmodSync(locked, 0o555);
    try {
      await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/only partly removed/);
      expect(t.thread(thread.id)).toMatchObject({ status: "error", worktreePath: null });
      expect(() => t.backend.sendMessage(thread.id, "carry on")).toThrow(/never created/);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("a delete refuses a worktree with commits on a detached HEAD", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const path = t.thread(thread.id)!.worktreePath!;
    sh(path, "checkout", "-q", "--detach");
    commit(path, "detached.txt", "work\n");

    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/detached HEAD/);
    expect(existsSync(path)).toBe(true);
  });

  it("a stopped session that finishes exiting late doesn't end the session that replaced it", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    const store = new Store(join(dir, "nimis.db"));
    let created = 0;
    let holdExits = false;
    const held: (() => void)[] = [];
    // Real sessions report their exit some time after stop(); hold exits back to recreate that.
    const backend = new Backend(store, () => {}, (thread, hooks) => {
      created++;
      const onExit = (error: Error | null) => (holdExits ? held.push(() => hooks.onExit(error)) : hooks.onExit(error));
      return new FakeRunner(thread, { ...hooks, onExit }, { timeScale: 0.02 });
    });
    await backend.updateSettings({ worktreesDir: join(dir, "worktrees"), branchPrefix: "test/" });
    const project = await backend.addProject(repo);
    const thread = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    const status = () => store.getThread(thread.id)?.status;
    await waitFor(() => status() === "idle", "the first turn");

    // A delete stops the session and then fails, keeping the thread; its exit is still on its way.
    sh(repo, "worktree", "lock", store.getThread(thread.id)!.worktreePath!);
    holdExits = true;
    await expect(backend.deleteThread(thread.id, true)).rejects.toThrow(/thread was kept/);
    holdExits = false;
    backend.sendMessage(thread.id, "slow, please");
    expect(created).toBe(2);

    for (const deliver of held.splice(0)) deliver();

    expect(status()).toBe("running");
    backend.sendMessage(thread.id, "and this");
    expect(created).toBe(2); // the new session is still the thread's session
    backend.shutdown();
  });

  it("deleting a thread during its setup script stops the script and removes the worktree", async () => {
    const t = await makeProject();
    const { repo, project } = t;
    t.backend.updateProject(project.id, { setupScript: "echo starting; sleep 30" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "setting-up", "setup to start");
    const { worktreePath, branch } = t.thread(thread.id)!;

    const result = await t.backend.deleteThread(thread.id, true);

    expect(result.keptBranch).toBeNull();
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(worktreePath!)).toBe(false);
    expect(sh(repo, "branch", "--list", branch!)).toBe("");
    // Nothing more arrives for the deleted thread, and no session was ever started.
    const eventsAfter = t.events.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(t.events.length).toBe(eventsAfter);
    expect(t.runnersCreated()).toBe(0);
  });

  it("deleting a thread keeps a branch that has commits of its own and says so", async () => {
    const t = await makeProject();
    const { repo, project } = t;
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { worktreePath, branch } = t.thread(thread.id)!;
    commit(worktreePath!, "work.txt", "work\n");

    const result = await t.backend.deleteThread(thread.id, true);

    expect(result.keptBranch).toBe(branch);
    expect(existsSync(worktreePath!)).toBe(false);
    expect(sh(repo, "branch", "--list", branch!)).toContain(branch!);
  });
  it("deleting a thread whose worktree folder was deleted by hand cleans up its branch, or says it kept it", async () => {
    const t = await makeProject();
    const { repo, project } = t;
    const make = async () => {
      const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
      await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
      return { thread, ...t.thread(thread.id)! };
    };
    const merged = await make();
    const ownWork = await make();
    commit(ownWork.worktreePath!, "work.txt", "work\n");
    rmSync(merged.worktreePath!, { recursive: true });
    rmSync(ownWork.worktreePath!, { recursive: true });

    expect(await t.backend.deleteThread(merged.thread.id, true)).toEqual({ keptBranch: null });
    expect(sh(repo, "branch", "--list", merged.branch!)).toBe("");
    expect(await t.backend.deleteThread(ownWork.thread.id, true)).toEqual({ keptBranch: ownWork.branch });
    expect(sh(repo, "branch", "--list", ownWork.branch!)).toContain(ownWork.branch!);
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

describe("turns", () => {
  async function localThread(prompt = "hello") {
    const t = await makeProject();
    const { project } = t;
    const created = await t.backend.createThread({ projectId: project.id, prompt, workspace: "local" });
    return { ...t, created };
  }

  it("allowing a tool call runs it, and the status follows the approval", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    expect(t.statusOf(t.created.id)).toBe("awaiting-approval");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, true);
    expect(t.statusOf(t.created.id)).toBe("running");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    const tools = buildItems(t.backend.getEvents(t.created.id)).flatMap((i) => (i.kind === "tools" ? i.tools : []));
    expect(tools.map((tool) => toolCallState(tool, false, false))).toEqual(["output-available"]);
    expect(t.eventKinds(t.created.id)).not.toContain("denied");
  });

  it("stopping a thread while it waits on an approval cancels the call without calling it denied", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => t.results(t.created.id).length === 1, "the result");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(t.eventKinds(t.created.id)).toContain("interrupted");
    expect(t.eventKinds(t.created.id)).not.toContain("denied");
  });

  it("a Stop while idle doesn't make the next failed turn look stopped", async () => {
    const t = await localThread();
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the first turn");
    await t.backend.interruptThread(t.created.id);
    t.backend.sendMessage(t.created.id, "please fail");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    expect(t.eventKinds(t.created.id).includes("interrupted")).toBe(false);
  });

  it("a Stop during a turn leaves the thread ready and records the stop", async () => {
    const t = await localThread("slow please");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => t.results(t.created.id).length === 1, "the result");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.eventKinds(t.created.id).includes("interrupted")).toBe(true);
  });

  it("a follow-up queued during a turn keeps the thread busy until it's answered", async () => {
    const t = await localThread("slow one");
    t.backend.sendMessage(t.created.id, "two");
    await waitFor(() => t.results(t.created.id).length === 2, "both results");
    const statuses = t.statuses(t.created.id);
    // Once the first turn starts, the thread only goes idle once, after the second answer.
    const afterStart = statuses.slice(statuses.indexOf("running"));
    expect(afterStart.filter((s) => s === "idle")).toHaveLength(1);
    expect(afterStart.at(-1)).toBe("idle");
  });

  it("several follow-ups answered by one result leave the thread busy until all are answered", async () => {
    const t = await localThread("slow one");
    t.backend.sendMessage(t.created.id, "two");
    t.backend.sendMessage(t.created.id, "three");
    await waitFor(() => t.results(t.created.id).length === 2, "both results");
    // The fake answers the two queued follow-ups together, like Claude Code can.
    expect(t.results(t.created.id)[1].user_message_uuids).toHaveLength(2);
    const statuses = t.statuses(t.created.id);
    const afterStart = statuses.slice(statuses.indexOf("running"));
    expect(afterStart.filter((s) => s === "idle")).toHaveLength(1);
    expect(afterStart.at(-1)).toBe("idle");
  });

  it("a failed turn with a follow-up queued stays running, and the follow-up can be stopped", async () => {
    const t = await localThread("apierror");
    t.backend.sendMessage(t.created.id, "slow");
    const resultCount = () => t.results(t.created.id).length;
    await waitFor(() => resultCount() === 1, "the failed turn");
    expect(t.statusOf(t.created.id)).toBe("running");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => resultCount() === 2, "the stopped turn");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.eventKinds(t.created.id).includes("interrupted")).toBe(true);
  });

  it("a follow-up sent while an approval is open keeps the thread waiting for the user", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.sendMessage(t.created.id, "also this");
    expect(t.statusOf(t.created.id)).toBe("awaiting-approval");
  });

  it("switching a running thread to bypass permissions stops it asking", async () => {
    const t = await localThread("slow tool");
    await t.backend.setPermissionMode(t.created.id, "bypassPermissions");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
  });

  it("streams text, then replaces it with the finished message", async () => {
    const t = await localThread("long");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn");
    const partials = t.events.flatMap((e, i) => (e.type === "thread-partial" ? [{ i, text: e.text }] : []));
    const texts = partials.map((p) => p.text).filter((x): x is string => x !== null);
    expect(texts.length).toBeGreaterThan(5);
    expect(texts.every((x, i) => i === 0 || x.startsWith(texts[i - 1]))).toBe(true);
    const cleared = partials.find((p) => p.text === null)!;
    const finished = t.events.findIndex(
      (e) => e.type === "thread-event" && e.event.event.kind === "sdk" && (e.event.event.message as { type: string }).type === "assistant",
    );
    expect(cleared.i).toBeLessThan(finished);
  });

  it("a turn that ends on an API error marks the thread as failed", async () => {
    const t = await localThread("apierror");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    expect(t.thread(t.created.id)!.error).toMatch(/529/);
  });

  it("denying a tool call with a reason records the denial", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false, "use rg instead");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    const denials = t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied");
    expect(denials.map((e) => e.event)).toEqual([{ kind: "denied", toolUseId: request.toolUseId }]);
  });

  it("an approval answered twice only counts once", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false);
    t.backend.resolveApproval(request.id, true);
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    expect(t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied")).toHaveLength(1);
  });

  it("a session that crashes puts the thread in error, and the next message starts a new session", async () => {
    const t = await localThread("crash");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the crash");
    t.backend.sendMessage(t.created.id, "hello again");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the next turn");
    expect(t.runnersCreated()).toBe(2);
  });

  it("deleting a thread mid-turn ends its session and resolves its pending approval", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.deleteThread(t.created.id, false);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(t.thread(t.created.id)).toBeUndefined();
  });
});

describe("restarts", () => {
  it("resets threads that were mid-flight when nimis quit", () => {
    const dir = tempDir();
    const store = new Store(join(dir, "nimis.db"));
    store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
    const base: Omit<Thread, "id" | "status" | "position" | "settledAt" | "cleanupBlocked"> = {
      projectId: "p",
      title: "t",
      titleSource: "user",
      titledAtTurn: 0,
      workspace: "local",
      cwd: dir,
      worktreePath: null,
      branch: null,
      sessionId: "s",
      model: null,
      permissionMode: "default",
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
    // The running thread was partway through a tool call.
    store.appendEvent("running", { kind: "user", text: "go" });
    store.appendEvent("running", { kind: "sdk", message: { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } } });

    const backend = new Backend(store, () => {});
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

  it("quitting mid-turn leaves the turn to be recorded as cut off on the next start", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    // Let the stopped session finish exiting (it reports a moment later, like the real SDK), then
    // check that quitting left the stored state alone for the next start to deal with.
    await new Promise((r) => setTimeout(r, 50));
    expect(first.statusOf(thread.id)).not.toBe("idle");
    expect(first.eventKinds(thread.id)).not.toContain("error");

    const second = await makeBackend(first.dir); // same database
    expect(second.statusOf(thread.id)).toBe("idle");
    expect(second.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", text: expect.stringMatching(/quit during this turn/) });
    const items = buildItems(second.backend.getEvents(thread.id));
    expect(items.findIndex((i) => i.kind === "tools")).toBeLessThan(currentTurnStart(items));
  });

  it("quitting during setup kills the script at once and leaves the restart to explain it", async () => {
    const first = await makeProject();
    const pidFile = join(first.dir, "pid");
    first.backend.updateProject(first.project.id, { setupScript: stubbornChildScript(pidFile) });
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "hello", workspace: "worktree" });
    const pid = await waitForPid(pidFile);
    try {
      first.backend.shutdown();
      // Well under the 3 seconds a SIGTERM-then-SIGKILL cancel would take.
      await waitFor(() => !isAlive(pid), "the script's child to be killed", 1500);
      const second = await makeBackend(first.dir); // same database
      expect(second.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "error", during: "setup", text: expect.stringMatching(/quit while/) });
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

describe("plan usage", () => {
  beforeEach(resetFakeUsage); // so no window resets partway through a test

  it("records usage at the end of each turn, shows it in the turn summary and keeps it across restarts", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");

    const usage = t.backend.getUsage();
    expect(usage?.windows.map((w) => w.id)).toEqual(["five_hour", "seven_day"]);
    expect(t.events).toContainEqual({ type: "usage-updated", usage });
    // The usage event comes just before the result it belongs to.
    expect(t.eventKinds(thread.id).slice(-2)).toEqual(["usage", "sdk"]);
    const result = buildItems(t.backend.getEvents(thread.id)).find((i) => i.kind === "result");
    expect(result).toMatchObject({ usage });

    expect(new Backend(t.store, () => {}).getUsage()).toEqual(usage);
  });

  /**
   * Runs four turns on one thread, enough for the fake's 5-hour window to be calibrated. Each waits
   * for naming to finish too, since a title call in flight holds up counting (see usageInFlight).
   */
  async function calibrated(fake: FakeRunnerOptions = {}) {
    const t = await makeProject({ fake });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const settled = (turns: number) =>
      waitFor(() => t.results(thread.id).length === turns && t.statusOf(thread.id) === "idle" && !t.backend.titlingThreads().includes(thread.id), "the turn and its naming");
    await settled(1);
    for (let i = 0; i < 3; i++) {
      t.backend.sendMessage(thread.id, `more ${i}`);
      await settled(i + 2);
    }
    const sharesOf = (backend: Backend) => buildItems(backend.getEvents(thread.id)).flatMap((i) => (i.kind === "result" ? [i.shares] : []));
    return { ...t, thread, sharesOf };
  }

  it("estimates each turn's share of the limit once it has learned how usage tracks cost", async () => {
    const t = await calibrated();
    const shares = t.sharesOf(t.backend);
    // The fake's 5-hour usage rises 4 points per $0.01 turn: an anchor, two samples, then an estimate.
    expect(shares.slice(0, 2)).toEqual([{}, {}]);
    expect(shares.at(-1)?.five_hour).toBeCloseTo(0.04);
  });

  it("keeps what it learned across a restart", async () => {
    const t = await calibrated();
    const restarted = new Backend(t.store, () => {}, (thread, hooks) => new FakeRunner(thread, hooks, { timeScale: 0.02 }));
    restarted.sendMessage(t.thread.id, "after the restart");
    await waitFor(() => t.results(t.thread.id).length === 5 && t.statusOf(t.thread.id) === "idle", "the turn");
    expect(t.sharesOf(restarted).at(-1)?.five_hour).toBeCloseTo(0.04);
  });

  it("works out a turn's cost from the session's running total when the CLI doesn't report it", async () => {
    const t = await calibrated({ turnCost: false });
    expect(t.sharesOf(t.backend).at(-1)?.five_hour).toBeCloseTo(0.04);
    // A new session's running total starts again, so its first turn's cost is unknown: no estimate.
    t.backend.sendMessage(t.thread.id, "crash");
    await waitFor(() => t.statusOf(t.thread.id) === "error", "the crash");
    t.backend.sendMessage(t.thread.id, "hello again");
    await waitFor(() => t.results(t.thread.id).length === 5 && t.statusOf(t.thread.id) === "idle", "the new session's turn");
    expect(t.sharesOf(t.backend).at(-1)).toEqual({});
  });

  const calibrationOf = (t: { store: Store }) => t.store.getValue<Calibration>("planUsageCalibration")!;

  it("doesn't learn from a count that a turn cut off without a result is part of", async () => {
    const t = await calibrated();
    expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
    t.backend.sendMessage(t.thread.id, "crash");
    await waitFor(() => t.statusOf(t.thread.id) === "error", "the crash");
    expect(calibrationOf(t).five_hour.anchor).toBeNull();
  });

  it("doesn't learn from a count that an unfinished turn in a removed project is part of", async () => {
    const t = await calibrated();
    const other = await t.backend.addProject(makeRepo(join(t.dir, "other")));
    // A plan session (it has reported usage), then held at an approval mid-turn.
    const doomed = await t.backend.createThread({ projectId: other.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(doomed.id) === "idle", "its first turn");
    t.backend.sendMessage(doomed.id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
    // The thread is gone before its session finishes exiting, so only stopping it can say so.
    await t.backend.removeProject(other.id);
    expect(calibrationOf(t).five_hour.anchor).toBeNull();
  });

  it("doesn't learn from a count that a turn cut off by quitting is part of", async () => {
    const t = await calibrated();
    t.store.updateThread(t.thread.id, { status: "running" }); // as a quit mid-turn leaves it
    new Backend(t.store, () => {});
    expect(calibrationOf(t).five_hour.anchor).toBeNull();
  });

  /** A project whose account has reported plan usage, through one finished thread. */
  async function onPlan(options: Parameters<typeof makeProject>[0] = {}) {
    const t = await makeProject(options);
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(first.id) === "idle", "the first thread's turn");
    expect(t.backend.getUsage()).not.toBeNull();
    const usageOf = (threadId: string) => buildItems(t.backend.getEvents(threadId)).flatMap((i) => (i.kind === "result" ? [i.usage] : []));
    return { ...t, first, usageOf };
  }

  it("stamps a turn that moved no limit by a whole point with usage as last reported", async () => {
    const t = await onPlan();
    t.backend.sendMessage(t.first.id, "quiet please");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the quiet turn");
    expect(t.usageOf(t.first.id)).toEqual([t.backend.getUsage(), t.backend.getUsage()]);
  });

  it("stamps a limit that has reset since the last report as empty", async () => {
    const t = await onPlan();
    const fiveHour = t.backend.getUsage()!.windows.find((w) => w.id === "five_hour")!;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(fiveHour.resetsAt! + 1000);
      t.backend.sendMessage(t.first.id, "quiet please");
      await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the quiet turn");
    } finally {
      vi.useRealTimers();
    }
    expect(t.usageOf(t.first.id).at(-1)?.windows.find((w) => w.id === "five_hour")?.utilization).toBe(0);
  });

  it("doesn't stamp a thread whose session never reported usage, as on an API key", async () => {
    const t = await onPlan();
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "quiet", workspace: "local" });
    await waitFor(() => t.statusOf(other.id) === "idle", "the other thread's turn");
    expect(t.eventKinds(other.id)).not.toContain("usage");
    expect(t.usageOf(other.id)).toEqual([null]);
    // Nor does it count toward calibration: what an API key session spends isn't plan usage.
    expect(calibrationOf(t).five_hour.cost).toBe(0);
  });

  describe("title calls", () => {
    /** On a plan with a title model whose calls cost $1, once the first thread is named. */
    async function titledOnPlan() {
      const t = await onPlan({ titler: new FakeTitler({ timeScale: 0.02, costUsd: 1 }) });
      const named = async (id: string) => waitFor(() => !t.backend.titlingThreads().includes(id) && t.statusOf(id) === "idle", "naming to finish");
      await named(t.first.id);
      return { ...t, named };
    }

    it("count their cost toward calibration, since they use the same plan", async () => {
      const t = await titledOnPlan();
      // Naming at creation overlapped the first turn, so counting started when it finished; the
      // second naming, after the first turn, was counted.
      expect(calibrationOf(t).five_hour).toMatchObject({ cost: 1 });
      t.backend.sendMessage(t.first.id, "quiet please");
      await t.named(t.first.id);
      expect(calibrationOf(t).five_hour.cost).toBeCloseTo(1.01);
    });

    it("drop the count when one fails, since its cost is never reported", async () => {
      const t = await titledOnPlan();
      t.backend.sendMessage(t.first.id, "quiet notitle");
      await t.named(t.first.id);
      expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
      await t.backend.regenerateTitle(t.first.id).catch(() => {});
      expect(calibrationOf(t).five_hour).toMatchObject({ anchor: null, cost: 0 });
    });

    it("don't count for a thread whose session never reported usage", async () => {
      const t = await titledOnPlan();
      const before = calibrationOf(t).five_hour.cost;
      const other = await t.backend.createThread({ projectId: t.project.id, prompt: "quiet", workspace: "local" });
      await t.named(other.id);
      expect(t.thread(other.id)?.titleSource).toBe("auto");
      expect(calibrationOf(t).five_hour.cost).toBe(before);
    });
  });

  it("forgets that a session reported once it ends, so a new session has to report again", async () => {
    const t = await onPlan();
    t.backend.sendMessage(t.first.id, "crash");
    await waitFor(() => t.statusOf(t.first.id) === "error", "the crash");
    t.backend.sendMessage(t.first.id, "quiet");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the new session's turn");
    expect(t.usageOf(t.first.id)).toEqual([t.backend.getUsage(), null]);
  });

  it("doesn't let a session that never reported usage hold up a sample", async () => {
    const t = await onPlan();
    const { samples } = calibrationOf(t).five_hour;
    // Its first turn is held at an approval before it reports anything, as an API key session never does.
    const keyed = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.sendMessage(t.first.id, "hello again");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the turn");
    expect(calibrationOf(t).five_hour.samples).toHaveLength(samples.length + 1);
    // Nor does cutting off its turn drop the count, by a delete or a crash.
    await t.backend.deleteThread(keyed.id, false);
    const crashing = await t.backend.createThread({ projectId: t.project.id, prompt: "crash", workspace: "local" });
    await waitFor(() => t.statusOf(crashing.id) === "error", "the crash");
    expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
  });

  it("takes a sample only at a result with no other plan session's turn in flight", async () => {
    const t = await onPlan();
    // A second plan session, then held at an approval so its next turn stays in flight.
    const waiting = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(waiting.id) === "idle", "its first turn");
    const { anchor, samples } = calibrationOf(t).five_hour;
    expect(anchor).not.toBeNull();
    t.backend.sendMessage(waiting.id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.sendMessage(t.first.id, "hello again");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the turn");
    // Usage rose past the span, but the waiting turn's cost isn't in yet: keep counting.
    expect(calibrationOf(t).five_hour).toMatchObject({ anchor, samples });
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false, "no");
    await waitFor(() => t.results(waiting.id).length === 2 && t.statusOf(waiting.id) === "idle", "the waiting turn");
    expect(calibrationOf(t).five_hour.samples).toHaveLength(samples.length + 1);
  });
});

describe("settings", () => {
  it("rejects a branch prefix git can't use", async () => {
    const t = await makeBackend(tempDir());
    await expect(t.backend.updateSettings({ branchPrefix: "bad prefix/" })).rejects.toThrow(/branch name/);
    expect(t.backend.getSettings().branchPrefix).toBe("test/");
  });

  it("starts new threads on Opus 5.5, including when an old \"Claude Code default\" setting is stored", async () => {
    const t = await makeProject();
    expect(t.backend.getSettings().defaultModel).toBe("claude-opus-5-5");
    t.store.setSetting("defaultModel", ""); // what "Claude Code default" saved
    expect(t.backend.getSettings().defaultModel).toBe("claude-opus-5-5");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    expect(thread.model).toBe("claude-opus-5-5");
  });

  it("gives new threads the default reasoning effort unless they pick one", async () => {
    const t = await makeProject();
    expect(t.backend.getSettings().defaultEffort).toBe("medium");
    const plain = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    expect(plain.effort).toBe("medium");
    await t.backend.updateSettings({ defaultEffort: "high" });
    expect((await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" })).effort).toBe("high");
    const picked = await t.backend.createThread({ projectId: t.project.id, prompt: "hey", workspace: "local", effort: "low" });
    expect(picked.effort).toBe("low");
    await waitFor(() => t.runnerThreads.some((r) => r.id === picked.id), "the session to start");
    expect(t.runnerThreads.find((r) => r.id === picked.id)!.effort).toBe("low");
  });
});

describe("reasoning effort", () => {
  it("changes a live session's effort mid-thread, and a later session starts with it", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    expect(t.runners[0].effort).toBe("medium");

    await t.backend.setEffort(thread.id, "xhigh");
    expect(t.runners[0].effort).toBe("xhigh");
    expect(t.thread(thread.id)!.effort).toBe("xhigh");

    // After a restart there's no session; a change then is kept, and the resumed session starts with it.
    t.backend.shutdown();
    const restarted = new Backend(t.store, () => {}, (th, hooks) => {
      t.runnerThreads.push(th);
      return new FakeRunner(th, hooks, { timeScale: 0.02 });
    });
    expect(t.thread(thread.id)!.effort).toBe("xhigh");
    await restarted.setEffort(thread.id, "low");
    restarted.sendMessage(thread.id, "again");
    expect(t.runnerThreads.at(-1)!.effort).toBe("low");
    restarted.shutdown();
  });

  it("keeps the thread's level when the live session refuses a change", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    t.runners[0].setEffort = async () => {
      throw new Error("refused");
    };
    await expect(t.backend.setEffort(thread.id, "max")).rejects.toThrow(/refused/);
    expect(t.thread(thread.id)!.effort).toBe("medium");
  });
});

describe("sidebar order", () => {
  it("puts new projects last and new threads first, and keeps a manual order", async () => {
    const t = await makeProject();
    const second = await t.backend.addProject(makeRepo(join(t.dir, "second")));
    const third = await t.backend.addProject(makeRepo(join(t.dir, "third")));
    expect(t.backend.listProjects().map((p) => p.id)).toEqual([t.project.id, second.id, third.id]);

    t.backend.reorderProjects([third.id, t.project.id, second.id]);
    expect(t.backend.listProjects().map((p) => p.id)).toEqual([third.id, t.project.id, second.id]);
    expect(t.events.at(-1)).toEqual({ type: "projects-changed" });

    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "local" });
    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "b", workspace: "local" });
    const c = await t.backend.createThread({ projectId: t.project.id, prompt: "c", workspace: "local" });
    const other = await t.backend.createThread({ projectId: second.id, prompt: "other", workspace: "local" });
    const ids = () => t.backend.listThreads(t.project.id).map((th) => th.id);
    expect(ids()).toEqual([c.id, b.id, a.id]);
    await waitFor(() => [a, b, c, other].every((th) => t.statusOf(th.id) === "idle"), "the first turns");

    // A thread from another project, or one that doesn't exist, is ignored.
    t.backend.reorderThreads(t.project.id, [a.id, other.id, "missing", c.id]);
    expect(ids()).toEqual([a.id, c.id, b.id]);
    expect(t.thread(other.id)!.projectId).toBe(second.id);

    // Activity doesn't move a thread, and a new one still goes on top.
    const before = t.thread(b.id)!.updatedAt;
    t.backend.sendMessage(b.id, "again");
    await waitFor(() => t.thread(b.id)!.updatedAt > before && t.statusOf(b.id) === "idle", "the second turn");
    expect(ids()).toEqual([a.id, c.id, b.id]);
    const d = await t.backend.createThread({ projectId: t.project.id, prompt: "d", workspace: "local" });
    expect(ids()).toEqual([d.id, a.id, c.id, b.id]);
  });

  it("starts a migrated database from the old order: projects by name, threads by last update", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 3)) old.exec(m);
    old.exec("PRAGMA user_version = 3");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('b', 'Beta', '/b', 0), ('a', 'alpha', '/a', 1)");
    const insert = old.prepare(
      "INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES (?, ?, 't', 'idle', '/tmp', 'default', 0, ?)",
    );
    insert.run("old", "a", 10);
    insert.run("new", "a", 30);
    insert.run("mid", "a", 20);
    insert.run("only", "b", 5);
    old.close();

    const store = new Store(file);
    expect(store.listProjects().map((p) => p.id)).toEqual(["a", "b"]);
    expect(store.listThreads("a").map((th) => th.id)).toEqual(["new", "mid", "old"]);
    expect(store.listThreads("b").map((th) => th.id)).toEqual(["only"]);
  });
});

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

  it("goes by the current delay setting, and does nothing while cleanup is off", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    await t.backend.settleThread(thread.id);
    t.advance(2 * 3_600_000);

    await t.backend.updateSettings({ cleanUpSettled: false, cleanUpSettledAfterHours: 1 });
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeDefined();

    await t.backend.updateSettings({ cleanUpSettled: true });
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("rejects a cleanup delay that isn't a positive number of hours", async () => {
    const t = await settlingProject();
    await expect(t.backend.updateSettings({ cleanUpSettledAfterHours: 0 })).rejects.toThrow(/positive/);
    await expect(t.backend.updateSettings({ cleanUpSettledAfterHours: "3" as unknown as number })).rejects.toThrow(/positive/);
    expect(t.backend.getSettings().cleanUpSettledAfterHours).toBe(72);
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

  it("settling while a name is being generated cancels it", async () => {
    const t = await settlingProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello there", workspace: "local" });
    await waitFor(() => t.backend.titlingThreads().includes(thread.id), "the name to start generating");
    await t.backend.settleThread(thread.id);
    expect(t.backend.titlingThreads()).toEqual([]);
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
    void t.backend.updateSettings({ cleanUpSettled: false });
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
