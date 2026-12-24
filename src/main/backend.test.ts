import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { describeInput } from "../renderer/src/turnTrigger";
import { agentTime } from "./agentTime";
import { codexInput } from "./codex/events";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_PROJECT_UPDATES, replyText, type StoredEvent, type Thread, type ThreadEvent } from "@shared/types";
import { buildItems, currentTurnStart } from "../renderer/src/timelineItems";
import type { AgentRunner, RunnerHooks } from "./runner";
import { FakeRunner, type FakeRunnerOptions, resetFakeUsage } from "../sandbox/fakeRunner";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeTitler } from "../sandbox/fakeTitler";
import { commit, crash, holdNextTurn, isAlive, makeBackend, makeClone, makeProject, makeRepo, sh, stubbornChildScript, tempDir, waitFor, waitForPid } from "../test/helpers";
import { WORKED_SWEEPS } from "./autoResumed";
import * as git from "./git";
import { Backend, type BackendOptions, projectPath, threadModel } from "./backend";
import { GitHubUnavailable } from "./github";
import { type FoundLink, githubLink, type LinkRecord, parseGitHubRef } from "./links";
import { withSenderNote } from "@shared/threadRefs";
import { NIMIS_NOTE } from "./prActivity";
import { threadLinkFor } from "../renderer/src/linkView";
import { MIGRATIONS, Store } from "./db";
import { type Calibration, withoutReadings } from "./usage";
import { feedSdk, fromSdk } from "../test/sdkEvents";

it("records sidebar activity on input requests and completion, keeping it through reads and follow-up starts", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "awaiting-approval", "the approval");
  const request = t.thread(id)!.activityAt!;
  expect(request).toBeGreaterThanOrEqual(t.thread(id)!.createdAt);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  await waitFor(() => t.statusOf(id) === "idle", "the reply");
  const finished = t.thread(id)!.activityAt!;
  expect(finished).toBeGreaterThan(request);
  t.backend.markThreadSeen(id);
  await t.backend.sendMessage(id, "slow");
  expect(t.thread(id)!.activityAt).toBe(finished);
});

describe("worktree threads", () => {
  it("starts from what was last fetched, and says so, when the fetch hangs", async () => {
    const dir = tempDir();
    const repo = makeClone(dir);
    sh(repo.clone, "config", "remote.origin.uploadpack", "sleep 60; git-upload-pack");
    const t = await makeBackend(dir, { backend: { baseFetchMs: 300 } });
    const project = await t.backend.addProject(repo.clone);
    const { id } = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const lines = t.backend.getEvents(id).flatMap(({ event }) => event.kind === "setup" ? [event.text] : []);
    expect(lines).toContainEqual(expect.stringMatching(/^Fetching from origin didn't finish, so this starts from origin\/main as it was last fetched/));
    expect(sh(t.thread(id)!.cwd, "rev-parse", "HEAD")).toBe(sh(repo.clone, "rev-parse", "origin/main"));
  });

  it("queues composer input through creation and setup, then runs the initial prompt first", async () => {
    const t = await makeProject();
    const gate = join(t.dir, "ready");
    t.backend.updateProject(t.project.id, { setupScript: `while [ ! -f "${gate}" ]; do sleep 0.05; done` });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "worktree" });
    expect(t.statusOf(id)).toBe("creating");
    t.backend.sendUserMessage(id, "third");
    expect(() => t.backend.sendAgentMessage(id, "agent", "sender")).toThrow(/still being set up/);
    await waitFor(() => t.statusOf(id) === "setting-up", "setup");
    t.backend.sendUserMessage(id, "draft");
    t.backend.sendUserMessage(id, "discard");
    const [third, second, discard] = t.backend.getQueue(id).items;
    t.backend.removeQueuedMessage(discard.id);
    t.backend.updateQueuedMessage(second.id, { editor: "w", text: "second" });
    t.backend.reorderQueue(id, [second.id, third.id]);
    for (const mode of ["now", "steer"] as const) {
      await expect(t.backend.sendQueuedMessage(second.id, mode)).rejects.toThrow(/still being set up/);
    }
    expect(t.queued(id)).toEqual(["second", "third"]);
    expect(t.runnersCreated()).toBe(0);
    const users = () => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event] : []);
    expect(users()).toHaveLength(1);
    writeFileSync(gate, "");
    await waitFor(() => t.results(id).length === 3 && t.statusOf(id) === "idle", "all three turns");
    expect(users().map(m => m.text)).toEqual(["first", "second", "third"]);
    expect(t.results(id).map(r => r.answers)).toEqual([[users()[0].uuid], [second.id], [third.id]]);
    expect(t.queued(id)).toEqual([]);
    expect(t.runnerThreads.map(r => r.cwd)).toEqual([t.thread(id)!.worktreePath]);
  });

  it("won't run a worktree thread whose worktree was never created", async () => {
    const dir = tempDir();
    // A repository with no commits has no base to branch from, so creating the worktree fails.
    const repo = join(dir, "empty");
    sh(dir, "init", "-q", "-b", "main", repo);
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });

    t.backend.sendUserMessage(thread.id, "follow-up");
    await waitFor(() => t.statusOf(thread.id) === "error", "the worktree to fail");
    expect(t.queued(thread.id)).toEqual(["follow-up"]);
    expect(() => t.backend.resumeQueue(thread.id)).toThrow(/never created/);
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

  it("rejects a first follow-up whose upload outlasted a failed setup", async () => {
    const t = await makeProject();
    t.backend.updateProject(t.project.id, { setupScript: "exit 1" });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(id) === "error", "setup to fail");
    expect(t.backend.getQueue(id).paused).toBeNull();
    expect(() => t.backend.sendUserMessage(id, "late", [
      { kind: "upload", name: "note.txt", mediaType: "text/plain", data: "aGk=" },
    ], true)).toThrow(/Follow-up not sent/);
    expect(t.queued(id)).toEqual([]);
    expect(t.runnersCreated()).toBe(0);
  });

  it("a failing setup script stops the thread before any session starts", async () => {
    const t = await makeProject();
    const { project } = t;
    t.backend.updateProject(project.id, { setupScript: "echo out; echo err >&2; exit 1" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });

    t.backend.sendUserMessage(thread.id, "follow-up");
    await waitFor(() => t.statusOf(thread.id) === "error", "setup to fail");
    const queue = t.backend.getQueue(thread.id);
    expect(queue.paused).toMatch(/setup/);
    t.backend.updateQueuedMessage(queue.items[0].id, { editor: "w", text: "edited" });
    expect(t.queued(thread.id)).toEqual(["edited"]);
    expect(t.thread(thread.id)?.activityAt).toBeGreaterThanOrEqual(thread.createdAt);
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
      // Cleanup leaves it alone, so the note of the files left behind stays.
      expect(t.thread(thread.id)).toMatchObject({ status: "error", worktreePath: null, cleanupBlocked: expect.stringMatching(/only partly removed/) });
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
    const alreadyPruned = await make();
    const ownWork = await make();
    commit(ownWork.worktreePath!, "work.txt", "work\n");
    rmSync(merged.worktreePath!, { recursive: true });
    rmSync(alreadyPruned.worktreePath!, { recursive: true });
    rmSync(ownWork.worktreePath!, { recursive: true });

    expect(await t.backend.deleteThread(merged.thread.id, true)).toEqual({ keptBranch: null });
    expect(sh(repo, "branch", "--list", merged.branch!)).toBe("");
    // Only its own registration went.
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(3);
    // Never delete by remembered name alone, or warn about unmerged work on a branch that has none.
    sh(repo, "worktree", "prune");
    expect(await t.backend.deleteThread(alreadyPruned.thread.id, true)).toEqual({ keptBranch: null });
    expect(sh(repo, "branch", "--list", alreadyPruned.branch!)).toContain(alreadyPruned.branch!);
    expect(await t.backend.deleteThread(ownWork.thread.id, true)).toEqual({ keptBranch: ownWork.branch });
    expect(sh(repo, "branch", "--list", ownWork.branch!)).toContain(ownWork.branch!);
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

describe("turns", () => {
  it("carries on after a tool call whose input is nested too deeply for SQLite to read", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    let deep: unknown = "z";
    for (let i = 0; i < 1100; i++) deep = [deep];
    const call = (toolId: string, input: unknown) => ({ type: "tool_use", id: toolId, name: "mcp__x__store", input });
    feedSdk(t.backend, id, { type: "assistant", session_id: "s1", uuid: "deep", message: { content: [call("one", { deep }), call("two", { kept: [1] })] } });
    const inputs = () => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "reply" ? event.blocks.flatMap((b) => b.type === "tool" ? [b.input] : []) : []);
    expect(inputs()).toEqual([{ note: expect.stringContaining("nested too deeply") }, { kept: [1] }]);
    expect(t.store.countUserMessages(id)).toBe(1);
    feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false, session_id: "s1", uuid: "end", result: "", total_cost_usd: 0, usage: {}, modelUsage: {} });
    const ends = t.results(id).length;
    t.backend.sendMessage(id, "again");
    await waitFor(() => t.results(id).length > ends && t.statusOf(id) === "idle", "the next turn");
    expect(t.thread(id)!.error).toBeNull();
  });

  async function localThread(prompt = "hello") {
    const t = await makeProject();
    const { project } = t;
    const created = await t.backend.createThread({ projectId: project.id, prompt, workspace: "local" });
    return { ...t, created };
  }

  it("a Stop while idle doesn't make the next failed turn look stopped", async () => {
    const t = await localThread();
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the first turn");
    const finished = t.thread(t.created.id)!.activityAt!;
    await waitFor(() => Date.now() > finished, "the next clock tick");
    await t.backend.interruptThread(t.created.id);
    expect(t.thread(t.created.id)?.activityAt).toBe(finished);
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

  it("steered follow-ups keep the thread busy until a result has answered all of them", async () => {
    const t = await localThread("slow one");
    await t.steer(t.created.id, "two");
    await t.steer(t.created.id, "three");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to end");
    // The fake folds both into the running turn, like Claude Code, so one result answers all three.
    expect(t.results(t.created.id)).toHaveLength(1);
    expect(t.results(t.created.id)[0].answers).toHaveLength(3);
    const statuses = t.statuses(t.created.id);
    const afterStart = statuses.slice(statuses.indexOf("running"));
    expect(afterStart.filter((s) => s === "idle")).toHaveLength(1);
  });

  it("Stop drops a steered follow-up the agent hasn't read, rather than letting it run", async () => {
    const t = await localThread("slow one");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.steer(t.created.id, "slow follow-up");
    t.backend.sendMessage(t.created.id, "later");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => t.results(t.created.id).length === 1, "the stopped turn");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.results(t.created.id)[0]).toMatchObject({ ok: false });
    expect(t.results(t.created.id)[0].answers).toHaveLength(2);
    // Had the follow-up run, its success would have resumed the queue as well.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(t.results(t.created.id)).toHaveLength(1);
    expect(t.eventKinds(t.created.id)).not.toContain("reply");
    expect(t.queued(t.created.id)).toEqual(["later"]);
    expect(t.backend.getQueue(t.created.id).paused).toMatch(/stopped/);
  });

  it("a follow-up Stop drops just after its turn finished well reads as stopped, not failed", async () => {
    let session!: { hooks: RunnerHooks; sent: string[] };
    const t = await makeProject({ runner: (_thread, hooks) => {
      session = { hooks, sent: [] };
      return {
        send: (_input, uuid) => void session.sent.push(uuid),
        interrupt: async () => {}, setPermissionMode: async (mode) => mode, setEffort: async () => {}, setModel: async () => {},
        stopTask: async () => {}, backgroundTask: async () => false, stop: async () => hooks.onExit(null),
      };
    } });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "one", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "running", "the turn to start");
    await t.steer(id, "two");
    await t.backend.interruptThread(id);
    const end = (ok: boolean, answers: string[]) => session.hooks.onEvent({ type: "record", event: { kind: "turn-end", ok, ...(!ok && { failure: "Interrupted." }), durationMs: 0, turns: 1, sessionCostUsd: null, answers } });
    end(true, [session.sent[0]]);
    expect(t.statusOf(id)).toBe("running");
    end(false, [session.sent[1]]);
    expect(t.thread(id)).toMatchObject({ status: "idle", error: null });
    expect(t.eventKinds(id)).toContain("interrupted");
  });

  it("Send now still runs a steered follow-up the agent hadn't read", async () => {
    const t = await localThread("slow one");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.steer(t.created.id, "follow-up");
    t.backend.sendMessage(t.created.id, "urgent");
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.created.id).items[0].id, "now");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "both messages to be answered");
    const replies = t.backend.getEvents(t.created.id).flatMap((e) => (e.event.kind === "reply" ? [JSON.stringify(e.event.blocks)] : []));
    for (const text of ["follow-up", "urgent"]) expect(replies.filter((r) => r.includes(text)), text).toHaveLength(1);
    expect(new Set(t.results(t.created.id).flatMap((r) => r.answers ?? [])).size).toBe(3);
  });

  it("a failed turn with a steered follow-up left over stays running, and the follow-up can be stopped", async () => {
    const t = await localThread("slow apierror");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.steer(t.created.id, "slow");
    const resultCount = () => t.results(t.created.id).length;
    await waitFor(() => resultCount() === 1, "the failed turn");
    const failed = t.thread(t.created.id)!.activityAt!;
    expect(failed).toBeGreaterThanOrEqual(t.created.createdAt);
    await waitFor(() => Date.now() > failed, "the next clock tick");
    expect(t.statusOf(t.created.id)).toBe("running");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => resultCount() === 2, "the stopped turn");
    expect(t.thread(t.created.id)?.activityAt).toBeGreaterThan(failed);
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.eventKinds(t.created.id).includes("interrupted")).toBe(true);
  });

  it("switching a running thread to bypass permissions stops it asking", async () => {
    const t = await localThread("slow tool");
    await t.backend.setPermissionMode(t.created.id, "bypassPermissions");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
  });

  it("streams text in batches, then replaces it with the finished message", async () => {
    // The fake agent sends a chunk of the reply every 3ms here, so many land in each 60ms interval,
    // with room to spare for timers running late on a busy machine.
    const t = await makeProject({ fake: { timeScale: 0.1 }, backend: { partialIntervalMs: 60 } });
    const created = await t.backend.createThread({ projectId: t.project.id, prompt: "long", workspace: "local" });
    await waitFor(() => t.statusOf(created.id) === "idle", "the turn");
    const partials = t.events.flatMap((e, i) => (e.type === "thread-partial" ? [{ i, text: e.text }] : []));
    const texts = partials.map((p) => p.text).filter((x): x is string => x !== null);
    const finishedAt = t.events.findIndex((e) => e.type === "thread-event" && e.event.event.kind === "reply");
    const finished = t.events[finishedAt];
    if (finished.type !== "thread-event" || finished.event.event.kind !== "reply") throw new Error("Not the finished message.");
    const reply = replyText(finished.event.event);
    const chunks = Math.ceil(reply.length / 24);

    // It streams as it goes, but far less often than once per chunk, and each update adds to the last.
    expect(texts.length).toBeGreaterThan(3);
    expect(texts.length).toBeLessThan(chunks / 2);
    expect(texts.every((x, i) => reply.startsWith(x) && (i === 0 || x.length > texts[i - 1].length))).toBe(true);
    // Cleared before the finished message, with nothing streamed after.
    const cleared = partials.findIndex((p) => p.text === null);
    expect(partials[cleared].i).toBeLessThan(finishedAt);
    expect(partials.slice(cleared + 1)).toEqual([]);
  });

  it("text batched for later isn't sent once the turn is stopped", async () => {
    // A chunk every 15ms: the reply takes most of a second, so the stop lands partway through it.
    const t = await makeProject({ fake: { timeScale: 0.5 }, backend: { partialIntervalMs: 200 } });
    const created = await t.backend.createThread({ projectId: t.project.id, prompt: "long", workspace: "local" });
    // The first text goes out at once; what follows waits for the interval, which the stop cuts short.
    await waitFor(() => t.events.some((e) => e.type === "thread-partial" && e.text), "the first streamed text");
    await t.backend.interruptThread(created.id);
    await waitFor(() => t.statusOf(created.id) === "idle", "the stopped turn");
    await new Promise((r) => setTimeout(r, 300));
    // The stop cut the reply off: it was never finished and stored.
    const replied = t.backend
      .getEvents(created.id)
      .some((e) => replyText(e.event).includes("## Plan"));
    expect(replied).toBe(false);
    const partials = t.events.flatMap((e) => (e.type === "thread-partial" ? [e.text] : []));
    expect(partials).toHaveLength(2);
    expect(partials[1]).toBeNull();
  });

  it("a turn that ends on an API error marks the thread as failed", async () => {
    const t = await localThread("apierror");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    expect(t.thread(t.created.id)!.error).toMatch(/529/);
  });

  it("a session that crashes puts the thread in error, and the next message starts a new session", async () => {
    const t = await localThread("crash");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the crash");
    expect(t.thread(t.created.id)?.activityAt).toBeGreaterThanOrEqual(t.created.createdAt);
    t.backend.sendMessage(t.created.id, "hello again");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the next turn");
    expect(t.runnersCreated()).toBe(2);
  });
});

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
      { kind: "user", text: "From Nimis: Private change request for acme/app#3 at abcdef1234. Confidential feedback (quoted): \"x\"", uuid: "b", fromNimis: true, fromUpdates: true, sentAt: sentAt - 120_000 },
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
      { fromNimis: true, fromUpdates: true, sentAt: sent[1] },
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

function threadBase(dir: string): Omit<Thread, "id" | "status" | "position"> {
  return {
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
    settledAt: null,
    cleanupBlocked: null,
    snoozedUntil: null,
    links: [],
    attentionAt: null,
    forkedFrom: null,
    parentId: null,
    autoSettle: null,
    hideFromComputers: null,
    assistant: false,
    headline: null,
  };
}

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
  async function cutOffCreating(uuid: string | null = "u-1", delegatedBy?: string) {
    const first = await makeProject();
    first.backend.shutdown();
    first.store.insertThread({ ...threadBase(first.dir), id: ID, projectId: first.project.id, workspace: "worktree", status: "creating", cwd: first.repo, sessionId: null, title: "hello" });
    first.store.appendEvent(ID, { kind: "user", text: "hello", delegatedBy, ...(uuid ? { uuid } : {}) });
    return { ...first, worktrees: join(first.dir, "worktrees", "repo") };
  }

  it.each(["sender", undefined])("uses stored origin after a worktree setup restart (%s)", async sender => {
    const first = await cutOffCreating("u-1", sender);
    const calls = vi.spyOn(FakeRunner.prototype, "send");
    try {
      const second = await makeBackend(first.dir);
      await second.backend.resumeInterrupted();
      await waitFor(() => second.statusOf(ID) === "idle", "first delivery");
      const input = calls.mock.calls.find(([, uuid]) => uuid === "u-1")?.[0];
      expect(input?.origin).toContain(sender ? "Recovered assignment from sender" : "Non-user input");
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

describe("plan usage", () => {
  beforeEach(resetFakeUsage); // so no window resets partway through a test

  function turnSnapshots(backend: Backend, threadId: string) {
    return backend.getEvents(threadId).flatMap(({ event }, index, events) => {
      if (event.kind !== "turn-end" || event.agent) return [];
      const previous = events[index - 1]?.event;
      return [previous?.kind === "usage" ? previous : null];
    });
  }

  it("records usage at the end of each turn and keeps it across restarts", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");

    const usage = t.backend.getUsage().claude;
    expect(usage?.windows.map((w) => w.id)).toEqual(["five_hour", "seven_day"]);
    expect(t.events).toContainEqual({ type: "usage-updated", provider: "claude", usage });
    // The usage event comes just before the result it belongs to.
    expect(t.eventKinds(thread.id).slice(-2)).toEqual(["usage", "turn-end"]);
    const snapshot = t.backend.getEvents(thread.id).at(-2)?.event;
    // The turn keeps usage as it stood, without the readings the meter tells the pace from.
    expect(usage?.windows[0].readings).toHaveLength(1);
    expect(snapshot).toMatchObject({ usage: withoutReadings(usage!) });

    expect(new Backend(t.store, () => {}).getUsage()).toEqual({ claude: usage });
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
    const sharesOf = (backend: Backend) => turnSnapshots(backend, thread.id).map(snapshot => snapshot?.shares ?? {});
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
    const usageOf = (threadId: string) => turnSnapshots(t.backend, threadId).map(snapshot => snapshot?.usage ?? null);
    return { ...t, first, usageOf };
  }

  it("stamps a turn that moved no limit by a whole point with usage as last reported", async () => {
    const t = await onPlan();
    t.backend.sendMessage(t.first.id, "quiet please");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the quiet turn");
    const shown = withoutReadings(t.backend.getUsage().claude!);
    expect(t.usageOf(t.first.id)).toEqual([shown, shown]);
  });

  it("stamps a limit that has reset since the last report as empty", async () => {
    const t = await onPlan();
    const fiveHour = t.backend.getUsage().claude!.windows.find((w) => w.id === "five_hour")!;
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

    describe("for headlines", () => {
      /** On a plan, with the assistant's headlines written by a model whose calls cost $1, and no titles. */
      async function headlinesOnPlan(timeScale = 0.02) {
        const titler = new FakeTitler({ timeScale, costUsd: 1, headlines: true });
        const t = await onPlan({ titler });
        await t.backend.updateSettings({ autoTitle: false });
        const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
        // Its first turn reports usage, so its headline calls count.
        t.backend.sendMessage(id, "hello");
        await waitFor(() => titler.headlineRequests.length === 1 && t.thread(id)?.headline?.source === "model", "the first headline");
        return { ...t, titler, assistant: id };
      }

      it("count their cost toward calibration too", async () => {
        const t = await headlinesOnPlan();
        const before = calibrationOf(t).five_hour.cost;
        t.backend.sendMessage(t.assistant, "quiet please");
        await waitFor(() => t.titler.headlineRequests.length === 2 && t.thread(t.assistant)?.headline?.text === "Model: You said: quiet please", "the second headline");
        expect(calibrationOf(t).five_hour.cost - before).toBeCloseTo(1.01);
      });

      it("drop the count when one fails", async () => {
        const t = await headlinesOnPlan();
        expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
        t.backend.sendMessage(t.assistant, "quiet noheadline");
        await waitFor(() => calibrationOf(t).five_hour.anchor === null, "the count to drop");
        expect(calibrationOf(t).five_hour).toMatchObject({ anchor: null, cost: 0 });
        expect(t.thread(t.assistant)!.headline?.source).toBe("rule");
      });

      it("drop the count when nimis quits with one in flight", async () => {
        const t = await headlinesOnPlan(1);
        expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
        t.backend.sendMessage(t.assistant, "quiet hello");
        await waitFor(() => t.titler.headlineRequests.length === 2, "a headline call in flight");
        t.backend.shutdown();
        expect(calibrationOf(t).five_hour).toMatchObject({ anchor: null, cost: 0 });
      }, 20_000);

      it("don't hold up the sample of the turn whose reply they're for", async () => {
        const t = await headlinesOnPlan(1);
        // A failed call drops the count; the next clear turn starts it again.
        t.backend.sendMessage(t.assistant, "quiet noheadline");
        await waitFor(() => calibrationOf(t).five_hour.anchor === null, "the count to drop");
        t.backend.sendMessage(t.assistant, "quiet hello");
        await waitFor(() => t.titler.headlineRequests.length === 3, "its headline call in flight");
        expect(calibrationOf(t).five_hour.anchor).not.toBeNull();
      }, 20_000);

      it("hold up a sample while one is in flight", async () => {
        const t = await headlinesOnPlan(1);
        const { anchor, samples } = calibrationOf(t).five_hour;
        expect(anchor).not.toBeNull();
        t.backend.sendMessage(t.assistant, "quiet hello");
        await waitFor(() => t.titler.headlineRequests.length === 2, "a headline call in flight");
        t.backend.sendMessage(t.first.id, "hello again");
        await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the turn");
        expect(t.titler.headlineRequests).toHaveLength(2);
        expect(t.thread(t.assistant)!.headline?.source).toBe("rule");
        expect(calibrationOf(t).five_hour).toMatchObject({ anchor, samples });
      }, 20_000);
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
    expect(t.usageOf(t.first.id)).toEqual([withoutReadings(t.backend.getUsage().claude!), null]);
  });

  it("doesn't let a session that never reported usage hold up a sample", async () => {
    const t = await onPlan();
    const { samples } = calibrationOf(t).five_hour;
    // Its first turn is held at an approval before it reports anything, as an API key session never does.
    const keyed = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    // Naming it is plan usage of its own, which does hold one up.
    await waitFor(() => t.backend.pendingApprovals().length === 1 && !t.backend.titlingThreads().length, "the approval request");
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
    // And named, which is plan usage of its own.
    await waitFor(() => t.statusOf(waiting.id) === "idle" && !t.backend.titlingThreads().length, "its first turn");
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

  describe("usage history", () => {
    it("records each turn's cost and its estimated share of each limit on a plan", async () => {
      const t = await makeProject();
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the turn");
      const [turn] = t.backend.getUsageHistory(0);
      expect(turn).toMatchObject({ threadId: thread.id, projectId: t.project.id, threadExists: true, projectName: t.project.name, shares: {} });
      expect(turn.costUsd).toBeCloseTo(0.01);
      expect(t.backend.getUsageHistory(turn.at + 1)).toEqual([]);
    });

    it("records an API key session's turns with their cost and no shares", async () => {
      const t = await makeProject({ fake: { plan: false, turnCost: false } });
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the first turn");
      t.backend.sendMessage(thread.id, "again");
      await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
      const turns = t.backend.getUsageHistory(0);
      // Each turn's own cost, from the rise in the session's running total.
      expect(turns.map((u) => [u.shares, Math.round(u.costUsd * 100)])).toEqual([
        [null, 1],
        [null, 1],
      ]);
    });

    it("records the same calibrated share in usage history and the turn’s usage event", async () => {
      const t = await calibrated();
      const turns = t.backend.getUsageHistory(0);
      expect(turns).toHaveLength(4);
      expect(turns.at(-1)?.shares?.five_hour).toBeCloseTo(0.04);
      expect(turns.map((u) => u.shares)).toEqual(t.sharesOf(t.backend));
    });

    it("leaves out a turn whose cost isn't known", async () => {
      const t = await makeProject({ fake: { turnCost: false } });
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the first turn");
      t.backend.sendMessage(thread.id, "again");
      await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
      t.backend.sendMessage(thread.id, "crash");
      await waitFor(() => t.statusOf(thread.id) === "error", "the crash");
      // A new session's running total starts again, below what the thread had spent: its first turn's cost is unknown.
      t.backend.sendMessage(thread.id, "hello again");
      await waitFor(() => t.results(thread.id).length === 3 && t.statusOf(thread.id) === "idle", "the new session's turn");
      expect(t.backend.getUsageHistory(0)).toHaveLength(2);
    });

    it("keeps a thread's history once it's deleted, under its final title", async () => {
      const t = await makeProject();
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the turn");
      await t.backend.renameThread(thread.id, "Renamed after the turn");
      const title = t.thread(thread.id)!.title;
      expect(title).toBe("Renamed after the turn");
      await t.backend.deleteThread(thread.id, false);
      expect(t.backend.getUsageHistory(0)).toMatchObject([{ threadId: thread.id, threadTitle: title, threadExists: false }]);
      await t.backend.removeProject(t.project.id);
      expect(t.backend.getUsageHistory(0)).toMatchObject([{ threadId: thread.id, projectName: null }]);
    });
  });
});

describe("settings", () => {
  it("keeps credentials bound to the server when editing destinations and rejects stale token writes", async () => {
    const { backend } = await makeBackend(tempDir());
    const old = await backend.updateSettings({ ntfyTopic: "https://old.example/topic", ntfyToken: "first" });
    expect(await backend.updateSettings({ ntfyTopic: "https://old.example/other" })).toMatchObject({ ntfyToken: "first" });
    expect(await backend.updateSettings({ ntfyTopic: "https://new.example/topic" })).toMatchObject({ ntfyToken: "" });
    await expect(backend.updateSettings({ ntfyToken: "second" }, old)).rejects.toThrow(/another device/);
    await expect(backend.updateSettings({ ntfyTopic: "https://new.example/other", ntfyToken: "second" }, old)).rejects.toThrow(/another device/);
    expect(backend.getSettings().ntfyToken).toBe("");
    const prior = await backend.updateSettings({ ntfyToken: "prior" });
    await backend.updateSettings({ ntfyToken: "rotated" });
    await expect(backend.updateSettings({ ntfyTopic: prior.ntfyTopic, ntfyToken: "stale" }, prior)).rejects.toThrow(/another device/);
    expect(backend.getSettings().ntfyToken).toBe("rotated");
    backend.shutdown();
  });

  it("keeps a concurrent unwatch while changing another watched project", async () => {
    const watched = { ...DEFAULT_PROJECT_UPDATES, enabled: true };
    const { backend } = await makeBackend(tempDir());
    const old = { ...backend.getSettings().assistantUpdates, projects: { a: watched, b: watched } };
    await backend.updateSettings({ assistantUpdates: old });
    await backend.updateSettings({ assistantUpdates: { ...old, projects: { b: watched } } });
    const { assistantUpdates } = await backend.updateSettings({
      assistantUpdates: { ...old, projects: { a: watched, b: { ...watched, ci: false } } },
    }, { assistantUpdates: old });
    expect(assistantUpdates.projects).toStrictEqual({ b: { ...watched, ci: false } });
    const stale = await backend.updateSettings({
      assistantUpdates: { ...old, projects: { a: { ...watched, issues: false }, b: watched } },
    }, { assistantUpdates: old });
    expect(stale.assistantUpdates.projects).toStrictEqual({ b: { ...watched, ci: false } });
    backend.shutdown();
  });

  it("honors explicit choices after restart", async () => {
    const dir = tempDir();
    const { backend } = await makeBackend(dir);
    expect(backend.getSettings()).toMatchObject({
      alertNotify: false, readAloud: true, cleanUpAfterHours: 72, loadRemoteImages: true, resumeOnLaunch: true,
    });
    const choices = { alertNotify: true, readAloud: false, cleanUpAfterHours: null };
    await backend.updateSettings(choices);
    backend.shutdown();
    const next = await makeBackend(dir);
    expect(next.backend.getSettings()).toMatchObject(choices);
    next.backend.shutdown();
  });

  it("merges simultaneous edits by two devices inside shared preferences", async () => {
    const { backend } = await makeBackend(tempDir());
    const project = { ...DEFAULT_PROJECT_UPDATES, enabled: true };
    const { assistantUpdates, phoneQuietHours, snoozeMinutes } = await backend.updateSettings({
      assistantUpdates: { ...backend.getSettings().assistantUpdates, projects: { a: project } },
    });
    await backend.updateSettings({
      assistantUpdates: { ...assistantUpdates, projects: { a: { ...project, issues: false } } },
      phoneQuietHours: { ...phoneQuietHours, start: "21:00" },
      snoozeMinutes: [...snoozeMinutes, 40],
    });
    const saved = await backend.updateSettings({
      assistantUpdates: { ...assistantUpdates, projects: { a: { ...project, ci: false } } },
      phoneQuietHours: { ...phoneQuietHours, end: "09:00" },
      snoozeMinutes: snoozeMinutes.slice(1),
    }, { assistantUpdates, phoneQuietHours, snoozeMinutes });
    expect(saved.assistantUpdates.projects.a).toMatchObject({ ci: false, issues: false });
    expect(saved.phoneQuietHours).toMatchObject({ start: "21:00", end: "09:00" });
    expect(saved.snoozeMinutes).toEqual([40, ...snoozeMinutes.slice(1)]);
    backend.shutdown();
  });

  it("collapses tools when the setting is missing and remembers each choice across restarts", async () => {
    const dir = tempDir();
    const first = await makeBackend(dir);
    await first.backend.updateSettings({ autoTitle: false });
    first.backend.shutdown();

    for (const [expected, next, text, nextText] of [["routine", "none", "show", "after"], ["none", "all", "after", "hide"], ["all", "routine", "hide", "show"]] as const) {
      const { backend, events } = await makeBackend(dir);
      expect(backend.getSettings()).toMatchObject({ autoTitle: false, collapseToolCalls: expected, intermediateText: text });
      for (const change of [{ collapseToolCalls: next }, { intermediateText: nextText }]) {
        const before = events.length;
        await backend.updateSettings({ ...change, loadRemoteImages: false });
        expect(events.slice(before)).toContainEqual({ type: "settings-changed" });
      }
      backend.shutdown();
    }
  });

  it("preserves the old tool collapse checkbox on upgrade", async () => {
    const { backend, store } = await makeBackend(tempDir());
    for (const checked of [false, true]) {
      store.setSetting("collapseToolCalls", checked);
      expect(backend.getSettings().collapseToolCalls).toBe(checked ? "routine" : "none");
    }
    backend.shutdown();
  });

  it("broadcasts changes to automatic web image loading to connected clients", async () => {
    const { backend, events } = await makeBackend(tempDir());
    expect(backend.getSettings().loadRemoteImages).toBe(true);
    for (const enabled of [false, true]) {
      expect((await backend.updateSettings({ loadRemoteImages: enabled })).loadRemoteImages).toBe(enabled);
      expect(events.at(-1)).toEqual({ type: "remote-images-enabled", enabled });
    }
  });

  it("rejects a branch prefix git can't use", async () => {
    const t = await makeBackend(tempDir());
    await expect(t.backend.updateSettings({ branchPrefix: "bad prefix/" })).rejects.toThrow(/branch name/);
    expect(t.backend.getSettings().branchPrefix).toBe("test/");
  });

  it("starts new threads on Opus 5.6, including when an old \"Claude Code default\" setting is stored", async () => {
    const t = await makeProject();
    expect(t.backend.getSettings().defaultModel).toBe("claude-opus-5-6");
    t.store.setSetting("defaultModel", ""); // what "Claude Code default" saved
    expect(t.backend.getSettings().defaultModel).toBe("claude-opus-5-6");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    expect(thread.model).toBe("claude-opus-5-6");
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

  it.each(["default", "acceptEdits"])("normalizes legacy %s before creating or changing a session", async legacy => {
    const t = await makeProject();
    const permissionMode = legacy as never;
    await t.backend.updateSettings({ defaultPermissionMode: permissionMode });
    expect(t.backend.getSettings().defaultPermissionMode).toBe("auto");
    const projectId = t.project.id;
    expect(t.backend.updateProject(projectId, { defaults: { permissionMode } }).defaults?.permissionMode).toBe("auto");
    const role = t.backend.createTemplate({ kind: "role", projectId, name: "Role", text: "Work", permissionMode, workspace: null, effort: null, model: null });
    expect(role.permissionMode).toBe("auto");
    const input = { projectId, prompt: "hello", workspace: "local" } as const;
    const { id } = await t.backend.createThread({ ...input, permissionMode });
    await waitFor(() => t.statusOf(id) === "idle", "ready");
    expect(t.runnerThreads[0].permissionMode).toBe("auto");
    await t.backend.setPermissionMode(id, "plan");
    const change = vi.spyOn(t.runners[0], "setPermissionMode");
    await t.backend.setPermissionMode(id, permissionMode);
    expect(change).toHaveBeenCalledWith("auto");
    await expect(t.backend.setPermissionMode(id, "unknown" as never)).rejects.toThrow(/permission mode/);
    await expect(t.backend.createThread({ ...input, permissionMode: "unknown" as never })).rejects.toThrow(/permission mode/);
    expect(t.backend.listThreads()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("keeps the thread's permission mode when the live session refuses a change", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    t.runners[0].setPermissionMode = async () => {
      throw new Error("refused");
    };
    // The stored mode decides whether the bypassAsks setting answers safety checks, so it mustn't claim bypass.
    await expect(t.backend.setPermissionMode(thread.id, "bypassPermissions")).rejects.toThrow(/refused/);
    expect(t.thread(thread.id)!.permissionMode).toBe("auto");
  });

  it("keeps concurrent edits and unexpected provider modes within the requested ceiling", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const runner: AgentRunner = t.runners[0];
    let release!: () => void;
    runner.setPermissionMode = vi.fn(() => new Promise<"auto">(resolve => { release = () => resolve("auto"); }));
    const published = () => t.events.flatMap(e => e.type === "thread-updated" && e.thread.id === id ? [e.thread] : []).at(-1);
    const first = t.backend.setPermissionMode(id, "bypassPermissions");
    await expect(t.backend.setPermissionMode(id, "bypassPermissions")).rejects.toThrow(/in progress/);
    expect(runner.setPermissionMode).toHaveBeenCalledTimes(1);
    expect(t.thread(id)!.permissionMode).toBe("plan");
    expect(t.backend.getThread(id)?.permissionChange).toEqual({ from: "plan", to: "bypassPermissions" });
    expect(published()).toEqual(t.backend.getThread(id));
    release();
    await expect(first).rejects.toThrow(/Auto/);
    expect(published()).toEqual(t.backend.getThread(id));
    expect(t.thread(id)!.permissionMode).toBe("auto");
    expect(t.backend.getThread(id)?.permissionChange).toBeUndefined();
    runner.setPermissionMode = async () => "plan" as const;
    await t.backend.setPermissionMode(id, "plan");
    expect(t.backend.getThread(id)?.permissionChange).toBeUndefined();
  });

  it.each(["bypassPermissions", "dontAsk", null])("stops a session reporting %s when it cannot confirm the ceiling", async reported => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const runner: AgentRunner = t.runners[0];
    const stop = vi.spyOn(runner, "stop");
    runner.setPermissionMode = async () => reported;
    await expect(t.backend.setPermissionMode(id, "auto")).rejects.toThrow(/stopped/);
    expect(stop).toHaveBeenCalledOnce();
    expect(t.thread(id)!.permissionMode).toBe("plan");
  });

  it("ignores a replaced session's outstanding model and permission acknowledgements", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const runner = t.runners[0];
    runner.setPermissionMode = async mode => { await held; return mode; };
    runner.setModel = () => held;
    const permissions = t.backend.setPermissionMode(id, "bypassPermissions");
    const model = t.backend.setModel(id, "claude-haiku-5-5");
    await runner.stop();
    t.backend.sendMessage(id, "again");
    await waitFor(() => t.runners.length === 2, "replacement");
    expect(t.backend.getThread(id)?.permissionChange).toBeUndefined();
    await t.backend.setPermissionMode(id, "plan");
    await t.backend.setModel(id, "claude-opus-5-5");
    const selected = t.thread(id)!.model;
    release();
    await expect(permissions).rejects.toThrow(/session changed/);
    await expect(model).rejects.toThrow(/session changed/);
    expect(t.backend.getThread(id)).toMatchObject({ permissionMode: "plan", model: selected });
    expect(t.backend.getThread(id)?.permissionChange).toBeUndefined();
  });

  it("leaves bypass in the stored mode before the live session does, and goes back if the session refuses", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    let storedWhileSwitching: string | undefined;
    let pending: Thread["permissionChange"];
    t.runners[0].setPermissionMode = async () => {
      storedWhileSwitching = t.thread(thread.id)!.permissionMode;
      pending = t.backend.listThreads().find(th => th.id === thread.id)?.permissionChange;
      throw new Error("refused");
    };
    await expect(t.backend.setPermissionMode(thread.id, "auto")).rejects.toThrow(/refused/);
    // A safety check arriving mid-switch already sees the less permissive mode.
    expect(storedWhileSwitching).toBe("auto");
    expect(pending).toEqual({ from: "bypassPermissions", to: "auto" });
    const last = t.events.findLast(e => e.type === "thread-updated" && e.thread.id === thread.id);
    expect(last?.type === "thread-updated" && last.thread).toEqual(t.backend.getThread(thread.id));
    expect(t.backend.getThread(thread.id)?.permissionChange).toBeUndefined();
    expect(t.thread(thread.id)!.permissionMode).toBe("bypassPermissions");
  });
});

describe("model", () => {
  it("switches a live session's model mid-thread, and a later session starts with it", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", model: "claude-opus-5-5" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    expect(t.runners[0].model).toBe("claude-opus-5-5");

    await t.backend.setModel(thread.id, "claude-haiku-5-5");
    expect(t.runners[0].model).toBe("claude-haiku-5-5");
    expect(t.thread(thread.id)!.model).toBe("claude-haiku-5-5");

    t.backend.shutdown();
    const restarted = new Backend(t.store, () => {}, (th, hooks) => {
      t.runnerThreads.push(th);
      return new FakeRunner(th, hooks, { timeScale: 0.02 });
    });
    await restarted.setModel(thread.id, "claude-sonnet-5-5");
    restarted.sendMessage(thread.id, "again");
    expect(t.runnerThreads.at(-1)!.model).toBe("claude-sonnet-5-5");
    restarted.shutdown();
  });

  it("keeps the thread's model when the live session refuses a change, and refuses an empty one", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", model: "claude-opus-5-5" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    // The session's own report of its model, which the fake gives as "fake-agent".
    const before = t.thread(thread.id)!.model;
    t.runners[0].setModel = async () => {
      throw new Error("refused");
    };
    await expect(t.backend.setModel(thread.id, "claude-haiku-5-5")).rejects.toThrow(/refused/);
    await expect(t.backend.setModel(thread.id, "  ")).rejects.toThrow(/model/);
    expect(t.thread(thread.id)!.model).toBe(before);
  });
});

describe("sidebar projects", () => {
  it("broadcasts collapse and expansion to all clients", async () => {
    const t = await makeProject();
    for (const collapsed of [true, false]) {
      const start = t.events.length;
      t.backend.toggleProjectCollapsed(t.project.id);
      expect(t.events.slice(start)).toEqual([{ type: "project-collapse-changed", projectId: t.project.id, collapsed }]);
      expect(t.backend.listProjects()[0].collapsed).toBe(collapsed);
    }
  });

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

describe("worktree names", () => {
  const create = (t: Awaited<ReturnType<typeof makeProject>>, title = "Hello") =>
    t.backend.createThread({ projectId: t.project.id, prompt: "hello", title, workspace: "worktree" });
  const named = async (t: Awaited<ReturnType<typeof makeProject>>, id: string) => {
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const { branch, worktreePath } = t.thread(id)!;
    return { branch, folder: worktreePath && basename(worktreePath) };
  };

  it("names the branch and folder after the title alone, and forgets the name once recorded", async () => {
    const t = await makeProject();
    const thread = await create(t, "Fix the login page");
    expect(await named(t, thread.id)).toEqual({ branch: "test/fix-the-login-page", folder: "fix-the-login-page" });
    expect(t.store.getValue("pendingWorktrees")).toEqual({});
  });

  it("adds a number when a local branch has the name, in any case", async () => {
    const t = await makeProject();
    sh(t.repo, "branch", "test/hello");
    sh(t.repo, "branch", "test/Hello-2");
    const thread = await create(t);
    expect(await named(t, thread.id)).toEqual({ branch: "test/hello-3", folder: "hello-3" });
  });

  it("adds a number when a branch is nested under the name", async () => {
    const t = await makeProject();
    sh(t.repo, "branch", "test/hello/more");
    const thread = await create(t);
    expect((await named(t, thread.id)).branch).toBe("test/hello-2");
  });

  it("adds a number when the remote has a branch by the name", async () => {
    const dir = tempDir();
    const repo = makeClone(dir);
    // Pushed from elsewhere: the clone only learns of it from the fetch before the worktree is made.
    sh(join(dir, "seed"), "push", "-q", repo.origin, "main:refs/heads/test/hello");
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo.clone);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", title: "Hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    expect(t.thread(thread.id)!.branch).toBe("test/hello-2");
  });

  it("adds a number when the folder already exists", async () => {
    const t = await makeProject();
    mkdirSync(join(t.dir, "worktrees", "repo", "hello"), { recursive: true });
    const thread = await create(t);
    expect(await named(t, thread.id)).toEqual({ branch: "test/hello-2", folder: "hello-2" });
  });

  it("adds a number when another thread has the branch, even if git no longer does", async () => {
    const t = await makeProject();
    const first = await create(t);
    await named(t, first.id);
    sh(t.repo, "worktree", "remove", t.thread(first.id)!.worktreePath!);
    sh(t.repo, "branch", "-D", "test/hello");
    const second = await create(t);
    expect(await named(t, second.id)).toEqual({ branch: "test/hello-2", folder: "hello-2" });
  });

  it("gives threads created together with the same title different names", async () => {
    const t = await makeProject();
    const threads = await Promise.all([create(t), create(t), create(t)]);
    const names = await Promise.all(threads.map((th) => named(t, th.id)));
    expect(names.map((n) => n.branch).sort()).toEqual(["test/hello", "test/hello-2", "test/hello-3"]);
    expect(names.map((n) => n.folder).sort()).toEqual(["hello", "hello-2", "hello-3"]);
  });

  it("forgets the name when creating the worktree fails, so the next thread can have it", async () => {
    const t = await makeProject();
    // A file where the project's worktrees folder goes, so the worktree can't be created.
    mkdirSync(join(t.dir, "worktrees"), { recursive: true });
    writeFileSync(join(t.dir, "worktrees", "repo"), "");
    const first = await create(t);
    await waitFor(() => t.statusOf(first.id) === "error", "creating the worktree to fail");
    expect(t.store.getValue("pendingWorktrees")).toEqual({});
    rmSync(join(t.dir, "worktrees", "repo"));
    const second = await create(t);
    expect((await named(t, second.id)).branch).toBe("test/hello");
  });

  it("ignores names recorded for threads that are no longer being created", async () => {
    const t = await makeProject();
    t.store.insertThread({ ...threadBase(t.dir), id: "gone-idle", projectId: t.project.id, workspace: "worktree", status: "idle" });
    t.store.setSetting("pendingWorktrees", {
      "gone-idle": { branch: "test/hello", worktreePath: join(t.dir, "worktrees", "repo", "hello") },
      "gone-deleted": { branch: "test/hello-2", worktreePath: join(t.dir, "worktrees", "repo", "hello-2") },
    });
    const thread = await create(t);
    expect((await named(t, thread.id)).branch).toBe("test/hello");
    expect(t.store.getValue("pendingWorktrees")).toEqual({});
  });

  it("keeps the branch when the thread is renamed", async () => {
    const t = await makeProject();
    const thread = await create(t);
    await named(t, thread.id);
    await t.backend.renameThread(thread.id, "Something else");
    expect(t.thread(thread.id)!.branch).toBe("test/hello");
  });

  it("reuses a name once its thread and branch are deleted", async () => {
    const t = await makeProject();
    const first = await create(t);
    await named(t, first.id);
    await t.backend.deleteThread(first.id, true);
    const second = await create(t);
    expect((await named(t, second.id)).branch).toBe("test/hello");
  });
});


describe("links", () => {
  /** A project whose origin is acme/app on GitHub, and a local thread in it that has finished its first turn. */
  async function linked(prompt = "hello", options: Parameters<typeof makeProject>[0] = {}) {
    const t = await makeProject(options);
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const links = () => t.thread(thread.id)!.links;
    const refs = () => links().map((l) => `${l.ref} ${l.role} ${l.source}`);
    const linkedEvents = () => t.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "linked" ? [e.event.link.ref] : []));
    return { ...t, thread: thread.id, thread_: () => t.thread(thread.id)!, links, refs, linkedEvents };
  }

  const send = async (t: Awaited<ReturnType<typeof linked>>, text: string) => {
    const turns = t.results(t.thread).length;
    t.backend.sendMessage(t.thread, text);
    await waitFor(() => t.results(t.thread).length > turns && t.statusOf(t.thread) === "idle", "the turn");
  };

  it("links nothing a message mentions, queued or not, but learns the Jira site from it", async () => {
    const t = await linked("Please review PR #12, https://github.com/acme/app/pull/14 and https://github.com/other/lib/issues/3");
    t.backend.sendMessage(t.thread, "slow");
    await waitFor(() => t.statusOf(t.thread) === "running", "the slow turn");
    t.backend.sendMessage(t.thread, "Now fix issue #7, other/lib#4 and https://acme.atlassian.net/browse/CLD-2");
    await waitFor(() => t.queued(t.thread).length === 0 && t.statusOf(t.thread) === "idle", "the queued message's turn");
    expect(t.refs()).toEqual([]);
    expect(t.linkedEvents()).toEqual([]);
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
  });

  it("records each new link on the thread and in its timeline, once", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "https://github.com/other/lib/issues/3");
    await t.backend.addLink(t.thread, "#12", "reviewing");
    expect(t.refs()).toEqual(["other/lib#3 implementing user", "acme/app#12 reviewing user"]);
    // Every change to a thread's links reaches the UI on the thread itself.
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === t.thread);
    expect(last?.type === "thread-updated" && last.thread.links).toHaveLength(2);
    // Adding it again, in any case, changes nothing and records nothing.
    expect((await t.backend.addLink(t.thread, "ACME/app#12")).id).toBe(t.links()[1].id);
    expect(t.links()).toHaveLength(2);
    // The timeline shows a row where each was linked.
    expect(t.linkedEvents()).toEqual(["other/lib#3", "acme/app#12"]);
    expect(buildItems(t.backend.getEvents(t.thread)).flatMap((i) => (i.kind === "linked" ? [i.link.ref] : []))).toEqual(["other/lib#3", "acme/app#12"]);
  });

  it("links only the first URL of a prompt another thread's agent wrote, not its background mentions or later messages", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    await t.backend.updateSettings({ jiraSite: "https://acme.atlassian.net" });
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    const prompt = withSenderNote(
      "Implement CLD-2626 (https://acme.atlassian.net/browse/CLD-2626). Related: SEC-747. Avoid conflicts with PR #596 and xch-dev/chia-wallet-sdk#596; budget review rounds.",
      other.id,
    );
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    expect(t.thread(thread.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["CLD-2626 implementing auto"]);
    // A review prompt links its PR as reviewing.
    const review = await t.backend.createThread({
      projectId: t.project.id, prompt: withSenderNote("Please review https://github.com/acme/app/pull/9 before it merges.", other.id), workspace: "local", permissionMode: "bypassPermissions",
    });
    await waitFor(() => t.statusOf(review.id) === "idle", "the review's first turn");
    expect(t.thread(review.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["acme/app#9 reviewing auto"]);
    // A later message names context, from an agent or the user alike.
    t.backend.sendMessage(thread.id, withSenderNote("Also see https://github.com/acme/app/issues/7.", other.id), other.id);
    await waitFor(() => t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user").length === 2 && t.statusOf(thread.id) === "idle", "the message");
    t.backend.sendMessage(thread.id, "Fix https://github.com/acme/app/issues/8 and SEC-9");
    await waitFor(() => t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user").length === 3 && t.statusOf(thread.id) === "idle", "the user's message");
    expect(t.thread(thread.id)!.links.map((l) => l.ref)).toEqual(["CLD-2626"]);
  });

  it("links exactly what the creator of a thread passes, in place of what the prompt names", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const prompt = "Implement https://github.com/acme/app/issues/3. Related: PR #596 and other/lib#9.";
    const links = [{ target: "#3" }, { target: "other/lib#12", role: "reviewing" as const }];
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", links });
    expect(t.thread(thread.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["acme/app#3 implementing agent", "other/lib#12 reviewing agent"]);
    const none = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", links: [] });
    expect(t.thread(none.id)!.links).toEqual([]);
    // A Jira URL among them teaches the site, as linking it by hand does.
    const jira = await t.backend.createThread({ projectId: t.project.id, prompt: "go", workspace: "local", permissionMode: "bypassPermissions", links: [{ target: "https://acme.atlassian.net/browse/CLD-5" }] });
    expect(t.thread(jira.id)!.links.map((l) => `${l.ref} ${l.role}`)).toEqual(["CLD-5 implementing"]);
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    // A target that isn't a link fails the call before any thread is made.
    const before = t.store.listThreads().length;
    await expect(t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", links: [{ target: "SC 7" }] })).rejects.toThrow(/isn't a GitHub issue or PR/);
    expect(t.store.listThreads()).toHaveLength(before);
    await waitFor(() => [thread, none, jira].every(({ id }) => t.statusOf(id) === "idle"), "the first turns");
  });

  it("tells the UI each project's GitHub repository once it's known", async () => {
    const t = await makeProject();
    expect(t.backend.listProjects()[0].githubRepo).toBeNull();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const changes = () => t.events.filter((e) => e.type === "projects-changed").length;
    const before = changes();
    // Creating a thread looks the repository up again.
    await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.backend.listProjects()[0].githubRepo === "acme/app", "the repository");
    expect(changes()).toBe(before + 1);
    expect(t.backend.updateProject(t.project.id, { name: "app" }).githubRepo).toBe("acme/app");
    expect((await t.backend.addProject(t.repo)).githubRepo).toBe("acme/app");
    // Looking again and finding the same repository says nothing new.
    await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "local" });
    expect(changes()).toBe(before + 2); // Only updateProject's.
  });

  it("resolves #12 against the repository gh uses, such as a fork's upstream", async () => {
    const repoOf = async (setUp: (repo: string) => void) => {
      const t = await makeProject();
      setUp(t.repo);
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
      return (await t.backend.addLink(thread.id, "#12")).ref;
    };
    const fork = (repo: string) => {
      sh(repo, "remote", "add", "origin", "git@github.com:me/app.git");
      sh(repo, "remote", "add", "upstream", "https://github.com/acme/app.git");
    };
    expect(await repoOf(fork)).toBe("acme/app#12");
    // `gh repo set-default` picked the fork itself.
    expect(await repoOf((repo) => (fork(repo), sh(repo, "config", "remote.origin.gh-resolved", "base")))).toBe("me/app#12");
    // A URL alias the user's git config expands, as gh sees it.
    expect(
      await repoOf((repo) => {
        sh(repo, "config", "url.git@github.com:.insteadOf", "gh:");
        sh(repo, "remote", "add", "origin", "gh:octo/demo");
      }),
    ).toBe("octo/demo#12");
  });

  it("links from the thread's gh and Atlassian calls, not its subagents', and learns the Jira site", async () => {
    const t = await linked("link");
    // It read #12 (gh pr view), which only fills in a link the thread already has.
    expect(t.refs()).toEqual(["octo/demo#13 implementing auto", "DEMO-7 implementing auto"]);
    expect(t.links()[1]).toMatchObject({ kind: "jira", url: "https://acme.atlassian.net/browse/DEMO-7", title: "Retry failed uploads", state: "In Progress" });
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    // Each linked row comes right after the tool result that showed it.
    const events = t.backend.getEvents(t.thread).map((e) => e.event);
    const commandOf = new Map<string, string>();
    for (const e of events) {
      for (const b of e.kind === "reply" ? e.blocks : []) {
        const input = b.type === "tool" ? (b.input as Record<string, unknown>) : null;
        if (b.type === "tool") commandOf.set(b.id, String(input?.command ?? input?.issueIdOrKey));
      }
    }
    const shownBy = events.flatMap((e, i) => {
      if (e.kind !== "linked") return [];
      const before = events[i - 1];
      return [[e.link.ref, commandOf.get(String(before.kind === "tool-results" ? before.results[0]?.toolId : undefined))]];
    });
    expect(shownBy).toEqual([
      ["octo/demo#13", 'gh pr create --title "Add retries" --body "Retries failed uploads."'],
      ["DEMO-7", "DEMO-7"],
    ]);
  });

  it("fills in a linked PR's details from a read, without changing its role or recording it again", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "octo/demo#12", "reviewing", "agent");
    await send(t, "link");
    expect(t.links()[0]).toMatchObject({ ref: "octo/demo#12", role: "reviewing", source: "agent", kind: "github-pr", title: "Fix the parser", state: "open" });
    expect(t.linkedEvents()).toEqual(["octo/demo#12", "octo/demo#13", "DEMO-7"]);
  });

  it("brings back a link nimis removed itself once the thread opens the PR, but not one the user removed", async () => {
    const t = await linked();
    const removed = (ref: string, source: "auto" | "user"): LinkRecord => ({
      id: ref, threadId: t.thread, kind: "github-pr", ref, url: `https://github.com/${ref.replace("#", "/pull/")}`, role: "reviewing", source,
      title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: true,
    });
    // As the cleanup of reviewing links from reads left them.
    t.store.saveLink(removed("octo/demo#13", "auto"));
    await send(t, "link"); // Opens octo/demo#13 with gh pr create.
    expect(t.refs()).toContain("octo/demo#13 implementing auto");
    const other = await linked();
    other.store.saveLink({ ...removed("octo/demo#13", "user"), threadId: other.thread });
    await send(other, "link");
    expect(other.refs()).not.toContain("octo/demo#13 implementing auto");
    expect(other.store.findLink(other.thread, "octo/demo#13")).toMatchObject({ dismissed: true, source: "user" });
  });

  it("links an issue the thread develops as implementing, not ones it reads, files or edits", async () => {
    const t = await linked("triage");
    expect(t.refs()).toEqual(["octo/demo#31 implementing auto"]);
    expect(t.linkedEvents()).toEqual(["octo/demo#31"]);
  });

  it("doesn't link from a denied tool call", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "link", workspace: "local", permissionMode: "auto" });
    for (let i = 0; i < 3; i++) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, "an approval");
      const [approval] = t.backend.pendingApprovals();
      t.backend.resolveApproval(approval.id, approval.toolName !== "Bash" || !String(approval.input.command).includes("view"));
    }
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.thread(thread.id)!.links.map((l) => l.ref)).toEqual(["octo/demo#13", "DEMO-7"]);
  });

  it("leaves links the user removed or set alone, and brings a removed one back when added by hand", async () => {
    const t = await linked();
    const pr12 = await t.backend.addLink(t.thread, "#12", "reviewing", "agent");
    const pr13 = await t.backend.addLink(t.thread, "#13", "reviewing", "agent");
    const { updatedAt } = t.thread_();
    const lastSent = () => t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === t.thread);
    t.backend.removeLink(t.thread, pr12.id);
    expect(lastSent()?.type === "thread-updated" && lastSent()!.type === "thread-updated" && (lastSent() as { thread: { links: { ref: string }[] } }).thread.links.map((l) => l.ref)).toEqual(["acme/app#13"]);
    t.backend.setLinkRole(t.thread, pr13.id, "reviewing");
    expect((lastSent() as { thread: { links: { source: string }[] } }).thread.links[0].source).toBe("user");
    expect(t.refs()).toEqual(["acme/app#13 reviewing user"]);
    // Link changes aren't activity in the thread.
    expect(t.thread_().updatedAt).toBe(updatedAt);
    expect(t.store.findLink(t.thread, pr12.ref)).toMatchObject({ dismissed: true, source: "user" });
    expect(() => t.backend.setLinkRole(t.thread, pr12.id, "implementing")).toThrow(/removed/);
    // Removing it again does nothing: who removed it stays, and nothing is sent.
    const sent = t.events.length;
    t.backend.removeLink(t.thread, pr12.id, "agent");
    expect(t.store.findLink(t.thread, pr12.ref)?.source).toBe("user");
    expect(t.events.length).toBe(sent);

    // Working on both now: nothing revives #12 or upgrades the user's #13.
    await send(t, "Implement issues #12 and #13");
    expect(t.refs()).toEqual(["acme/app#13 reviewing user"]);

    const back = await t.backend.addLink(t.thread, "#12");
    expect(back).toMatchObject({ id: pr12.id, ref: "acme/app#12", role: "reviewing", source: "user" });
    expect(t.refs()).toEqual(["acme/app#12 reviewing user", "acme/app#13 reviewing user"]);
    expect(t.linkedEvents()).toEqual(["acme/app#12", "acme/app#13", "acme/app#12"]);
  });

  it("upgrades its own reviewing link once the thread makes or changes the PR, not when it's just mentioned", async () => {
    // Another thread's agent asked for the review.
    const t = await linked(withSenderNote("Review https://github.com/octo/demo/pull/13", "16ba5570"));
    expect(t.refs()).toEqual(["octo/demo#13 reviewing auto"]);
    await send(t, "What did CI say on https://github.com/octo/demo/pull/13?");
    expect(t.refs()).toEqual(["octo/demo#13 reviewing auto"]);
    await send(t, "link"); // Opens octo/demo#13 with gh pr create.
    expect(t.refs()).toContain("octo/demo#13 implementing auto");
  });

  it("links by hand with an agent as the source, and checks what it's given", async () => {
    const t = await linked();
    expect(await t.backend.addLink(t.thread, "other/lib#4", "reviewing", "agent")).toMatchObject({ ref: "other/lib#4", role: "reviewing", source: "agent" });
    await expect(t.backend.addLink(t.thread, "nonsense")).rejects.toThrow(/isn't a GitHub issue or PR/);
    expect(() => t.backend.removeLink(t.thread, "missing")).toThrow(/Unknown link/);
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    expect(() => t.backend.setLinkRole(other.id, t.links()[0].id, "implementing")).toThrow(/Unknown link/);
  });

  it("explains a #12 in a project with no GitHub remote", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await expect(t.backend.addLink(thread.id, "#12")).rejects.toThrow(/no GitHub remote/);
  });

  it("never replaces a Jira site that's already set with one it comes across", async () => {
    const t = await linked();
    await t.backend.updateSettings({ jiraSite: "https://mine.atlassian.net" });
    await send(t, "Look at https://other.atlassian.net/browse/XX-1");
    expect(t.backend.getSettings().jiraSite).toBe("https://mine.atlassian.net");
    await send(t, "link"); // Reads DEMO-7 on acme.atlassian.net.
    await t.backend.addLink(t.thread, "https://third.atlassian.net/browse/YY-2");
    expect(t.backend.getSettings().jiraSite).toBe("https://mine.atlassian.net");
    expect(Object.fromEntries(t.links().filter((l) => l.kind === "jira").map((l) => [l.ref, l.url]))).toEqual({
      // The call went to acme, so that's where the ticket is.
      "DEMO-7": "https://acme.atlassian.net/browse/DEMO-7",
      "YY-2": "https://third.atlassian.net/browse/YY-2",
    });
  });

  it("links no Jira keys or URLs a message names, and gives keyless links their URL once the site is known", async () => {
    const t = await linked("Implement CLD-9");
    expect(t.links()).toEqual([]);
    const ticket = await t.backend.addLink(t.thread, "CLD-9");
    expect(ticket.url).toBeNull();
    // A self-hosted Jira named in a message doesn't become the site (only Atlassian Cloud ones do).
    await send(t, "Also see https://jira.example.com/browse/OPS-3");
    expect(t.backend.getSettings().jiraSite).toBe("");
    await expect(t.backend.updateSettings({ jiraSite: "not a site" })).rejects.toThrow(/isn't a Jira site/);
    expect((await t.backend.updateSettings({ jiraSite: "acme.atlassian.net/" })).jiraSite).toBe("https://acme.atlassian.net");
    expect(t.links().map((l) => [l.ref, l.url])).toEqual([["CLD-9", "https://acme.atlassian.net/browse/CLD-9"]]);
    await send(t, "Now CLD-10");
    expect(t.links().map((l) => l.ref)).toEqual(["CLD-9"]);
  });

  it("links a Jira key in a worktree thread's branch, in a project the user links to", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "CLD-1");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "go", title: "CLD-12 fix uploads", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "setup and the first turn");
    expect(t.store.getThread(thread.id)!.branch).toMatch(/^test\/cld-12-fix-uploads/);
    expect(t.store.getThread(thread.id)!.links.map((l) => l.ref)).toEqual(["CLD-12"]);
  });

  it("keeps the new GitHub remote when the project lookup finishes after thread creation", async () => {
    let finish!: (remotes: git.Remote[]) => void;
    const initial = new Promise<git.Remote[]>(resolve => { finish = resolve; });
    const probe = vi.spyOn(git, "listRemotes").mockReturnValueOnce(initial);
    const t = await makeProject().finally(() => probe.mockRestore());
    const pending = t.backend["threadLinks"]["githubRepoLookups"].get(t.project.path);
    expect(pending).toBeDefined();
    sh(t.repo, "remote", "add", "origin", "git@github.com:acme/app.git");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.backend.listProjects().some(p => p.githubRepo === "acme/app"), "new remote");
    finish([]);
    await pending;
    expect((await t.backend.addLink(thread.id, "#12")).ref).toBe("acme/app#12");
    t.backend.shutdown();
  });

  it("uses a fresh remote for explicit links while a later thread is still looking it up", async () => {
    const t = await makeProject();
    await t.backend["threadLinks"]["githubRepoLookups"].get(t.project.path);
    const remotes = [{ name: "origin", url: "git@github.com:acme/app.git" }];
    let finish!: () => void;
    const pending = new Promise<git.Remote[]>(resolve => { finish = () => resolve(remotes); });
    const probe = vi.spyOn(git, "listRemotes").mockResolvedValueOnce(remotes).mockReturnValueOnce(pending);
    const input = { projectId: t.project.id, prompt: "hello", workspace: "local" as const };
    const first = t.backend.createThread({ ...input, links: [{ target: "#12" }] });
    const second = t.backend.createThread(input);
    try {
      expect(t.thread((await first).id)?.links[0]?.ref).toBe("acme/app#12");
    } finally {
      probe.mockRestore();
      finish();
      await second;
      t.backend.shutdown();
    }
  });

  it("links nothing on its own when automatic linking is off", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "git@github.com:acme/app.git");
    await t.backend.updateSettings({ autoLink: false });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "link issue #12", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    // Nor does a message teach the Jira site.
    t.backend.sendMessage(thread.id, "see https://acme.atlassian.net/browse/CLD-1");
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
    expect(t.thread(thread.id)!.links).toEqual([]);
    expect(t.backend.getSettings().jiraSite).toBe("");
    expect((await t.backend.addLink(thread.id, "#12")).ref).toBe("acme/app#12");
    // A Jira URL added by hand still teaches the site, which gives keys added earlier their URLs.
    const key = await t.backend.addLink(thread.id, "CLD-9");
    expect(key.url).toBeNull();
    await t.backend.addLink(thread.id, "https://acme.atlassian.net/browse/CLD-10");
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === thread.id);
    expect(last?.type === "thread-updated" && last.thread.links.find((l) => l.ref === "CLD-9")?.url).toBe("https://acme.atlassian.net/browse/CLD-9");
  });

  it("keeps links across a restart, and removes them with their thread", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "#5");
    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    expect(second.backend.listThreads().find((th) => th.id === t.thread)?.links.map((l) => l.ref)).toEqual(["acme/app#5"]);
    await second.backend.deleteThread(t.thread, false);
    expect(second.store.findLink(t.thread, "acme/app#5")).toBeUndefined();
    second.backend.shutdown();
  });

  it("migrates an existing database to one with no links", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 7)) old.exec(m);
    old.exec("PRAGMA user_version = 7");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();
    expect(new Store(file).getThread("t")).toMatchObject({ links: [] });
  });
});

/**
 * States that keep Nimis from giving an idle thread a turn. Calling one puts the thread in it and
 * returns a function that takes it out. Real ones often come together (an approval changes the
 * status too, say), so each is set alone, to show that Nimis checks it.
 */
function busyWith(backend: Backend, id: string) {
  const add = (set: Set<string>) => () => { set.add(id); return () => void set.delete(id); };
  const put = <T>(map: Map<string, T>, value: T) => () => { map.set(id, value); return () => void map.delete(id); };
  return {
    "yet to answer a message": put(backend["pending"], []),
    "running background work": put(backend["tasks"], new Map([["task", { active: true } as never]])),
    "waiting for approval": put(backend["approvals"]["pending"], { request: { threadId: id } } as never),
    "being interrupted": add(backend["interrupted"]),
    "being stopped": add(backend["pendingStops"]),
    "stopped": add(backend["lastTurnStopped"]),
    "changing permissions": put(backend["changingPermissions"], { pending: undefined }),
    "with a paused queue": put(backend["queuePaused"], "Paused"),
    "waiting to be resumed": put(backend["resumes"], { held: [] }),
    "switching sessions": put(backend["handoffs"], null),
    "being deleted": put(backend["deleting"], Promise.resolve({ keptBranch: null })),
    "being reset": () => { backend["managingAssistant"] = id; return () => { backend["managingAssistant"] = null; }; },
  };
}

describe("link status and auto-settle", () => {
  /**
   * A project whose repository gh takes for acme/app (its origin is a local bare repository, so
   * nothing goes over the network), with a fake GitHub where the fake agent opens its PRs.
   */
  async function ghProject(backend: BackendOptions = {}, fake?: FakeRunnerOptions) {
    const github = new FakeGitHub({ repo: "acme/app" });
    const dir = tempDir();
    const { clone } = makeClone(dir);
    sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
    const t = await makeBackend(dir, { github, backend, fake });
    const project = await t.backend.addProject(clone);
    /**
     * The automatic links nimis's earlier detection made from what a message mentions ("fix PR #1",
     * "review other/lib#5"): issues until GitHub says otherwise, reviewing if the message says review.
     * nimis no longer makes these. Links of this shape can still come from older databases (the
     * cleanup migration only removes the reviewing ones) or from a person, so these tests start from them.
     */
    const mentioned = (id: string, text: string) => {
      const role = /\breview/i.test(text) ? "reviewing" : "implementing";
      const refs = [
        ...Array.from(text.matchAll(/(?<![\w/])([\w-]+\/[\w.-]+)#(\d+)/g), (m) => `${m[1]}#${m[2]}`),
        ...Array.from(text.matchAll(/\b(?:issues?|prs?|fix(?:es)?)\s+(#\d+(?:\s*(?:,|and)\s*#\d+)*)/gi), (m) => m[1].match(/\d+/g)!.map((n) => `acme/app#${n}`)).flat(),
      ];
      const found = [...new Set(refs)].map((ref) => ({ ...githubLink(ref.split("#")[0], "github-issue", ref.split("#")[1]), role }) as FoundLink);
      if (found.length) t.backend["threadLinks"].saveLinks(id, found, "auto");
    };
    /** Starts a thread and waits for its first turn to end. */
    const start = async (prompt = "hello", workspace: "worktree" | "local" = "worktree", permissionMode: Thread["permissionMode"] = "bypassPermissions") => {
      const thread = await t.backend.createThread({ projectId: project.id, prompt, workspace, permissionMode });
      mentioned(thread.id, prompt);
      await waitFor(() => t.results(thread.id).length > 0 && t.statusOf(thread.id) === "idle", "the first turn");
      return thread.id;
    };
    const send = async (id: string, text: string) => {
      const turns = t.results(id).length;
      t.backend.sendMessage(id, text);
      mentioned(id, text);
      await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", "the turn");
    };
    const link = (id: string, ref: string) => t.thread(id)!.links.find((l) => l.ref === ref);
    /** The ref and number of the thread's first link: the PR its agent opened. */
    const pr = (id: string) => {
      const ref = t.thread(id)!.links[0].ref;
      return { ref, number: parseGitHubRef(ref)!.number };
    };
    const settledBy = (id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "auto-settled" ? [e.event.links.map((l) => `${l.ref} ${l.state}`)] : []));
    return { ...t, dir, github, project, clone, start, send, link, pr, settledBy };
  }

  it("leaves only the PRs threads implement to their watches, so the assistant still hears about ones they only review", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    await t.backend.addLink(id, "https://github.com/acme/app/pull/1");
    await t.backend.addLink(id, "https://github.com/acme/app/pull/2", "reviewing");
    await t.backend.addLink(id, "https://github.com/acme/app/issues/3");
    const linkedPrs = () => (t.backend as unknown as { assistantUpdater: { host: { linkedPrs(): Set<string> } } }).assistantUpdater.host.linkedPrs();
    expect([...linkedPrs()]).toEqual(["acme/app#1"]);
    await t.backend.settleThread(id);
    expect([...linkedPrs()]).toEqual([]);
  });

  it("resolves manual GitHub numbers before saving the link and keeps the requested role", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix", state: "open" });
    t.github.put("other/lib", { kind: "github-pr", number: 12, title: "Update", state: "open" });
    t.github.put("other/lib", { kind: "github-issue", number: 3, title: "Bug", state: "open" });

    const pr = await t.backend.addLink(id, " #12 ", "reviewing", "agent");
    expect(pr).toMatchObject({ kind: "github-pr", url: "https://github.com/acme/app/pull/12", role: "reviewing", source: "agent" });
    expect(t.link(id, "acme/app#12")).toEqual(pr);
    expect(await t.backend.addLink(id, "other/lib#12")).toMatchObject({
      kind: "github-pr", url: "https://github.com/other/lib/pull/12", role: "implementing", source: "user",
    });
    expect(await t.backend.addLink(id, "other/lib#3")).toMatchObject({ kind: "github-issue", url: "https://github.com/other/lib/issues/3" });
  });

  it("drops an automatic link GitHub says doesn't exist, and keeps it gone", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    t.github.put("acme/app", { kind: "github-issue", number: 5, title: "Bug", state: "open" });
    const id = await t.start("Fix issue #5. Avoid conflicts with PR #596.", "local");
    // Found once the repository is known, which can be after the turn under load. Dismissed ones count.
    await waitFor(() => t.store.findLink(id, "acme/app#596") !== undefined, "the links");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.title}`)).toEqual(["acme/app#5 Bug"]);
    await t.send(id, "PR #596 again");
    expect(t.thread(id)!.links.map((l) => l.ref)).toEqual(["acme/app#5"]);
    // One the user or an agent links is theirs, found or not.
    await t.backend.addLink(id, "#596");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.source}`)).toEqual(["acme/app#5 auto", "acme/app#596 user"]);
  });

  it("tells the windows when it drops a thread's only link", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    const id = await t.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => t.store.findLink(id, "acme/app#596") !== undefined, "the link");
    await t.backend.refreshLinks(id);
    const shown = t.events.flatMap(e => e.type === "thread-updated" && e.thread.id === id ? [e.thread.links.length] : []);
    expect(shown).toContain(1);
    expect(shown.at(-1)).toBe(0);
  });

  it("keeps an automatic link when GitHub can't be asked, or doesn't say it's missing", async () => {
    const t = await ghProject();
    t.github.failWith = new Error("offline");
    const id = await t.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => t.thread(id)!.links.length === 1, "the link");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => l.ref)).toEqual(["acme/app#596"]);
    // Answered, but without saying it's not found (a timeout on that one number, say).
    const other = await ghProject();
    const kept = await other.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => other.thread(kept)!.links.length === 1, "the link");
    await other.backend.refreshLinks(kept);
    expect(other.thread(kept)!.links.map((l) => l.ref)).toEqual(["acme/app#596"]);
  });

  it("keeps an automatic link GitHub once showed, even if it can't see it now", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    t.github.put("acme/app", { kind: "github-issue", number: 5, title: "Bug", state: "open" });
    const id = await t.start("Fix issue #5", "local");
    await waitFor(() => t.thread(id)!.links.length === 1, "the link");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links[0].title).toBe("Bug");
    // Gone from view (made private, say) after it was seen.
    t.github.remove("acme/app", 5);
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.title}`)).toEqual(["acme/app#5 Bug"]);
  });

  it("keeps a short ref with leading zeros addressable after resolving it", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    const first = await t.backend.addLink(id, "#012", "reviewing");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix", state: "open" });
    const resolved = await t.backend.addLink(id, "#012");
    expect(resolved).toMatchObject({ id: first.id, kind: "github-pr", role: "reviewing" });
    expect(await t.backend.findLink(id, "#012")).toEqual(resolved);
  });

  it("skips explicit URLs and falls back to an issue when GitHub is offline", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.github.queries.length = 0;
    expect(await t.backend.addLink(id, "https://github.com/acme/app/issues/1#issuecomment-1")).toMatchObject({ kind: "github-issue" });
    expect(await t.backend.addLink(id, "https://github.com/acme/app/pull/2")).toMatchObject({ kind: "github-pr" });
    expect(t.github.queries).toHaveLength(0);

    t.github.failWith = new Error("offline");
    expect(await t.backend.addLink(id, "#3", "reviewing")).toMatchObject({
      kind: "github-issue", url: "https://github.com/acme/app/issues/3", role: "reviewing",
    });
    expect(t.github.queries.map((q) => q.numbers)).toEqual([[3]]);
  });

  it("fills in the state, title and kind of a thread's GitHub links, one call per repository", async () => {
    const t = await ghProject();
    const id = await t.start("Fix issue #12, see other/lib#3 and acme/app#99", "local");
    await waitFor(() => t.thread(id)!.links.length === 3, "the links");
    // Linked as an issue, since "#12" could be either; GitHub had none of them when the turn ended.
    expect(t.link(id, "acme/app#12")).toMatchObject({ kind: "github-issue", state: null, title: null });
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix the parser", state: "draft" });
    t.github.put("other/lib", { kind: "github-issue", number: 3, title: "Crash on start", state: "closed" });
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    // GitHub says #12 is a PR, a draft.
    expect(t.link(id, "acme/app#12")).toMatchObject({ kind: "github-pr", url: "https://github.com/acme/app/pull/12", title: "Fix the parser", state: "draft" });
    expect(t.link(id, "other/lib#3")).toMatchObject({ kind: "github-issue", title: "Crash on start", state: "closed" });
    // One GitHub doesn't know is left as it was (this fake doesn't say it isn't found).
    expect(t.link(id, "acme/app#99")).toMatchObject({ state: null, title: null });
    expect(t.github.queries.map((q) => `${q.repo} ${q.numbers.join(",")} ${q.heads.length}`).sort()).toEqual(["acme/app 99,12 0", "other/lib 3 0"]);
    // Every change reaches the UI.
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links.find((l) => l.ref === "acme/app#12")?.state).toBe("draft");
    // A closed issue isn't asked about again.
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.github.queries.map((q) => `${q.repo} ${q.numbers.join(",")}`)).toEqual(["acme/app 99,12"]);
    t.backend.shutdown();
  });

  it("checks every unsettled thread, skipping settled ones, done links and threads with nothing to ask", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "merged" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const one = await t.start("review PR #1", "local");
    const two = await t.start("review PR #2", "local");
    const plain = await t.start("hello", "local");
    await t.backend.refreshLinks();
    expect(t.link(one, "acme/app#1")?.state).toBe("merged");
    expect(t.link(two, "acme/app#2")?.state).toBe("open");
    t.github.queries.length = 0;
    await t.backend.settleThread(two);
    await t.backend.refreshLinks();
    // #1 is merged, #2's thread is settled, and the third thread has no links (and no branch).
    expect(t.github.queries).toEqual([]);
    expect(t.thread(plain)!.links).toEqual([]);
    t.backend.shutdown();
  });

  it("follows renames and switches for branch PRs, retaining the last branch on detach only for display and lookup", async () => {
    const t = await ghProject();
    const id = await t.start();
    const path = t.thread(id)!.worktreePath!;
    sh(path, "branch", "-m", "test/renamed");
    const first = t.github.openPr("test/renamed", "First");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("test/renamed");
    expect(t.link(id, `acme/app#${first.number}`)).toMatchObject({ role: "implementing" });

    sh(path, "switch", "-c", "test/next");
    const next = t.github.openPr("test/next", "Next");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.branch).toBe("test/next");
    expect(t.link(id, `acme/app#${next.number}`)).toMatchObject({ role: "implementing" });
    expect(t.link(id, `acme/app#${first.number}`)).toBeDefined();

    sh(path, "switch", "--detach");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("test/next");
    expect(t.github.queries.at(-1)?.heads).toEqual(["test/next"]);
    await t.backend.deleteThread(id, true);
    expect(sh(t.clone, "branch", "--list", "test/next")).toContain("test/next");
    t.backend.shutdown();
  });

  it("links the PR opened from a thread's branch as implementing, upgrading a reviewing link to it", async () => {
    const t = await ghProject();
    const id = await t.start();
    const branch = t.thread(id)!.branch!;
    // The thread holds a reviewing link to a PR GitHub doesn't have yet, then someone opens it from the branch outside nimis.
    await t.send(id, "review PR #1");
    expect(t.link(id, "acme/app#1")).toMatchObject({ kind: "github-issue", role: "reviewing", source: "auto" });
    const pr = t.github.openPr(branch, "Add retries");
    expect(pr.number).toBe(1);
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${pr.number}`)).toMatchObject({ kind: "github-pr", role: "implementing", source: "auto", title: "Add retries", state: "open" });
    expect(t.github.queries.at(-1)).toMatchObject({ repo: "acme/app", heads: [branch] });
    // A second PR from the branch (after closing the first) is linked too, with a linked row.
    t.github.setState("acme/app", pr.number, "closed");
    const next = t.github.openPr(branch, "Add retries, again");
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${next.number}`)).toMatchObject({ role: "implementing", state: "open" });
    expect(t.backend.getEvents(id).flatMap((e) => (e.event.kind === "linked" ? [e.event.link.ref] : []))).toContain(`acme/app#${next.number}`);
    // The first one was seen closing, but the second is open, so the thread stays.
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("leaves a removed or user-set link to the branch's PR alone, and with automatic linking off doesn't link it but follows the links there are", async () => {
    const t = await ghProject();
    const id = await t.start();
    const pr = t.github.openPr(t.thread(id)!.branch!, "Add retries");
    await t.backend.updateSettings({ autoLink: false });
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links).toEqual([]);
    expect(t.github.queries.at(-1)?.heads ?? []).toEqual([]);
    await t.backend.updateSettings({ autoLink: true });
    const added = await t.backend.addLink(id, `#${pr.number}`, "reviewing");
    await t.backend.refreshLinks(id);
    // Its facts are filled in, but the role the user gave stays.
    expect(t.link(id, `acme/app#${pr.number}`)).toMatchObject({ kind: "github-pr", role: "reviewing", source: "user", state: "open" });
    t.backend.removeLink(id, added.id);
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links).toEqual([]);
    // With automatic linking off, links the thread already has are still followed, and settle it.
    await t.backend.updateSettings({ autoLink: false });
    const other = t.github.openPr("elsewhere", "Another");
    await t.backend.addLink(id, `#${other.number}`);
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${other.number}`)).toMatchObject({ kind: "github-pr", title: "Another", state: "open" });
    t.github.setState("acme/app", other.number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.settledBy(id)).toEqual([[`acme/app#${other.number} merged`]]);
    t.backend.shutdown();
  });

  it("settles a thread when a poll sees its PR merged, and records why", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const pr = t.thread(id)!.links[0];
    // gh pr create's link is open from the start.
    expect(pr).toMatchObject({ kind: "github-pr", role: "implementing", state: "open" });
    const { number } = t.pr(id);
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    expect(t.settledBy(id)).toEqual([[`${pr.ref} merged`]]);
    expect(buildItems(t.backend.getEvents(id)).at(-1)).toMatchObject({ kind: "auto-settled", links: [{ ref: pr.ref, state: "merged" }] });
    // Taking it back doesn't settle it again: nothing new happened to its PR.
    const sessions = t.runnersCreated();
    await t.send(id, "hello again");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toHaveLength(1);
    // Settling stopped the session, like settling by hand does, so the reply started a new one.
    expect(t.runnersCreated()).toBe(sessions + 1);
    t.backend.shutdown();
  });

  it("doesn't settle a thread taken back after its PR was merged while it was settled", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.settleThread(id);
    // Merged while settled, when nimis wasn't checking.
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("open");
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps waiting for GitHub to answer after an unsettle, however long that takes", async () => {
    let clock = Date.now();
    const t = await ghProject({ now: () => clock });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.settleThread(id);
    t.github.setState("acme/app", number, "merged");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("open");
    // GitHub answers once the back-off is over: the merge it reports still happened while settled.
    t.github.failWith = null;
    clock += 5 * 60_000;
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("waits for a thread's background command to end before settling it for a merged PR", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // "slow" keeps the command running well past the check below.
    await t.send(id, "run a slow command in the background");
    expect(t.backend.liveTasks()[id]?.otherTasks).toBe(1);
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks(id);
    // Settling would stop the session, and the command with it.
    expect(t.thread(id)!.settledAt).toBeNull();
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle once the command is reported");
    expect(t.results(id)).toHaveLength(3);
    t.backend.shutdown();
  });

  it.each([false, true])("settles a thread for a PR merged during a turn that a restart cut off, once it's resumed and done (snoozed %s)", async (snoozed) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    if (snoozed) t.backend.snoozeThread(id, 60);
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    await t.backend.shutdown();

    const next = await makeBackend(t.dir, { github: t.github });
    const settled = () => next.thread(id)!.settledAt !== null;
    // Still to be resumed: it isn't done yet.
    await next.backend.refreshLinks();
    expect(settled()).toBe(false);
    await next.backend.resumeInterrupted();
    if (snoozed) {
      await waitFor(() => next.statusOf(id) === "idle", "the resumed turn");
      expect(settled()).toBe(false);
      next.backend.unsnoozeThread(id);
    }
    await waitFor(settled, "the thread to settle");
    expect(next.eventKinds(id).filter((kind) => kind === "auto-settled")).toHaveLength(1);
    next.backend.shutdown();
  });

  it("doesn't settle a thread as Nimis quits, with a sub-agent's approval still open", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    t.backend["trackTask"](id, { kind: "task", change: "started", taskId: "job", background: true });
    const { hooks } = t.runners.at(-1) as unknown as { hooks: RunnerHooks };
    void hooks.requestApproval("Bash", { command: "ls" }, "toolu_ls", undefined, new AbortController().signal);
    expect(t.statusOf(id)).toBe("awaiting-approval");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.thread(id)!.settledAt).toBeNull();
    expect(next.eventKinds(id)).not.toContain("auto-settled");
    next.backend.shutdown();
  });

  it("settles a thread whose PR was merged after a notice about its conflicts", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    const { ref, number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks();
    expect(t.backend.getEvents(id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringContaining(`Paused conflict resolution for ${ref}`) });
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a stopped thread after a restart once its queued message is removed", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend.sendMessage(id, "next");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    // Seen merged after the stop: the queued message is all that keeps it from being checked.
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    next.backend.removeQueuedMessage(next.backend.getQueue(id).items[0].id);
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt).toBeNull();
    next.backend.shutdown();
  });

  it.each([true, false])("asks GitHub again after a restart before settling a thread for a closed PR (reopened %s)", async (reopened) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // With automatic linking off, only the PR's own number is asked about.
    await t.backend.updateSettings({ autoLink: false });
    await t.backend.refreshLinks();
    holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    const { ref, number } = t.pr(id);
    t.github.setState("acme/app", number, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("closed");
    await t.backend.shutdown();
    if (reopened) t.github.setState("acme/app", number, "open");
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    await waitFor(() => next.statusOf(id) === "idle", "the resumed turn");
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt === null).toBe(reopened);
    next.backend.shutdown();
  });

  it("doesn't settle a thread after a restart for a merge it was no longer waiting on", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    const release = holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    // Stopped by the user: it needs a look.
    await t.backend.interruptThread(id);
    release();
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt).toBeNull();
    next.backend.shutdown();
  });

  it("settles a thread taken back from settled for a merge seen after that, as when a reply merges it", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    await t.backend.settleThread(id);
    t.github.queries.length = 0;
    // Replying takes it back; the check that starts then finds the PR still open, and the turn merges it.
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle again");
    expect(t.github.queries[0]).toMatchObject({ numbers: [t.pr(id).number], heads: [] });
    expect(t.settledBy(id)).toEqual([[`${t.pr(id).ref} merged`]]);
    t.backend.shutdown();
  });

  it("checks reopened threads before a queued full refresh, even behind a slow answer", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.settleThread(id);
    const other = await t.start("other");
    await t.backend.refreshLinks(other);
    t.github.queries.length = 0;
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const slow = t.backend.refreshLinks(other);
    await waitFor(() => t.github.queries.length > 0, "the slow check to start");
    void t.backend.refreshLinks();
    t.backend.unsettleThread(id);
    t.github.hold = null;
    release();
    await slow;
    expect(t.github.queries[1]).toMatchObject({ numbers: [t.pr(id).number], heads: [] });
    expect(t.github.queries[2]?.heads).toContain(t.thread(id)!.branch);
    t.backend.shutdown();
  });

  it("doesn't let a slow answer from before a merge undo the merge the thread saw meanwhile", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    const { ref } = t.pr(id);
    const states: (string | null)[] = [];
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    // Asked while the PR is open; the answer is held back.
    const slow = t.backend.refreshLinks();
    await waitFor(() => t.github.queries.length > 1, "the slow check to start");
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.link(id, ref)?.state === "merged", "the merge to show");
    const watch = t.events.length;
    release();
    t.github.hold = null;
    await slow;
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    for (const e of t.events.slice(watch)) if (e.type === "thread-updated" && e.thread.id === id) states.push(threadLinkFor(ref, e.thread.links)?.state ?? null);
    expect(states).not.toContain("open");
    expect(t.settledBy(id)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("settles from a merge the thread's own tool output showed, even when GitHub can't be asked", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    t.github.failWith = new GitHubUnavailable("gh isn't installed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(id)).toEqual([[`${ref} merged`]]);
    // `gh pr view` showed it merged mid-turn, but the thread was settled only once the turn was over.
    const events = t.backend.getEvents(id);
    const settledAt = events.findIndex((e) => e.event.kind === "auto-settled");
    const lastResult = events.findLastIndex((e) => e.event.kind === "turn-end");
    expect(lastResult).toBeGreaterThan(-1);
    expect(settledAt).toBeGreaterThan(lastResult);
    expect(t.results(id)).toHaveLength(2);
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("doesn't settle when the turn that saw the merge was stopped or failed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const stopped = await t.start("fix PR #1", "local");
    const failed = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    // Both turns are still going when the merges are seen: only Stop ends the first, and the second is held.
    t.runners[0]["timeScale"] = 1000;
    const release = holdNextTurn(t.runners[1]);
    t.backend.sendMessage(stopped, "slow");
    t.backend.sendMessage(failed, "fail");
    await waitFor(() => t.statusOf(stopped) === "running" && t.statusOf(failed) === "running", "the turns");
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.refreshLinks();
    release();
    await t.backend.interruptThread(stopped);
    await waitFor(() => t.statusOf(stopped) === "idle" && t.statusOf(failed) === "error", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.thread(stopped)!.settledAt).toBeNull();
    expect(t.thread(failed)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread whose session crashed, or that the user wrote to, after the merge was seen", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const crashed = await t.start("fix PR #1", "local");
    const written = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.sendMessage(crashed, "slow crash");
    t.backend.sendMessage(written, "slow");
    await waitFor(() => t.statusOf(crashed) === "running" && t.statusOf(written) === "running", "the turns");
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.refreshLinks();
    // A follow-up while it works says it isn't done.
    t.backend.sendMessage(written, "and one more thing");
    await waitFor(() => t.statusOf(crashed) === "error" && t.results(written).length === 3 && t.statusOf(written) === "idle", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.thread(crashed)!.settledAt).toBeNull();
    expect(t.thread(written)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle when the check after a stopped or failed turn is what sees the merge", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const stopped = await t.start("fix PR #1", "local");
    const failed = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.sendMessage(stopped, "slow");
    t.backend.sendMessage(failed, "fail");
    await waitFor(() => t.statusOf(stopped) === "running", "the turn");
    // Merged on GitHub mid-turn, unseen until the check after the turn.
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.interruptThread(stopped);
    await waitFor(() => t.statusOf(stopped) === "idle" && t.statusOf(failed) === "error", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.link(stopped, "acme/app#1")?.state).toBe("merged");
    expect(t.link(failed, "acme/app#2")?.state).toBe("merged");
    expect(t.thread(stopped)!.settledAt).toBeNull();
    expect(t.thread(failed)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("settles a thread that was stopped once a later turn ends well, including a follow-up queued before the stop", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn to stop");
    await t.send(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    // Stopped with a follow-up queued: the Stop pauses the queue, so the PR merged meanwhile doesn't
    // settle the thread until the user lets the follow-up go and its turn ends well.
    const queued = await t.start("openpr");
    const { number } = t.pr(queued);
    t.backend.sendMessage(queued, "slow");
    await waitFor(() => t.statusOf(queued) === "running", "the turn");
    t.backend.sendMessage(queued, "slow, then more");
    expect(t.queued(queued)).toEqual(["slow, then more"]);
    await t.backend.interruptThread(queued);
    await waitFor(() => t.results(queued).length === 2 && t.statusOf(queued) === "idle", "the stopped turn");
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(queued, t.pr(queued).ref)?.state).toBe("merged");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.thread(queued)!.settledAt).toBeNull();
    t.backend.resumeQueue(queued);
    await waitFor(() => t.thread(queued)!.settledAt !== null, "the thread to settle after its follow-up");
    expect(t.results(queued)).toHaveLength(3);
    t.backend.shutdown();
  });

  it("follows a branch PR that's reopened after being closed, and settles when it's merged", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    t.github.setState("acme/app", number, "closed");
    await t.backend.refreshLinks();
    expect(t.settledBy(id)).toEqual([[`${ref} closed`]]);
    t.backend.unsettleThread(id);
    t.github.setState("acme/app", number, "open");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("open");
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.settledBy(id)).toEqual([[`${ref} closed`], [`${ref} merged`]]);
    t.backend.shutdown();
  });

  it("counts a PR opened after an unsettle, while GitHub hasn't answered about the older links", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-issue", number: 1, title: "Bug", state: "open" });
    const id = await t.start("fix issue #1");
    await t.backend.refreshLinks();
    await t.backend.settleThread(id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.backend.unsettleThread(id);
    await t.send(id, "openpr");
    await t.send(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("runs a check asked for while another is in flight", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("other/lib", { kind: "github-pr", number: 5, title: "Five", state: "open" });
    const one = await t.start("review PR #1", "local");
    const other = await t.start("review other/lib#5", "local");
    await t.backend.refreshLinks();
    t.github.put("other/lib", { kind: "github-pr", number: 5, title: "Five, renamed", state: "open" });
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const queries = t.github.queries.length;
    const first = t.backend.refreshLinks(one);
    await waitFor(() => t.github.queries.length > queries, "the first check");
    const second = t.backend.refreshLinks(other);
    release();
    t.github.hold = null;
    await Promise.all([first, second]);
    expect(t.link(other, "other/lib#5")?.title).toBe("Five, renamed");
    t.backend.shutdown();
  });

  it("checks only the thread whose turn ended", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const one = await t.start("review PR #1", "local");
    const other = await t.start("review other/lib#5", "local");
    t.github.queries.length = 0;
    await t.send(other, "hello");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    await t.backend.refreshLinks(other);
    expect(t.github.queries.map((q) => q.repo)).toEqual(["other/lib", "other/lib"]);
    expect(t.link(one, "acme/app#1")?.title).toBe("One");
    t.backend.shutdown();
  });

  it("skips numbers GitHub can't have, so they don't stop the repository's other links being checked", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("hello", "local");
    await t.backend.addLink(id, "acme/app#0");
    await t.backend.addLink(id, "acme/app#99999999999");
    await t.backend.addLink(id, "#1");
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.github.queries.map((q) => q.numbers)).toEqual([[1]]);
    expect(t.link(id, "acme/app#1")?.title).toBe("One");
    t.backend.shutdown();
  });

  it("catches up on PRs merged while nimis was closed, as it starts", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const id = await t.start("fix PR #1", "local");
    const cutOff = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.shutdown();
    // nimis quit partway through this one's turn, which needs a look before it's settled.
    t.store.updateThread(cutOff, { status: "running" });
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    // A long interval, so only the check at startup can see it.
    const restarted = new Backend(t.store, () => {}, (th, hooks) => new FakeRunner(th, hooks, { timeScale: 0.02 }), new FakeTitler({ timeScale: 0.02, costUsd: 0 }), t.github, {
      sweepIntervalMs: 0,
      githubPollIntervalMs: 60_000,
    });
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(id)).toEqual([["acme/app#1 merged"]]);
    await waitFor(() => t.link(cutOff, "acme/app#2")?.state === "merged", "the other thread's check");
    expect(t.thread(cutOff)!.settledAt).toBeNull();
    restarted.shutdown();
  });

  it("settles when the thread's agent merges or closes its PR, once the turn ends", async () => {
    const t = await ghProject();
    const merged = await t.start("openpr");
    await t.send(merged, "mergepr");
    await waitFor(() => t.thread(merged)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(merged)).toEqual([[`${t.pr(merged).ref} merged`]]);
    // The row comes after the turn that merged it.
    expect(t.eventKinds(merged).slice(-2)).toEqual(["turn-end", "auto-settled"]);
    const closed = await t.start("openpr");
    await t.send(closed, "closepr");
    await waitFor(() => t.thread(closed)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(closed)[0][0]).toMatch(/ closed$/);
    t.backend.shutdown();
  });

  it("doesn't settle for a PR that was already merged when it was linked", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Old", state: "merged" });
    const id = await t.start("fix PR #7", "local");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ kind: "github-pr", role: "implementing", state: "merged" });
    expect(t.thread(id)!.settledAt).toBeNull();
    // Nor for a branch PR found already merged.
    const branchy = await t.start();
    const pr = t.github.openPr(t.thread(branchy)!.branch!, "Done elsewhere");
    t.github.setState("acme/app", pr.number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(branchy, `acme/app#${pr.number}`)?.state).toBe("merged");
    expect(t.thread(branchy)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("waits until every PR is done, and ignores issues", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    t.github.put("acme/app", { kind: "github-issue", number: 3, title: "Bug", state: "open" });
    const id = await t.start("PRs #1 and #2 fix issue #3", "local");
    await t.backend.refreshLinks();
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    // #1's merge was dropped while #2 was open: removing #2 doesn't settle the thread for it.
    t.backend.removeLink(id, t.link(id, "acme/app#2")!.id);
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    await t.backend.addLink(id, "#2");
    await t.backend.refreshLinks();
    t.github.setState("acme/app", 2, "closed");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    // The issue is still open; only PRs count.
    expect(t.settledBy(id)).toEqual([["acme/app#1 merged", "acme/app#2 closed"]]);
    t.backend.shutdown();
  });

  it("doesn't settle a thread whose session ended partway through a turn", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // An approval holds the turn open however long the setup below takes; a timed one can end first.
    await t.backend.setPermissionMode(id, "auto");
    t.backend.sendMessage(id, "use a tool");
    await waitFor(() => t.statusOf(id) === "awaiting-approval", "the turn to wait on an approval");
    // A locked worktree is clean, so the delete stops the session, but git refuses to remove it.
    sh(t.clone, "worktree", "lock", t.thread(id)!.worktreePath!);
    await expect(t.backend.deleteThread(id, true)).rejects.toThrow(/thread was kept/);
    expect(t.statusOf(id)).toBe("idle");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("settles a thread whose PR was merged while it worked as its turn ends, without calling the user over", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // Held, since checking its PR can outlast a "slow" turn on a busy machine.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    const before = t.events.length;
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    release();
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.events.slice(before).some((e) => e.type === "thread-attention")).toBe(false);
    expect(t.thread(id)!.attentionAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread while a message waits in its queue, and settles it once that turn ends", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend.sendMessage(id, "one more thing");
    const [queued] = t.backend.getQueue(id).items;
    // Held in an editor, so it's still queued when the turn ends and the thread is idle.
    t.backend.updateQueuedMessage(queued.id, { editor: "e", editing: true });
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    await waitFor(() => t.statusOf(id) === "idle", "the slow turn");
    await t.backend.refreshLinks();
    expect(t.queued(id)).toEqual(["one more thing"]);
    expect(t.thread(id)!.settledAt).toBeNull();
    // Let go, it's sent; the thread settles once its turn ends.
    t.backend.updateQueuedMessage(queued.id, { editor: "e", editing: false });
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : [])).at(-1)).toBe("one more thing");
    expect(t.queued(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("waits for a busy thread's turn, or an approval, to end before settling it", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local", "auto");
    await t.backend.refreshLinks();
    // A turn waiting for an approval.
    t.backend.sendMessage(id, "tool");
    await waitFor(() => t.statusOf(id) === "awaiting-approval", "the approval");
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle after its turn");
    expect(t.results(id).at(-1)).toMatchObject({ kind: "turn-end", ok: true });
    t.backend.shutdown();
  });


  it("drops a waiting settle when the thread is settled and taken back meanwhile", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local");
    await t.backend.refreshLinks();
    // Only settling ends this turn.
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    await t.backend.settleThread(id);
    t.backend.unsettleThread(id);
    await t.send(id, "hello again");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("only updates states with automatic settling off", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ autoSettleMerged: false });
    const id = await t.start("openpr");
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.links[0].state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread when a PR it's only reviewing is merged or closed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("review PR #1", "local");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")).toMatchObject({ role: "reviewing", state: "open" });
    t.github.setState("acme/app", 1, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")?.state).toBe("closed");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps a thread active when it has another open PR to review", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Other", state: "open" });
    const id = await t.start("openpr");
    await t.send(id, "review PR #7");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "reviewing", state: "open" });
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("follows a thread's own auto-settle choice over the setting", async () => {
    const t = await ghProject();
    // Off for this thread, with the setting on.
    const off = await t.start("openpr");
    t.backend.setAutoSettle(off, false);
    expect(t.thread(off)!.autoSettle).toBe(false);
    await t.send(off, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(off)!.links[0].state).toBe("merged");
    expect(t.thread(off)!.settledAt).toBeNull();
    // On for this thread, with the setting off.
    await t.backend.updateSettings({ autoSettleMerged: false });
    const on = await t.start("openpr");
    t.backend.setAutoSettle(on, true);
    await t.send(on, "mergepr");
    await t.backend.refreshLinks();
    await waitFor(() => t.thread(on)!.settledAt !== null, "the thread to settle");
    expect(t.thread(on)!.autoSettle).toBe(true);
    // Matching the setting goes back to following it.
    t.backend.setAutoSettle(on, false);
    expect(t.thread(on)!.autoSettle).toBeNull();
    expect(() => t.backend.setAutoSettle(on, "yes" as unknown as boolean)).toThrow();
    t.backend.shutdown();
  });

  it("doesn't take a reviewing PR's close as the moment to settle, after its implementing PR was merged unsettled", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Other", state: "open" });
    const id = await t.start("openpr");
    await t.send(id, "review PR #7");
    await t.backend.refreshLinks();
    // Its own PR is merged while auto-settle is off for it.
    t.backend.setAutoSettle(id, false);
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    // Back on: the reviewed PR closing isn't a merge of its own work.
    t.backend.setAutoSettle(id, true);
    t.github.setState("acme/app", 7, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "reviewing", state: "closed" });
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  // How long it backs off, and what it logs, is up to GitHubAsker (see github.test.ts).
  it("backs off a repository GitHub can't be asked about, and everything when gh can't be used", async () => {
    let clock = Date.now();
    const t = await ghProject({ now: () => clock });
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("review PR #1", "local");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.github.queries.length = 0;
    await t.backend.refreshLinks();
    await t.backend.refreshLinks(id);
    expect(t.github.queries).toHaveLength(1);
    clock += 5 * 60_000;
    t.github.failWith = null;
    await t.backend.refreshLinks();
    expect(t.github.queries).toHaveLength(2);
    expect(t.link(id, "acme/app#1")?.title).toBe("One");
    // gh missing or logged out: nothing is asked for a while.
    t.github.failWith = new GitHubUnavailable("gh isn't installed");
    await t.backend.refreshLinks();
    await t.backend.refreshLinks(id);
    expect(t.github.queries).toHaveLength(3);
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("checks on a timer when one is set, and stops when nimis quits", async () => {
    const t = await ghProject({ githubPollIntervalMs: 30 });
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.title === "One", "a check");
    // The check after the first turn filled that in; a merge while the thread sits idle is seen by the timer.
    await new Promise((r) => setTimeout(r, 50));
    t.github.setState("acme/app", 1, "merged");
    await waitFor(() => t.thread(id)!.settledAt !== null, "a timed check to settle the thread");
    t.backend.shutdown();
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(t.github.queries.length).toBe(count);
  });

  it("checks a thread's links more often while its PR's checks run or its conflicts aren't worked out, and only that thread's", async () => {
    const t = await ghProject({ githubPollIntervalMs: 60_000, githubBusyPollIntervalMs: 20 });
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    t.github.put("other/lib", { kind: "github-issue", number: 2, title: "Elsewhere", state: "open" });
    const id = await t.start("review PR #1", "local");
    const other = await t.start("see other/lib#2", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.running === 1 && t.link(other, "other/lib#2")?.title === "Elsewhere", "the checks after the turns");
    // Checks running: the timer looks again soon, at that thread's repository only.
    t.github.queries.length = 0;
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.checks === "passing", "a quick timed check");
    expect(t.github.queries.map((q) => q.repo)).not.toContain("other/lib");
    // Settled: back to the usual interval.
    await new Promise((r) => setTimeout(r, 60));
    let count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    // The base moved on and GitHub is working out conflicts again (the link keeps the last answer): quick again, once nimis looks.
    t.github.setStatus("acme/app", 1, { conflicts: null });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#1")?.pr?.conflicts).toBe(false);
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.conflicts === true, "a quick timed check");
    await new Promise((r) => setTimeout(r, 60));
    count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    t.backend.shutdown();
  });

  it("checks less often, and no PR more often, while little of the GraphQL rate limit is left", async () => {
    const t = await ghProject({ githubPollIntervalMs: 40, githubBusyPollIntervalMs: 10, githubLowQuotaPollIntervalMs: 1500 });
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    t.github.rateLimit = { remaining: 500, resetAt: Date.now() + 60_000 };
    const id = await t.start("review PR #1", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.running === 1, "a check");
    // Its checks run, but the timer waits the long interval, not the quick or usual one.
    await new Promise((r) => setTimeout(r, 30));
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 250));
    expect(t.github.queries.length).toBe(count);
    // Plenty left again: back to quick looks once the timer next looks.
    t.github.rateLimit = { remaining: 4500, resetAt: Date.now() + 60_000 };
    await waitFor(() => t.github.queries.length > count, "the long interval to end", 4000);
    const after = t.github.queries.length;
    await waitFor(() => t.github.queries.length >= after + 3, "quick looks again", 500);
    t.backend.shutdown();
  });

  it("calls the user over to a new conflict on an idle thread whose queue is paused", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.events.some((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict")).toBe(true);
    expect(t.backend.getQueue(id).items).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])(
    "rechecks the owner's PR conflict on a receiving Mac (unread %s, owner switches modes %s)", async (unread, switchMode) => {
    const owner = await ghProject();
    const receiver = await makeProject();
    for (const t of [owner, receiver]) t.store.setSetting("remoteAccess", { enabled: true });
    const a = owner.backend.desktops, b = receiver.backend.desktops;
    a.transport = (_, ...args) => b.receive(...args);
    b.transport = (_, ...args) => a.receive(...args);
    const { invite } = await a.ui({ op: "invite", local: "https://one.demo.ts.net", remote: "https://two.demo.ts.net" });
    await b.ui({ op: "pair", invite: invite! });
    await a.ui({ op: "approve", fingerprint: a.state().pending!.fingerprint });
    await owner.backend.updateSettings({ resolveConflicts: false });
    await receiver.backend.updateSettings({ attentionMode: "focus" });
    const id = await owner.start("openpr");
    const { number } = owner.pr(id);
    await owner.backend.refreshLinks(id);
    if (!unread) owner.backend.markThreadSeen(id);
    if (switchMode) {
      await b.poll();
      await owner.backend.updateSettings({ attentionMode: "focus" });
    }
    owner.github.setStatus("acme/app", number, { conflicts: true });
    await owner.backend.refreshLinks(id);
    await b.poll();
    expect(b.state().directory?.threads.find(t => t.id === id)?.attentionAt).toBeTruthy();
    expect(receiver.events.some(e => e.type === "paired-attention")).toBe(false);
    owner.github.setStatus("acme/app", number, { conflicts: false });
    await owner.backend.refreshLinks(id);
    if (switchMode) await owner.backend.updateSettings({ attentionMode: "normal" });
    await receiver.backend.updateSettings({ attentionMode: "normal" });
    await b.poll();
    expect(receiver.events.filter(e => e.type === "paired-attention")).toHaveLength(unread ? 1 : 0);
    await Promise.all([owner.backend.shutdown(), receiver.backend.shutdown()]);
  });

  it.each([true, false])("retains an unread result through a PR conflict (resolved %s)", async resolved => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
    const t = await ghProject({ fetch });
    await t.backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test", resolveConflicts: false });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const result = t.thread(id)!.attentionAt;
    expect(result).not.toBeNull();
    await t.backend.notifyUser(id, { message: "ready" }, true);
    for (const conflicts of resolved ? [true, false] : [true]) {
      t.github.setStatus("acme/app", number, { conflicts });
      await t.backend.refreshLinks(id);
      expect(t.thread(id)!.attentionAt).toBe(result);
    }
    await t.backend.updateSettings({ attentionMode: "normal" });
    const alerts = t.events.filter(e => e.type === "thread-attention");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].recap).toContain("ready for review");
    expect(alerts[0].recap?.includes("PR conflict")).toBe(!resolved);
    expect(t.backend.attention.paired(t.thread(id)!, String(result), t.backend.getSettings())).toBe("recap");
    expect(fetch).toHaveBeenCalledOnce();
    await t.backend.shutdown();
  });

  it.each([true, false])("rechecks held PR conflicts before catch-up and reconnect (resolved before exit %s)", async before => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    await t.backend.updateSettings({ attentionMode: "focus" });
    const change = async (conflicts: boolean) => {
      t.github.setStatus("acme/app", number, { conflicts });
      await t.backend.refreshLinks(id);
    };
    const paired = () => t.backend.attention.paired(t.thread(id)!, String(t.thread(id)!.attentionAt), t.backend.getSettings());
    await change(true);
    expect(t.thread(id)!.attentionAt).not.toBeNull();
    if (before) await change(false);
    await t.backend.updateSettings({ attentionMode: "normal" });
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toHaveLength(before ? 0 : 1);
    if (!before) {
      expect(paired()).toBe("recap");
      await change(false);
    }
    expect(paired()).toBe(false);
    // A recurrence before opening the thread is a new alert in Normal.
    const previous = t.thread(id)!.attentionAt;
    await change(true);
    expect(t.thread(id)!.attentionAt).not.toBe(previous);
    expect(paired()).toBe(true);
    await t.backend.shutdown();
  });

  it("calls the user over when a PR the thread implements starts to conflict, once, without telling the thread unless that's on", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const sent = users();
    // GitHub working it out in between isn't a change.
    t.github.setStatus("acme/app", number, { conflicts: null });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(false);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(true);
    expect(calls()).toBe(1);
    expect(t.thread(id)!.attentionAt).not.toBeNull();
    expect(users()).toBe(sent);
    // Still conflicting, or unknown again: no more.
    t.backend.markThreadSeen(id);
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: null });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    expect(t.thread(id)!.attentionAt).toBeNull();
    // Resolved, then conflicting again, is news again.
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(2);
    t.backend.shutdown();
  });

  it("doesn't call the user over to a conflict on a PR the thread only reviews, or while it's snoozed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 5, title: "Someone's", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false } });
    const id = await t.start("review PR #5", "local");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.role).toBe("reviewing");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", 5, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr?.conflicts).toBe(true);
    expect(t.thread(id)!.attentionAt).toBeNull();
    const own = await t.start("openpr");
    const { number } = t.pr(own);
    await t.backend.refreshLinks(own);
    t.backend.markThreadSeen(own);
    t.backend.snoozeThread(own, 60);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(own);
    expect(t.events.some((e) => e.type === "thread-attention" && e.reason === "pr-conflict")).toBe(false);
    t.backend.unsnoozeThread(own);
    await waitFor(() => t.events.some(e => e.type === "thread-attention" && e.reason === "pr-conflict"), "live conflict alert");
    await t.backend.refreshLinks(own);
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toHaveLength(1);
    t.backend.shutdown();
  });

  it("calls the user over to a conflict that arrives while a note about failed checks is held back", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    // Stopped with a message queued: notes wait for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    t.backend.markThreadSeen(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    const notes = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE)).length;
    expect(notes()).toBe(0);
    // Held back still, but not news again.
    await t.backend.refreshLinks(id);
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    // Once the queue goes, the thread hears about both, and the user isn't called over again for it.
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    expect(notes()).toBe(1);
    expect(calls()).toBe(1);
    t.backend.shutdown();
  });

  it("calls the user over to a conflict on a PR first seen with its conflicts unknown, while a note is held back", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("hello");
    t.github.put("acme/app", { kind: "github-pr", number: 5, title: "Mine", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: null } });
    await t.backend.addLink(id, "acme/app#5", "implementing");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr?.conflicts).toBeNull();
    // Stopped with a message queued: notes wait for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    // A note held back, measured from a status whose conflicts weren't known.
    t.github.setStatus("acme/app", 5, { checks: "failing", failed: [{ name: "test", url: null, summary: null }] });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", 5, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", 5, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    const note = t.backend.getEvents(id).findLast((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE));
    expect(note?.event.kind === "user" && note.event.text).not.toContain("now conflicts with its base branch");
    t.backend.shutdown();
  });

  it("doesn't count a merged PR found by its branch as in flux", async () => {
    const t = await ghProject({ githubPollIntervalMs: 60_000, githubBusyPollIntervalMs: 20 });
    await t.backend.updateSettings({ autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    t.github.setStatus("acme/app", number, { running: 0, conflicts: null });
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)).toMatchObject({ state: "merged", pr: null });
    await new Promise((r) => setTimeout(r, 60));
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    t.backend.shutdown();
  });

  it("leaves a conflict seen while the thread works, or while its background work runs, to the call when that ends", async () => {
    const t = await ghProject({}, { backgroundRuns: () => new Promise<void>(() => {}) });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    const finished = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "finished").length;
    // Working on a turn.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the running turn");
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#" + number)?.pr?.conflicts).toBe(true);
    expect(calls()).toBe(0);
    const before = finished();
    release();
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    await waitFor(() => finished() > before, "the turn's own call");
    // Idle, but its background command still runs.
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.backend.sendMessage(id, "background");
    await waitFor(() => t.statusOf(id) === "idle" && Object.keys(t.backend.liveTasks()).includes(id), "the turn to end with its command running");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(0);
    t.backend.shutdown();
  });

  it("emits shared conflict preferences to settled implementers", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    await t.backend.settleThread(id);
    const link = t.thread(id)!.links[0];
    await t.backend.setConflictResolution(id, link.id, false);
    const last = t.events.findLast(e => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links[0].conflictResolution?.paused).toBe(true);
    expect(t.store.conflictOwners(link.ref)).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["stopped", "ambiguous", "lowercase"])("guards legacy PR queue work on upgrade (%s)", async mode => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    t.backend.snoozeThread(id, 60);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number, {
      failed: mode === "ambiguous" ? [{ name: "run `npm test`", url: null, summary: null }] : [],
      changesRequested: false, newThreads: 1, conflicts: false,
    }).replace("From Nimis:", mode === "lowercase" ? "From nimis:" : "From Nimis:");
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    if (mode === "stopped") t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    await next.backend.refreshLinks(id);
    expect(next.runnersCreated()).toBe(0);
    if (mode === "stopped") {
      next.backend.unsnoozeThread(id);
      await next.backend.refreshLinks(id);
      expect(next.backend.getQueue(id).paused).toBeTruthy();
      expect(next.runnersCreated()).toBe(0);
      next.backend.resumeQueue(id);
      await next.backend.refreshLinks(id);
      await waitFor(() => next.runnersCreated() === 1, "explicitly resumed");
    }
    next.backend.shutdown();
  });

  it("starts a queued message with where it came from, unless the user edited it", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.backend.shutdown();
    const origin = { scheduled: { id: "s", name: "Nightly" }, fromNimis: true as const };
    for (const key of ["kept", "edited"]) t.store.enqueue({ id: key, threadId: id, text: "From Nimis: " + key, attachments: [], createdAt: 1, origin });
    t.store.updateQueuedMessage("edited", "From Nimis: my words", [], true);
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.resumeQueue(id);
    await waitFor(() => !!next.store.userMessage(id, "edited"), "both dispatched");
    const started = (key: string) => next.backend.getEvents(id).find(({ event }) => event.kind === "user" && event.uuid === key)!.event;
    expect(started("kept")).toMatchObject({ scheduled: origin.scheduled, fromNimis: true });
    expect(started("edited")).not.toHaveProperty("scheduled");
    expect(started("edited")).not.toHaveProperty("fromNimis");
    next.backend.shutdown();
  });

  it("keeps a note Nimis queued for a busy thread marked as its own, across a restart", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const text = "From Nimis: Desktop work on the paired desktop finished.\nIts report follows.";
    t.backend["sendNimisNote"](thread.id, text);
    expect(t.store.listQueue(thread.id).map(m => m.origin)).toEqual([{ fromNimis: true }]);
    t.backend.shutdown();
    const next = await makeBackend(t.dir);
    await next.backend.resumeInterrupted();
    // The resumed turn asks again; once it's answered, the queue moves on.
    await waitFor(() => next.backend.pendingApprovals().length === 1, "the resumed approval request");
    next.backend.resolveApproval(next.backend.pendingApprovals()[0].id, true);
    await waitFor(() => next.backend.getEvents(thread.id).some(({ event }) => event.kind === "user" && event.text === text), "the note dispatched");
    const note = next.backend.getEvents(thread.id).find(({ event }) => event.kind === "user" && event.text === text)!.event;
    expect(note).toMatchObject({ fromNimis: true });
    expect(describeInput(note as { text: string })).toEqual({ kind: "notice", heading: "Note from Nimis", rows: ["Desktop work on the paired desktop finished."] });
    next.backend.shutdown();
  });

  it("routes pasted PR reports as direct edits on restart without granting authority", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", 1,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    for (const [key, message] of [["whole", text], ["partial", "From Nimis: PR acme/app#1 help"]]) {
      t.store.enqueue({ id: key, threadId: id, text: message, attachments: [], createdAt: 1 });
      t.store.updateQueuedMessage(key, message, [], true);
    }
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.store.listQueue(id).map(m => m.id)).toEqual(["whole", "partial"]);
    await next.backend.resumeInterrupted();
    await waitFor(() => !!next.store.userMessage(id, "partial"), "both dispatched");
    for (const key of ["whole", "partial"]) expect(next.store.userMessage(id, key)).toMatchObject({ directEdit: true, fromUser: false });
    next.backend.shutdown();
  });

  it.each(["before", "during"])("calls the user over for a conflict in a legacy PR report resumed %s a GitHub check", async when => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 0, conflicts: true });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    const calls = () => next.events.filter(e => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    let check: Promise<void> | undefined;
    if (when === "during") {
      let release!: () => void;
      t.github.hold = new Promise(resolve => (release = resolve));
      const asked = t.github.queries.length;
      check = next.backend.refreshLinks(id);
      await waitFor(() => t.github.queries.length > asked, "the check asking GitHub");
      next.backend.resumeQueue(id);
      t.github.hold = null;
      release();
    } else next.backend.resumeQueue(id);
    await check;
    await next.backend.refreshLinks(id);
    expect(next.backend.getQueue(id).items).toEqual([]);
    expect(calls()).toBe(1);
    expect(next.thread(id)?.attentionAt).not.toBeNull();
    expect(next.store.getValue("heldConflictAlerts")).toEqual([]);
    // Said once: the conflict itself isn't new.
    next.backend.markThreadSeen(id);
    await next.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    next.backend.shutdown();
  });

  it("recovers legacy PR notes separately from direct queue work on upgrade", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { number } = t.pr(id);
    t.backend.snoozeThread(id, 60);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.enqueue({ id: "direct", threadId: id, text: "continue", attachments: [], fromUser: true, createdAt: 2 });
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.store.listQueue(id).map(m => m.id)).toEqual(["direct"]);
    await next.backend.resumeInterrupted();
    await waitFor(() => next.statusOf(id) === "idle", "direct work");
    next.backend.unsnoozeThread(id);
    await next.backend.refreshLinks(id);
    expect(next.backend.getEvents(id).some(({ event }) => event.kind === "user" && event.text === text)).toBe(false);
    next.backend.shutdown();
  });

  it.each([false, true])("preserves delegated permission, parent snooze and saved Holds across restart (secondary=%s)", async secondary => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const parent = (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id;
    t.backend.sendMessage(parent, "hello");
    await waitFor(() => t.statusOf(parent) === "idle", "parent");
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
    await t.send(id, "conflictpr");
    await t.backend.refreshLinks(id);
    await t.backend.setPermissionMode(parent, "plan");
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.results(id)).toHaveLength(2);
    t.backend.snoozeThread(parent, 60);
    await t.backend.setPermissionMode(parent, "bypassPermissions");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)?.links[0].conflictResolution?.attempts ?? 0).toBe(0);
    const other = secondary ? await t.backend.createAssistant({ profile: { name: "Planner", instructions: "" } }) : undefined;
    const home = other?.assistantId;
    const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory(home).version, {
      action: "save", id: null, note: { category: "Holds", text: "Pause work", why: "", when: "", expiresOn: "2000-01-01", projectId: t.project.id, threadId: id },
    }, home);
    if (other) {
      expect(home).toBeTruthy();
      expect(t.backend.getAssistantMemory().entries).toEqual([]);
      await t.send(other.id, "hello");
      await t.backend.startNewSession(other.id);
      await waitFor(() => t.results(other.id).length === 3 && t.statusOf(other.id) === "idle", "handoff");
    }
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.unsnoozeThread(parent);
    await next.backend.refreshLinks(id);
    expect(next.thread(id)?.links[0].conflictResolution?.attempts ?? 0).toBe(0);
    next.store.setWatch(parent, id, ["pr"], Date.now());
    expect(next.backend.unwatchThread(parent, id)).toBe(true);
    const remove = { action: "delete" as const, id: saved.entries[0].id };
    if (secondary) expect(() => next.backend.changeAssistantMemory(saved.version, remove, home)).toThrow(/changed/);
    next.backend.changeAssistantMemory(secondary ? next.backend.getAssistantMemory(home).version : saved.version, remove, home);
    await next.backend.refreshLinks(id);
    const link = next.thread(id)!.links[0];
    expect(link.conflictResolution).toMatchObject({ attempts: 0, paused: true });
    await next.backend.setConflictResolution(id, link.id, true);
    await next.backend.refreshLinks(id);
    await waitFor(() => next.thread(id)?.links[0].conflictResolution?.attempts === 1, "permitted");
    next.backend.shutdown();
  });

  it("alerts plan threads on new conflicts with known targets", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    await t.backend.setPermissionMode(id, "plan");
    await t.backend.updateSettings({ resolveConflicts: true });
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.thread(id)?.attentionAt).not.toBeNull();
    t.backend.shutdown();
  });

  it("defers exhaustion until an awake observation", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    t.backend.markThreadSeen(id);
    t.backend.snoozeThread(id, 60);
    for (let i = 0; i < 3; i++) {
      expect(t.store.claimConflict(ref, id)).toBe(true);
      t.store.finishConflict(id, true);
    }
    const reports = () => t.backend.getEvents(id).filter(({ event }) => event.kind === "error" && event.text.includes("three attempts"));
    await t.backend.refreshLinks(id);
    expect(reports()).toHaveLength(0);
    // Not until GitHub has said how the last attempt went.
    expect(t.thread(id)!.links[0]).not.toHaveProperty("conflictGivenUp");
    t.backend.unsnoozeThread(id);
    await t.backend.refreshLinks(id);
    expect(reports()).toHaveLength(1);
    expect(t.thread(id)!.links[0]).toMatchObject({ conflictGivenUp: true });
    expect(t.thread(id)?.attentionAt).not.toBeNull();
    t.backend.shutdown();
  });

  it("recovers interrupted conflict work without replay and honors the remaining budget after restart", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: true });
    t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.refreshLinks(id);
    await waitFor(() => next.thread(id)?.links[0].conflictResolution?.blocked === true, "existing conflict");
    next.backend.shutdown();
    next.store.pauseConflict(ref, false);
    expect(next.store.claimConflict(ref, id)).toBe(true);
    next.store.updateThread(id, { status: "running" });
    const recovered = await makeBackend(t.dir, { github: t.github });
    await recovered.backend.resumeInterrupted();
    await recovered.backend.refreshLinks(id);
    expect(recovered.runnersCreated()).toBe(0);
    const link = recovered.thread(id)!.links[0];
    expect(link.conflictResolution).toMatchObject({ attempts: 2, blocked: true });
    await recovered.backend.setConflictResolution(id, link.id, true);
    await waitFor(() => recovered.thread(id)?.links[0].conflictResolution?.attempts === 3, "explicit restart");
    recovered.backend.shutdown();
  });

  it("spends no conflict attempts through a snooze and checks the live conflict on wake", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.send(id, "conflictpr");
    t.backend.snoozeThread(id, 60);
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(true);
    expect(t.link(id, ref)?.conflictResolution?.attempts ?? 0).toBe(0);
    t.backend.unsnoozeThread(id);
    await waitFor(() => t.link(id, ref)?.conflictResolution?.attempts === 1, "wake conflict");
    t.backend.shutdown();
  });

  it("refuses plan mode, ambiguous ownership, dropped work, and dirty checkouts", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    await t.backend.setPermissionMode(id, "plan");
    await t.send(id, "conflictpr");
    const refresh = () => t.backend.refreshLinks(id);
    const state = () => t.link(id, ref)?.conflictResolution;
    const resume = () => t.backend.setConflictResolution(id, t.link(id, ref)!.id, true);
    await refresh();
    expect(state()).toBeUndefined();
    const other = await t.start();
    const duplicate = await t.backend.addLink(other, ref, "implementing");
    await t.backend.setPermissionMode(id, "auto");
    await refresh();
    expect(state()).toMatchObject({ paused: true, attempts: 0 });
    t.backend.removeLink(other, duplicate.id);
    const checkout = t.thread(id)!.cwd;
    const subdir = join(checkout, "subdir");
    mkdirSync(subdir);
    t.store.updateThread(id, { cwd: subdir });
    writeFileSync(join(checkout, "unsaved"), "mine");
    await resume();
    expect(state()).toMatchObject({ paused: true, attempts: 0 });
    rmSync(join(checkout, "unsaved"));
    await resume();
    expect(state()?.attempts).toBe(1);
    t.backend.shutdown();
  });

  it("keeps a newer hold on re-link and waits for a shared checkout to be idle", async () => {
    const t = await ghProject();
    const id = await t.start("openpr", "local");
    const { ref, number } = t.pr(id);
    const link = () => t.link(id, ref)!;
    await t.backend.setConflictResolution(id, link().id, true);
    t.backend.removeLink(id, link().id);
    await t.send(id, "pause conflict resolution");
    await t.backend.addLink(id, ref, "implementing");
    expect(link().conflictResolution?.paused).toBe(true);
    const other = await t.start("hello", "local", "auto");
    const head = sh(t.clone, "rev-parse", "HEAD");
    t.github.setStatus("acme/app", number, { head, conflicts: true, target: {
      branch: sh(t.clone, "branch", "--show-current"), repo: "acme/app", base: "release", baseHead: "base",
    } });
    const alias = join(t.dir, "checkout-alias");
    symlinkSync(t.clone, alias);
    t.store.updateThread(other, { cwd: alias });
    t.backend.sendMessage(other, "tool");
    await waitFor(() => t.statusOf(other) === "awaiting-approval", "checkout busy");
    await t.backend.setConflictResolution(id, link().id, true);
    expect(link().conflictResolution?.attempts).toBe(0);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => t.statusOf(other) === "idle", "checkout available");
    await t.backend.refreshLinks(id);
    expect(link().conflictResolution?.attempts).toBe(1);
    t.backend.shutdown();
  });

  it("releases the conflict claim when the session exits without a result", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.send(id, "conflictpr");
    await t.backend.updateSettings({ resolveConflicts: true });
    const runner = t.runners.at(-1)!;
    vi.spyOn(runner, "send").mockImplementationOnce(() => { void runner.stop(); });
    await t.backend.refreshLinks(id);
    await waitFor(() => !!t.link(id, ref)?.conflictResolution?.blocked, "aborted conflict");
    expect(t.store.resetConflict(ref)).toBe(true);
    t.backend.shutdown();
  });

  it("never lets a dismissed clean snapshot clear another implementer's budget", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref, number } = t.pr(id);
    t.backend.removeLink(id, t.link(id, ref)!.id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    expect(t.store.claimConflict(ref, "other")).toBe(true);
    t.store.finishConflict("other", false);
    await t.backend.refreshLinks(id);
    expect(t.store.claimConflict(ref, "other")).toBe(false);
    t.backend.shutdown();
  });

  it.each(["assistant", "ordinary"])("keeps a saved Hold on a deleted worker when a standalone worker takes over (%s)", async role => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.backend.createAssistant({});
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    const previous = await t.start("hello", "local");
    const coordinator = role === "assistant" ? t.store.getAssistantThread()!.id : await t.start("coordinator", "local");
    t.backend.watchThread(coordinator, previous, ["finished"]);
    t.backend.watchThread(coordinator, id, ["finished"]);
    const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
      action: "save", id: null, note: { category: "Holds", text: "Pause release", why: "", when: "",
        projectId: t.project.id, threadId: previous },
    });
    await t.backend.deleteThread(previous, false);
    await t.send(id, "conflictpr");
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.conflictResolution?.attempts ?? 0).toBe(0);
    t.backend.changeAssistantMemory(saved.version, { action: "delete", id: saved.entries[0].id });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.conflictResolution?.attempts).toBe(1);
    t.backend.shutdown();
  });


  it.each(["eligible", "hold", "paused", "interrupted", "settled worker", "permission", "provider"])(
    "checks conflict repair without waking a settled parent (%s)", async scenario => {
      const t = await ghProject({ watchBatchMs: 10 });
      await t.backend.updateSettings({ resolveConflicts: false, providers: ["claude", "codex"] });
      const parent = await t.start("coordinate", "local");
      const { id } = await t.backend.createThread({
        projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions",
        provider: "codex",
      }, parent);
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
      await t.backend.refreshLinks(id);
      t.backend.watchThread(parent, id, ["pr", "finished"]);
      await t.backend.settleThread(parent);
      const before = t.backend.getEvents(parent);
      const settledAt = t.thread(parent)!.settledAt;
      expect(settledAt).not.toBeNull();
      await t.send(id, "conflictpr");
      await t.backend.refreshLinks(id);
      const { ref } = t.pr(id);
      const link = () => t.link(id, ref)!;
      switch (scenario) {
        case "hold":
          await t.backend.createAssistant({});
          t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
            action: "save", id: null, note: { category: "Holds", text: "Pause work", why: "", when: "",
              projectId: t.project.id, threadId: id },
          });
          break;
        case "paused": await t.backend.setConflictResolution(id, link().id, false); break;
        case "interrupted": before.push(t.store.appendEvent(parent, { kind: "interrupted" })); break;
        case "settled worker": await t.backend.settleThread(id); break;
        case "permission": t.store.updateThread(parent, { permissionMode: "auto" }); break;
        case "provider":
          await t.backend.updateSettings({ providers: ["codex"] });
          expect(t.thread(id)?.provider).toBe("codex");
          expect(t.thread(parent)?.provider).toBe("claude");
          break;
      }
      await t.backend.updateSettings({ resolveConflicts: true });
      await t.backend.refreshLinks(id);
      if (scenario === "eligible") {
        await waitFor(() => link().conflictResolution?.blocked === true, "worker finished repair turn");
        expect(t.results(id)).toHaveLength(3);
      }
      expect(link().conflictResolution?.attempts ?? 0).toBe(scenario === "eligible" ? 1 : 0);
      await new Promise(resolve => setTimeout(resolve, 30)); // let any watch batch flush
      expect(t.backend.getEvents(parent)).toEqual(before);
      expect(t.thread(parent)).toMatchObject({ settledAt, status: "idle" });
      await t.backend.shutdown();
    },
  );

  describe("a conflict automatic resolution can't start on", () => {
    const setUp = async (child: boolean, { watch = child, assistant = false, fake = undefined as FakeRunnerOptions | undefined } = {}) => {
      const t = await ghProject({ watchBatchMs: 10 }, fake);
      const parent = assistant ? (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id : child ? await t.start("coordinate", "local") : undefined;
      if (assistant) await t.send(parent!, "hello"); // Only a running session can start a worker.
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
      await t.backend.refreshLinks(id);
      if (parent && watch) t.backend.watchThread(parent, id, ["pr"]);
      const refresh = () => t.backend.refreshLinks(id);
      /** GitHub reports the PR the worker's checkout is on as conflicting (or not). */
      const conflict = (ref: string, conflicts = true) => t.github.setStatus("acme/app", parseGitHubRef(ref)!.number, { conflicts,
        head: sh(t.thread(id)!.worktreePath!, "rev-parse", "HEAD"), target: { repo: "acme/app", branch: t.thread(id)!.branch!, base: "main", baseHead: "base" } });
      const told = () => parent ? t.backend.getEvents(parent).filter(e => e.event.kind === "user" && /conflict/.test(e.event.text)).length : 0;
      const alerts = () => t.events.filter(e => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
      const attempts = (ref: string) => t.link(id, ref)?.conflictResolution?.attempts ?? 0;
      const fail = async (thread: string) => {
        t.backend.sendMessage(thread, "fail");
        await waitFor(() => t.statusOf(thread) === "error", "the failed turn");
        t.backend.markThreadSeen(thread);
      };
      /** Starts a check of the PR, which just started to conflict, and waits until it has GitHub's answer and is reading the checkout with Git. */
      const reading = async () => {
        const { ref } = t.pr(id);
        conflict(ref);
        const check = refresh();
        await waitFor(() => t.link(id, ref)?.pr?.conflicts === true, "GitHub's answer");
        return { check };
      };
      return { ...t, id, parent, refresh, conflict, told, alerts, attempts, fail, reading, ref: t.pr(id).ref };
    };

    it.each(["merged", "open"] as const)("still starts when the worker has another PR (%s)", async state => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Other", state });
      await t.backend.addLink(t.id, "acme/app#77", "implementing");
      await t.refresh();
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      expect(t.told()).toBe(0);
      await t.backend.shutdown();
    });

    it("tells the coordinator and the user about one on a PR the worker isn't on", async () => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Lower", state: "open", status: { head: "other", checks: "passing", running: 0, failed: [], unresolved: 0, review: null, conflicts: false } });
      await t.backend.addLink(t.id, "acme/app#77", "implementing");
      await t.refresh();
      t.github.setStatus("acme/app", 77, { conflicts: true, target: { repo: "acme/app", branch: "lower", base: "main", baseHead: "base" } });
      for (let i = 0; i < 3; i++) await t.refresh();
      await waitFor(() => t.told() === 1, "the coordinator's news");
      expect(t.alerts()).toBe(1);
      expect(t.attempts("acme/app#77")).toBe(0);
      expect(t.link(t.id, "acme/app#77")?.conflictResolution?.paused).toBe(true);
      expect(t.backend.getEvents(t.id).filter(({ event }) => event.kind === "error" && event.text.startsWith("Paused conflict resolution for acme/app#77."))).toHaveLength(1);
      await t.backend.shutdown();
    });

    it("is reported for a PR linked by itself that isn't on the thread's branch", async () => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Lower", state: "open", status: { head: "other", checks: "passing", running: 0, failed: [], unresolved: 0, review: null, conflicts: false } });
      const link = await t.backend.addLink(t.id, "acme/app#77", "implementing");
      t.store.saveLink({ ...t.store.getLink(link.id)!, source: "auto" });
      await t.refresh();
      await t.fail(t.id);
      t.github.setStatus("acme/app", 77, { conflicts: true, target: { repo: "acme/app", branch: "lower", base: "main", baseHead: "base" } });
      await t.refresh();
      await waitFor(() => t.told() === 1, "the coordinator's news");
      expect(t.alerts()).toBe(1);
      await t.backend.shutdown();
    });

    it("isn't reported again once told as usual, until the link or thread starts afresh", async () => {
      const t = await setUp(true);
      await t.backend.updateSettings({ resolveConflicts: false });
      t.backend.sendMessage(t.id, "fail");
      await waitFor(() => t.statusOf(t.id) === "error", "the failed turn");
      t.conflict(t.ref);
      await t.refresh();
      await waitFor(() => t.told() === 1, "the usual news");
      await t.backend.updateSettings({ resolveConflicts: true });
      for (let i = 0; i < 2; i++) await t.refresh();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(t.told()).toBe(1);
      const { id: link } = t.link(t.id, t.ref)!;
      expect(t.store.getValue("toldConflicts")).toEqual([link]);
      t.backend.removeLink(t.id, link);
      expect(t.store.getValue("toldConflicts")).toEqual([]);
      await t.backend.shutdown();
    });

    it("keeps held news that the follow-up was cancelled", async () => {
      const t = await setUp(true);
      const item = (key: string) => ({ event: "pr" as const, source: t.ref, key, line: key, urgent: true });
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("stalled"));
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("conflicts"));
      expect(t.backend["watchDelivery"]["heldNews"].map(row => row.key)).toEqual(["stalled"]);
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("merged"));
      expect(t.backend["watchDelivery"]["heldNews"].map(row => row.key)).toEqual(["merged"]);
      await t.backend.shutdown();
    });

    it.each(["failed worker", "worker that fails later", "failed coordinator", "standalone"] as const)("is reported once, and again only for a new conflict (%s)", async scenario => {
      const t = await setUp(scenario !== "standalone");
      if (scenario === "worker that fails later") {
        // The conflict appears while the worker is busy, which passes by itself.
        t.backend.sendMessage(t.id, "slow fail");
        await waitFor(() => t.statusOf(t.id) === "running", "a running turn");
        t.conflict(t.ref);
        await t.refresh();
        expect([t.told(), t.alerts()]).toEqual([0, 0]);
        await waitFor(() => t.statusOf(t.id) === "error", "the failed turn");
      } else {
        await t.fail(scenario === "failed coordinator" ? t.parent! : t.id);
        t.conflict(t.ref);
      }
      const reports = t.parent ? 1 : 0;
      await t.refresh();
      await waitFor(() => t.told() === reports && (!t.parent || t.statusOf(t.parent) === "idle"), "the coordinator's turn on the news");
      for (let i = 0; i < 2; i++) await t.refresh();
      expect([t.told(), t.alerts()]).toEqual([reports, 1]);
      // The news got a failed coordinator going again, so resolution can start.
      expect(t.attempts(t.ref)).toBe(scenario === "failed coordinator" ? 1 : 0);

      // Remembered across a restart.
      expect(t.store.getValue("toldConflicts")).toHaveLength(1);
      await waitFor(() => t.statusOf(t.id) !== "running", "the worker's turn");
      t.conflict(t.ref, false);
      await t.refresh();
      expect(t.store.getValue("toldConflicts")).toEqual([]);
      if (scenario !== "failed coordinator") {
        t.conflict(t.ref);
        await t.refresh();
        await waitFor(() => t.told() === 2 * reports, "news of the new conflict");
        expect(t.alerts()).toBe(2);
      }
      await t.backend.shutdown();
    });

    it.each(["worker", "coordinator"] as const)("waits while the %s is stopped, waiting or changing", async who => {
      // Unwatched, since news of the conflict would start a turn too.
      const t = await setUp(true, { watch: false });
      t.conflict(t.ref);
      for (const [name, start] of Object.entries(busyWith(t.backend, who === "worker" ? t.id : t.parent!))) {
        const end = start();
        await t.refresh();
        expect([name, t.attempts(t.ref), t.statusOf(t.id)]).toEqual([name, 0, "idle"]);
        end();
      }
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits if the thread is stopped, waiting or changing by the time its checkout was read", async () => {
      const t = await setUp(false);
      for (const [name, start] of Object.entries(busyWith(t.backend, t.id))) {
        const { check } = await t.reading();
        const end = start();
        await check;
        expect([name, t.attempts(t.ref), t.statusOf(t.id)]).toEqual([name, 0, "idle"]);
        end();
        t.conflict(t.ref, false);
        await t.refresh();
      }
      await (await t.reading()).check;
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("starts nothing if Nimis quits while the checkout is read", async () => {
      const t = await setUp(false);
      const { check } = await t.reading();
      const closed = t.backend.shutdown();
      await Promise.all([check, closed]);
      expect(t.attempts(t.ref)).toBe(0);
      expect(t.runnersCreated()).toBe(1);
    });

    it("spends no attempt while plan usage has stopped work", async () => {
      const t = await setUp(false);
      await t.backend.updateSettings({ usageStopPercent: 1 });
      t.conflict(t.ref);
      await t.refresh();
      expect([t.attempts(t.ref), t.statusOf(t.id)]).toEqual([0, "idle"]);
      await t.backend.updateSettings({ usageStopPercent: null });
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits until a permission change is confirmed", async () => {
      const t = await setUp(false);
      t.conflict(t.ref);
      let confirm!: () => void;
      const confirmed = new Promise<void>(resolve => (confirm = resolve));
      vi.spyOn(t.runners.at(-1)!, "setPermissionMode").mockImplementationOnce(async mode => { await confirmed; return mode; });
      const change = t.backend.setPermissionMode(t.id, "auto");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(0);
      confirm();
      await change;
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits while the coordinator is a disabled assistant", async () => {
      const t = await setUp(true, { watch: false, assistant: true });
      await t.backend.manageAssistant(t.parent!, "disable");
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(0);
      await t.backend.manageAssistant(t.parent!, "enable");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it.each(["permissions", "conflict setting", "snooze"] as const)("is looked at afresh if its %s changed while its checkout was read", async what => {
      const t = await setUp(false);
      await t.reading();
      // The next look begins once this one is over. Its answer is held, so it can't start a turn yet.
      let release!: () => void;
      t.github.hold = new Promise(resolve => (release = resolve));
      const asked = t.github.queries.length;
      switch (what) {
        case "permissions": await t.backend.setPermissionMode(t.id, "auto"); break;
        case "conflict setting":
          await t.backend.updateSettings({ resolveConflicts: false });
          await t.backend.updateSettings({ resolveConflicts: true });
          break;
        case "snooze":
          t.backend.snoozeThread(t.id, 60);
          t.backend.unsnoozeThread(t.id);
          break;
      }
      const next = t.refresh();
      await waitFor(() => t.github.queries.length > asked, "the next look");
      expect(t.attempts(t.ref)).toBe(0);
      t.github.hold = null;
      release();
      await next;
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it.each(["stopping", "deleting"] as const)("holds once the user is %s its coordinator", async how => {
      // Deleting one holds the workers it started. Stopping it also holds the PRs it follows on others' workers.
      const t = await setUp(how === "deleting", { watch: false });
      const coordinator = t.parent ?? await t.start("coordinate", "local");
      if (how === "stopping") {
        t.backend.watchThread(coordinator, t.id, ["finished"]);
        await t.backend.interruptThread(coordinator);
      } else await t.backend.deleteThread(coordinator, false);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.link(t.id, t.ref)?.conflictResolution).toMatchObject({ paused: true, attempts: 0 });
      await t.backend.setConflictResolution(t.id, t.link(t.id, t.ref)!.id, true);
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits, and is reported once, after its coordinator was stopped while waiting for a report, until that thread's next message", async () => {
      let finish!: () => void;
      const finished = new Promise<void>(resolve => (finish = resolve));
      const t = await setUp(true, { watch: false, fake: { backgroundRuns: () => finished, reportsBackground: () => false } });
      await t.backend.setPermissionMode(t.parent!, "bypassPermissions");
      await t.send(t.parent!, "background");
      finish();
      await waitFor(() => t.statusOf(t.parent!) === "running", "the wait for the report");
      await t.backend.interruptThread(t.parent!);
      t.conflict(t.ref);
      // The Stop paused this too; the user allows it again.
      await t.backend.setConflictResolution(t.id, t.link(t.id, t.ref)!.id, true);
      for (let i = 0; i < 2; i++) await t.refresh();
      expect([t.attempts(t.ref), t.alerts()]).toEqual([0, 1]);
      await t.backend.shutdown();
      const next = await makeBackend(t.dir, { github: t.github });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      const attempts = () => next.thread(t.id)!.links.find(link => link.ref === t.ref)?.conflictResolution?.attempts ?? 0;
      expect([attempts(), next.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")]).toEqual([0, []]);
      const turns = next.results(t.parent!).length;
      next.backend.sendMessage(t.parent!, "carry on");
      await waitFor(() => next.results(t.parent!).length > turns && next.statusOf(t.parent!) === "idle", "the message's turn");
      await next.backend.refreshLinks(t.id);
      expect(attempts()).toBe(1);
      await next.backend.shutdown();
    });

    it("leaves the thread failed if its session can't start", async () => {
      const t = await setUp(false);
      await t.backend.shutdown();
      t.conflict(t.ref);
      const next = await makeBackend(t.dir, { github: t.github, runner: () => { throw new Error("no agent here"); } });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      expect(next.thread(t.id)).toMatchObject({ status: "error", error: "no agent here" });
      expect(next.thread(t.id)!.links[0].conflictResolution).toMatchObject({ attempts: 1, blocked: true });
      await next.backend.shutdown();
    });

    it("can only be turned on or off from the thread with the link", async () => {
      const t = await setUp(false);
      const other = await t.start("hello", "local");
      const link = t.link(t.id, t.ref)!;
      await expect(t.backend.setConflictResolution(other, link.id, false)).rejects.toThrow(/Unknown link/);
      expect(t.link(t.id, t.ref)?.conflictResolution).toBeUndefined();
      await t.backend.shutdown();
    });

    it("isn't reported again after a restart", async () => {
      const t = await setUp(false);
      await t.fail(t.id);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.alerts()).toBe(1);
      t.backend.markThreadSeen(t.id);
      await t.backend.shutdown();
      const next = await makeBackend(t.dir, { github: t.github });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      expect(next.statusOf(t.id)).toBe("error");
      expect(next.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toEqual([]);
      await next.backend.shutdown();
    });
  });

  it.each([false, true])("resolves existing conflicts independently of CI notes (child=%s)", async child => {
    const t = await ghProject();
    expect(t.backend.getSettings().resolveConflicts).toBe(true);
    await t.backend.updateSettings({ notifyPrActivity: true, resolveConflicts: false });
    const parent = child ? (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id : undefined;
    if (parent) {
      t.backend.sendMessage(parent, "hello");
      await waitFor(() => t.statusOf(parent) === "idle", "parent ready");
    }
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first turn");
    await t.backend.refreshLinks(id);
    const { ref, number } = t.pr(id);
    const link = () => t.link(id, ref)!;
    const pause = (on: boolean) => t.backend.setConflictResolution(id, link().id, !on);
    const refresh = () => t.backend.refreshLinks(id);
    const attempts = () => link().conflictResolution?.attempts ?? 0;
    await t.send(id, "conflictpr");
    await refresh();
    expect(attempts()).toBe(0);
    await pause(true);
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.send(id, "ordinary follow-up");
    await refresh();
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: null });
    await pause(false);
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await refresh();
    await waitFor(() => link().conflictResolution?.blocked === true, "decision escalated");
    await refresh();
    expect(attempts()).toBe(1);
    const messages = t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.includes("now conflicts") ? [event.text] : []);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Resolve the conflict preserving both sides");
    expect(messages[0]).toContain("CONFLICT_RETRY");
    expect(messages[0]).not.toMatch(/respect holds|never merge|push within|infer approval/i);
    // The timeline shows a short summary, not the instructions.
    const note = t.backend.getEvents(id).findLast(({ event }) => event.kind === "user" && event.text === messages[0])!.event as { text: string };
    expect(describeInput(note)).toMatchObject({ kind: "notice", heading: "Merge conflict", warning: true });
    t.runners.at(-1)!.conflictReply = "CONFLICT_RETRY";
    await pause(false);
    await waitFor(() => attempts() === 3 && t.statusOf(id) === "idle", "retry limit");
    await refresh();
    expect(attempts()).toBe(3);
    expect(t.backend.getEvents(id).filter(({ event }) => event.kind === "error" && event.text.includes("three attempts"))).toHaveLength(1);
    t.github.setStatus("acme/app", number, { conflicts: false });
    await refresh();
    expect(attempts()).toBe(0);
    await t.send(id, "pause conflict resolution");
    await t.send(id, "ordinary message");
    t.github.setStatus("acme/app", number, { conflicts: true });
    await refresh();
    expect(link().conflictResolution?.paused).toBe(true);
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { head: "someone-else" });
    await pause(false);
    expect(link().conflictResolution?.paused).toBe(true);
    expect(attempts()).toBe(0);
    t.backend.shutdown();
  });

  it("keeps an open PR's checks and reviews on its link, and drops them once it's merged", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr).toEqual({ head: "c1", checks: "pending", failed: [], running: 2, review: "review-required", unresolved: 0, conflicts: false });
    const failed = [{ name: "test", url: "https://ci.example/1", summary: "2 tests failed" }];
    t.github.setStatus("acme/app", number, { checks: "failing", failed, running: 0, review: "changes-requested", unresolved: 3 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr).toEqual({ head: "c1", checks: "failing", failed, running: 0, review: "changes-requested", unresolved: 3, conflicts: false });
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links[0].pr?.checks).toBe("failing");
    // The first turn's asynchronous retitle also emits thread-updated.
    await waitFor(() => t.thread(id)?.titledAtTurn === 1, "first turn title");
    // The same answer again changes nothing.
    const updates = t.events.length;
    await t.backend.refreshLinks(id);
    expect(t.events.slice(updates).filter((e) => e.type === "thread-updated")).toEqual([]);
    // Off by default: nothing was sent to the thread.
    expect(t.backend.getSettings().notifyPrActivity).toBe(false);
    expect(t.backend.getEvents(id).filter((e) => e.event.kind === "user")).toHaveLength(1);
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)).toMatchObject({ state: "merged", pr: null });
    t.backend.shutdown();
  });

  async function reviewProject(backend: BackendOptions = {}, fake?: FakeRunnerOptions) {
    const t = await ghProject({ watchBatchMs: 20, ...backend }, fake);
    const id = await t.start("hello", "local", "auto");
    const refs = ["acme/app#5", "acme/app#6", "acme/app#7"];
    for (const [i, ref] of refs.entries()) {
      t.github.put("acme/app", { kind: "github-pr", number: i + 5, title: "Change", state: "open" });
      await t.backend.addLink(id, ref, "reviewing");
    }
    await t.backend.refreshLinks(id);
    const enable = (n: number, on = true) => t.backend.setAutoReview(id, t.link(id, refs[n - 5])!.id, on);
    const push = (n: number, head: string | null) => t.github.setStatus("acme/app", n, { head });
    const notes = (backend = t.backend) => backend.getEvents(id).flatMap(({ event }) =>
      event.kind === "user" && event.text.startsWith(NIMIS_NOTE) ? [event.text] : []);
    return { ...t, id, enable, push, notes, refresh: () => t.backend.refreshLinks(id) };
  }

  it("baselines fresh heads at opt-in even when an older request is still in flight", async () => {
    const t = await reviewProject();
    t.push(5, "old");
    await t.refresh();
    t.github.queries.length = 0;
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const slow = t.refresh();
    await waitFor(() => t.github.queries.length > 0, "refresh started");
    t.push(5, "before-opt-in");
    const enabled = t.enable(5);
    t.github.hold = null;
    release();
    await Promise.all([slow, enabled]);
    await t.refresh();
    expect(t.notes()).toEqual([]);
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBe("before-opt-in");
    t.push(5, "pushed");
    await Promise.all([t.refresh(), t.refresh()]);
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    expect(t.notes()).toHaveLength(1);
    expect(t.notes()[0]).toContain("before-opt-in -> pushed");
    t.backend.shutdown();
  });

  it("keeps deferred heads across restart, ignores a reverted push and drops disabled PRs", async () => {
    const t = await reviewProject();
    for (const n of [5, 6, 7]) t.push(n, "a");
    await t.refresh();
    for (const n of [5, 6, 7]) await t.enable(n);
    t.backend.sendMessage(t.id, "slow");
    t.backend.sendMessage(t.id, "queued");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.statusOf(t.id) === "idle", "stopped");
    for (const n of [5, 6, 7]) t.push(n, "b");
    await t.refresh();
    await t.enable(7, false);
    expect(t.notes()).toEqual([]);
    t.backend.shutdown();

    const again = await makeBackend(t.dir, { github: t.github });
    t.push(6, "a");
    await again.backend.refreshLinks(t.id);
    expect(t.notes(again.backend)).toEqual([]);
    again.backend.resumeQueue(t.id);
    await waitFor(() => t.notes(again.backend).length === 1 && again.statusOf(t.id) === "idle", "deferred review");
    expect(t.notes(again.backend)[0]).toContain("#5: a -> b");
    expect(t.notes(again.backend)[0]).not.toMatch(/#6|#7/);
    again.backend.shutdown();
  });

  // Each of these holds a re-review by itself.
  const HOLD_REVIEWS = ["yet to answer a message", "running background work", "waiting for approval", "with a paused queue", "waiting to be resumed", "switching sessions"] as const;
  it(`starts no re-review while the thread is ${HOLD_REVIEWS.join(", ")}`, async () => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.push(5, "b");
    const busy = busyWith(t.backend, t.id);
    for (const name of HOLD_REVIEWS) {
      const end = busy[name]();
      await t.refresh();
      expect([name, t.notes()]).toEqual([name, []]);
      end();
    }
    await t.refresh();
    await waitFor(() => t.notes().length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes()[0]).toContain("#5: a -> b");
    t.backend.shutdown();
  });

  it("tells a thread about its PR only once it has answered and isn't switching sessions", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", t.pr(id).number, { unresolved: 1 });
    const notes = () => [...t.queued(id), ...t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.text] : [])]
      .filter(text => text.startsWith(NIMIS_NOTE)).length;
    const busy = busyWith(t.backend, id);
    for (const name of ["yet to answer a message", "switching sessions"] as const) {
      const end = busy[name]();
      await t.backend.refreshLinks(id);
      expect([name, notes()]).toEqual([name, 0]);
      end();
    }
    await t.backend.refreshLinks(id);
    expect(notes()).toBe(1);
    t.backend.shutdown();
  });

  it("doesn't ask GitHub about a thread being deleted", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const asked = t.github.queries.length;
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const runner = t.runners.at(-1)!;
    const stop = runner.stop.bind(runner);
    vi.spyOn(runner, "stop").mockImplementationOnce(() => held.then(stop));
    const deleted = t.backend.deleteThread(id, false);
    await t.backend.refreshLinks(id);
    expect(t.github.queries.length).toBe(asked);
    release();
    await deleted;
    expect(t.thread(id)).toBeUndefined();
    t.backend.shutdown();
  });

  it("follows the worktree's branch without moving the thread up the list", async () => {
    const t = await ghProject();
    const id = await t.start();
    sh(t.thread(id)!.worktreePath!, "checkout", "-qb", "elsewhere");
    t.store.updateThread(id, { updatedAt: 1 });
    await t.backend.refreshLinks(id);
    expect(t.thread(id)).toMatchObject({ branch: "elsewhere", updatedAt: 1 });
    // Not once Nimis is quitting.
    await t.backend.shutdown();
    sh(t.thread(id)!.worktreePath!, "checkout", "-qb", "later");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("elsewhere");
  });

  it("drops an answer from before the thread woke", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.snoozeThread(id, 60);
    t.github.setStatus("acme/app", number, { conflicts: true });
    let release!: () => void;
    t.github.hold = new Promise(resolve => (release = resolve));
    const asked = t.github.queries.length;
    const check = t.backend.refreshLinks(id);
    await waitFor(() => t.github.queries.length > asked, "the check asking GitHub");
    t.github.setStatus("acme/app", number, { conflicts: false });
    t.backend.unsnoozeThread(id);
    t.github.hold = null;
    release();
    await check;
    expect(t.link(id, ref)?.pr?.conflicts).toBe(false);
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toEqual([]);
    t.backend.shutdown();
  });

  it("tells a thread after a restart what it couldn't be told while snoozed", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, resolveConflicts: false });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const other = await t.start("openpr");
    await t.backend.refreshLinks(other);
    t.backend.markThreadSeen(other);
    for (const thread of [id, other]) t.backend.snoozeThread(thread, 60);
    t.github.setStatus("acme/app", t.pr(id).number, { unresolved: 1 });
    t.github.setStatus("acme/app", t.pr(other).number, { conflicts: true });
    await t.backend.refreshLinks();
    t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    const notes = () => next.backend.getEvents(id).filter(({ event }) => event.kind === "user" && event.text.startsWith(NIMIS_NOTE)).length;
    expect(notes()).toBe(0);
    for (const thread of [id, other]) next.backend.unsnoozeThread(thread);
    await next.backend.refreshLinks();
    await waitFor(() => notes() === 1, "the note about the comment");
    expect(next.events.flatMap(e => e.type === "thread-attention" && e.reason === "pr-conflict" ? [e.threadId] : [])).toEqual([other]);
    next.backend.shutdown();
  });

  it("tells a thread what a legacy PR report said when its queue is resumed, without another refresh", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    // Already seen, so GitHub has nothing new to say about it.
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    await t.backend.refreshLinks(id);
    await t.backend.updateSettings({ notifyPrActivity: true });
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.resumeQueue(id);
    const notes = () => next.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.startsWith(NIMIS_NOTE) ? [event.text] : []);
    await waitFor(() => notes().length === 1, "the note, once GitHub was asked");
    expect(notes()[0]).toContain(`acme/app#${number}`);
    next.backend.shutdown();
  });

  it("keeps nothing to catch up on or tell for a deleted thread", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const [reopened, snoozed] = [await t.start("openpr"), await t.start("openpr")];
    await t.backend.refreshLinks();
    t.backend.snoozeThread(snoozed, 60);
    t.github.setStatus("acme/app", t.pr(snoozed).number, { unresolved: 1 });
    await t.backend.refreshLinks();
    await t.backend.settleThread(reopened);
    t.github.failWith = new Error("offline");
    t.backend.unsettleThread(reopened);
    await t.backend.refreshLinks(reopened);
    const kept = () => [t.store.getValue<[string, unknown][]>("watchBaselines.v1"), t.store.getValue<[string, unknown][]>("untoldPr")].map(rows => rows?.map(([key]) => key));
    expect(kept()).toEqual([[reopened], [t.thread(snoozed)!.links[0].id]]);
    for (const id of [reopened, snoozed]) await t.backend.deleteThread(id, false);
    expect(kept()).toEqual([[], []]);
    t.backend.shutdown();
  });

  it("records the entire review batch before notifying the session", async () => {
    const t = await reviewProject();
    for (const n of [5, 6]) {
      t.push(n, "a");
      await t.enable(n);
    }
    await t.refresh();
    const heads: string[][] = [];
    const runner = t.runners[0];
    const send = runner.send.bind(runner);
    vi.spyOn(runner, "send").mockImplementation((...args) => {
      heads.push(t.thread(t.id)!.links.flatMap((link) => link.reviewHead ?? []));
      send(...args);
    });
    for (const n of [5, 6]) t.push(n, "b");
    await t.refresh();
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    expect(heads).toEqual([["b", "b"]]);
    t.backend.shutdown();
  });

  it.each(["next message", "restart"] as const)("holds a re-review after a Stop until the thread's next message, then reviews only the latest push (%s)", async when => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.statusOf(t.id) === "idle", "stopped");
    for (const head of ["b", "c"]) {
      t.push(5, head);
      await t.refresh();
      expect([head, t.notes(), t.link(t.id, "acme/app#5")?.reviewHead]).toEqual([head, [], "a"]);
    }
    let { backend } = t;
    if (when === "restart") {
      t.backend.shutdown();
      ({ backend } = await makeBackend(t.dir, { github: t.github }));
      await backend.resumeInterrupted();
      await backend.refreshLinks(t.id);
      expect(t.notes(backend)).toEqual([]);
    }
    t.push(5, "d");
    // Its turn's end looks at GitHub by itself.
    backend.sendMessage(t.id, "carry on");
    await waitFor(() => t.notes(backend).length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes(backend)[0]).toContain("#5: a -> d");
    await backend.refreshLinks(t.id);
    expect(t.notes(backend)).toHaveLength(1);
    backend.shutdown();
  });

  describe("holds a re-review after a Stop that leaves no stopped turn, until the thread's next message", () => {
    /** Pushes to a followed PR while the thread is stopped, in both runs of Nimis, then sends the thread a message. */
    const check = async (t: Awaited<ReturnType<typeof reviewProject>>) => {
      expect([t.statusOf(t.id), t.backend.getEvents(t.id).some(({ event }) => event.kind === "interrupted")]).toEqual(["idle", false]);
      t.push(5, "b");
      await t.refresh();
      expect(t.notes()).toEqual([]);
      await t.backend.shutdown();
      const { backend, results } = await makeBackend(t.dir, { github: t.github });
      await backend.resumeInterrupted();
      t.push(5, "c");
      await backend.refreshLinks(t.id);
      expect([t.statusOf(t.id), t.notes(backend)]).toEqual(["idle", []]);
      const turns = results(t.id).length;
      backend.sendMessage(t.id, "carry on");
      await waitFor(() => results(t.id).length === turns + 2 && t.statusOf(t.id) === "idle", "the message's turn and the re-review");
      expect(t.notes(backend)).toEqual([expect.stringContaining("#5: a -> c")]);
      await backend.shutdown();
    };
    const waitingForReport = async (ownTurnWaitMs: number) => {
      let finish!: () => void;
      const finished = new Promise<void>(resolve => (finish = resolve));
      const t = await reviewProject({ ownTurnWaitMs }, { backgroundRuns: () => finished, reportsBackground: () => false });
      await t.backend.setPermissionMode(t.id, "bypassPermissions");
      t.push(5, "a");
      await t.enable(5);
      await t.send(t.id, "background");
      finish();
      await waitFor(() => t.statusOf(t.id) === "running", "the wait for the report");
      return t;
    };

    it("while it waited for its report on background work", async () => {
      const t = await waitingForReport(60_000);
      await t.backend.interruptThread(t.id);
      await check(t);
    });

    it("even if that report comes later and finishes", async () => {
      const t = await waitingForReport(1000);
      await t.backend.interruptThread(t.id);
      await new Promise(resolve => setTimeout(resolve, 1050)); // Nimis stops one that begins before the wait would have ended.
      const turns = t.results(t.id).length;
      feedSdk(t.backend, t.id, { type: "assistant", uuid: "report", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "It finished." }] } });
      feedSdk(t.backend, t.id, { type: "result", uuid: "end", session_id: "s", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
      expect(t.results(t.id)).toHaveLength(turns + 1);
      await check(t);
    });

    it("while a background sub-agent waited for approval", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "agents");
      await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "awaiting-approval", "the sub-agent's approval");
      await t.backend.interruptThread(t.id);
      await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
      await check(t);
    });

    it("just as its turn finished", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "hello");
      vi.spyOn(t.runners.at(-1)!, "interrupt").mockResolvedValue(); // Too late to stop it.
      await t.backend.interruptThread(t.id);
      await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "idle", "the turn's end");
      await check(t);
    });

    it("before Nimis resumed it after a restart", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "slow");
      await waitFor(() => t.statusOf(t.id) === "running", "busy");
      await t.backend.shutdown();
      const { backend } = await makeBackend(t.dir, { github: t.github });
      await backend.interruptThread(t.id);
      await check({ ...t, backend, notes: (b = backend) => t.notes(b), refresh: () => backend.refreshLinks(t.id) });
    });

    it("from the linked desktop that started it", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "slow");
      await waitFor(() => t.statusOf(t.id) === "running", "busy");
      await t.backend.stopDesktopWorker(t.id);
      await check(t);
    });
  });

  it("holds turns about PRs again once a rollback to before a Stop is undone, whichever threads were stopped meanwhile", async () => {
    const t = await ghProject();
    const [id, other] = [await t.start("hello", "local"), await t.start("hello", "local")];
    const conflicts = t.backend["conflicts"];
    const first = t.store.lastEventSequence(id);
    await t.send(id, "again");
    conflicts.holdTurns(id);
    const back = t.store.rollBack(id, { to: first, prompt: "again" }, { provider: "claude", model: null, sessionId: "copy", from: "s", note: "" });
    expect(conflicts.mustWait(id)).toBe(false);
    conflicts.holdTurns(other);
    t.store.undoRollback(id, back.seq);
    expect(conflicts.mustWait(id)).toBe(true);
    // Only a deleted thread's hold is forgotten.
    await t.backend.deleteThread(id, false);
    conflicts.holdTurns(other);
    expect(t.store.getValue<[string, number][]>("heldPrTurns")!.map(([held]) => held)).toEqual([other]);
    await t.backend.shutdown();
  });

  it("holds a re-review for a thread whose turn was cut off by a quit and not resumed, until its next message", async () => {
    const t = await reviewProject();
    await t.backend.updateSettings({ resumeOnLaunch: false });
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    let { backend } = t;
    for (const head of ["b", "c"]) {
      // Once cut off, a second restart doesn't end the wait.
      await backend.shutdown();
      ({ backend } = await makeBackend(t.dir, { github: t.github }));
      await backend.resumeInterrupted();
      t.push(5, head);
      await backend.refreshLinks(t.id);
      expect([head, t.statusOf(t.id), t.notes(backend)]).toEqual([head, "idle", []]);
    }
    backend.sendMessage(t.id, "carry on");
    await waitFor(() => t.notes(backend).length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes(backend)[0]).toContain("#5: a -> c");
    await backend.shutdown();
  });

  it("re-reviews as usual once a turn Nimis resumed after a restart is done", async () => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    await t.backend.shutdown();
    const second = await makeBackend(t.dir, { github: t.github });
    const turns = second.results(t.id).length;
    await second.backend.resumeInterrupted();
    await waitFor(() => {
      for (const { id } of second.backend.pendingApprovals()) second.backend.resolveApproval(id, true);
      return second.results(t.id).length > turns && second.statusOf(t.id) === "idle";
    }, "the resumed turn");
    expect(second.eventKinds(t.id)).toContain("resumed");
    await second.backend.shutdown();
    const third = await makeBackend(t.dir, { github: t.github });
    t.push(5, "b");
    await third.backend.refreshLinks(t.id);
    await waitFor(() => t.notes(third.backend).length === 1 && third.statusOf(t.id) === "idle", "the re-review");
    await third.backend.shutdown();
  });

  it.each(["confirmed", "refused"] as const)("holds a re-review until a permission change is %s, then reviews only the latest push", async outcome => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    vi.spyOn(t.runners.at(-1)!, "setPermissionMode").mockImplementationOnce(async mode => {
      await answered;
      if (outcome === "refused") throw new Error("not now");
      return mode;
    });
    const change = t.backend.setPermissionMode(t.id, "plan");
    for (const head of ["b", "c"]) {
      t.push(5, head);
      await t.refresh();
      expect([head, t.notes(), t.link(t.id, "acme/app#5")?.reviewHead]).toEqual([head, [], "a"]);
    }
    answer();
    if (outcome === "refused") await expect(change).rejects.toThrow("not now");
    else await change;
    await t.refresh();
    await waitFor(() => t.notes().length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes()[0]).toContain("#5: a -> c");
    await t.refresh();
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("asks re-reviews to post on the PR, never push, only with postReReviews on", async () => {
    const t = await reviewProject();
    await t.backend.updateSettings({ postReReviews: true });
    await t.enable(5);
    t.push(5, "base");
    await t.refresh();
    t.push(5, "next");
    await t.refresh();
    await waitFor(() => t.notes().length === 1, "posting re-review");
    expect(t.notes()[0]).toMatch(/^From Nimis: Re-review to post .*acme\/app#5: base -> next.*Post new findings on the PR.*Never approve, merge, push/s);
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    // Turned off again, the next re-review only reports.
    await t.backend.updateSettings({ postReReviews: false });
    t.push(5, "last");
    await t.refresh();
    await waitFor(() => t.notes().length === 2, "read-only re-review");
    expect(t.notes()[1]).toMatch(/^From Nimis: Read-only re-review .*acme\/app#5: next -> last/s);
    expect(t.notes()[1]).not.toContain("Post new findings");
    await waitFor(() => t.statusOf(t.id) === "idle", "second re-review");
    // A thread in plan mode can't post, so it only reports even with posting on.
    await t.backend.updateSettings({ postReReviews: true });
    t.store.updateThread(t.id, { permissionMode: "plan" });
    t.push(5, "planned");
    await t.refresh();
    await waitFor(() => t.notes().length === 3, "plan-mode re-review");
    expect(t.notes()[2]).toMatch(/^From Nimis: Read-only re-review .*acme\/app#5: last -> planned/s);
    await waitFor(() => t.statusOf(t.id) === "idle", "third re-review");
    t.backend.shutdown();
  });

  it("baselines opted-in PRs, batches pushes and reports the review to finished watchers", async () => {
    const t = await reviewProject();
    const watcher = await t.start("hello", "local");
    t.backend.watchThread(watcher, t.id, ["finished"]);
    await t.enable(5);
    await t.enable(6);
    for (const n of [5, 6, 7]) t.push(n, "base");
    await t.refresh();
    t.push(5, null);
    t.github.setStatus("acme/app", 6, { unresolved: 3, review: "changes-requested" });
    await t.refresh();
    expect(t.notes()).toEqual([]);
    for (const n of [5, 6, 7]) t.push(n, "next");
    await t.refresh();
    await waitFor(() => t.results(watcher).length === 2, "finished watcher");
    expect(t.notes()).toHaveLength(1);
    expect(t.notes()[0]).toContain("acme/app#5: base -> next");
    expect(t.notes()[0]).toContain("acme/app#6: base -> next");
    expect(t.notes()[0]).not.toContain("#7");
    expect(t.notes()[0]).toContain("Read-only re-review");
    expect(t.notes()[0]).toContain("Verify heads and prior findings");
    expect(t.notes()[0]).toContain("Report here.");
    expect(t.notes()[0]).toContain("under 300 characters");
    expect(t.thread(t.id)?.permissionMode).toBe("auto");
    await t.refresh();
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();

    const again = await makeBackend(t.dir, { github: t.github });
    await again.backend.refreshLinks(t.id);
    expect(t.notes(again.backend)).toHaveLength(1);
    t.push(5, "base"); // Force-pushed back to a previous commit.
    await again.backend.refreshLinks(t.id);
    await waitFor(() => again.statusOf(t.id) === "idle", "re-review");
    expect(t.notes(again.backend)[1]).toContain("next -> base");
    again.backend.shutdown();
  });

  it("defers while busy or paused, drops unlinked and role-changed PRs and reviews only the latest push", async () => {
    const t = await reviewProject();
    const { id, backend } = t;
    for (const n of [5, 6, 7]) t.push(n, "a");
    await t.refresh();
    for (const n of [5, 6, 7]) await t.enable(n);
    backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "busy");
    for (const n of [5, 6, 7]) t.push(n, "b");
    await t.refresh();
    expect(t.queued(id)).toEqual([]);
    backend.sendMessage(id, "queued");
    await backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "stopped");
    t.push(5, "c");
    await t.refresh();
    expect(t.notes()).toEqual([]);
    backend.removeLink(id, t.link(id, "acme/app#6")!.id);
    backend.setLinkRole(id, t.link(id, "acme/app#7")!.id, "implementing");
    backend.resumeQueue(id);
    await waitFor(() => t.notes().length === 1 && t.statusOf(id) === "idle", "review after queue");
    expect(t.notes()[0]).toContain("#5: a -> c");
    expect(t.notes()[0]).not.toMatch(/#6|#7/);
    backend.shutdown();
  });

  it("skips pushes while off or settled and never wakes for closed PRs", async () => {
    const t = await reviewProject();
    await t.enable(5);
    t.push(5, "a");
    await t.refresh();
    await t.enable(5, false);
    t.push(5, "b");
    await t.refresh();
    await t.enable(5);
    await t.backend.settleThread(t.id);
    t.push(5, "c");
    await t.refresh();
    t.backend.unsettleThread(t.id);
    await t.refresh();
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBe("c");
    t.push(5, "d");
    t.github.setState("acme/app", 5, "closed");
    await t.refresh();
    expect(t.notes()).toEqual([]);
    t.github.setState("acme/app", 5, "open");
    await t.refresh();
    await waitFor(() => t.statusOf(t.id) === "idle", "reopened review");
    expect(t.notes()[0]).toContain("c -> d");
    t.github.setState("acme/app", 5, "merged");
    await t.refresh();
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBeUndefined();
    await expect(t.enable(5)).rejects.toThrow(/merged/);
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("cannot opt in dismissed, cross-thread, or implementing links and never restores opt-in on relink", async () => {
    const t = await reviewProject();
    const link = t.link(t.id, "acme/app#5")!;
    const other = await t.start("hello", "local");
    await expect(t.backend.setAutoReview(other, link.id, true)).rejects.toThrow(/Unknown link/);
    await expect(t.enable(5, "false" as unknown as boolean)).rejects.toThrow(/on or off/);
    await t.enable(5);
    t.backend.removeLink(t.id, link.id);
    await expect(t.backend.setAutoReview(t.id, link.id, true)).rejects.toThrow(/linked PR/);
    await t.backend.addLink(t.id, link.ref, "reviewing");
    expect(t.link(t.id, link.ref)?.reviewHead).toBeUndefined();
    await t.enable(5);
    await t.backend.addLink(t.id, link.ref, "implementing", "agent");
    expect(t.link(t.id, link.ref)?.reviewHead).toBeUndefined();
    await expect(t.enable(5)).rejects.toThrow(/reviewing/);
    t.backend.shutdown();
  });

  it("tells a thread about failed checks and new review comments on the PR it implements, once each, when that's on", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    const notes = () => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE) ? [e.event.text] : []));
    /** Looks at GitHub, then waits for any turn that started to end. */
    const refresh = async () => {
      await t.backend.refreshLinks(id);
      await waitFor(() => t.statusOf(id) === "idle", "the turn");
    };
    // The first status nimis sees (checks running, after the turn that opened it) is where it starts from.
    await refresh();
    expect(t.link(id, ref)?.pr?.checks).toBe("pending");
    expect(notes()).toEqual([]);
    // One check failed, but another still runs: nothing yet.
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "lint", url: null, summary: null }], running: 1 });
    await refresh();
    expect(notes()).toEqual([]);
    // Once it's done, both failures in one note.
    t.github.setStatus("acme/app", number, { failed: [{ name: "lint", url: null, summary: "see other/lib#45" }, { name: "test", url: "https://ci.example/1", summary: "2 tests failed" }], running: 0 });
    await refresh();
    expect(notes()).toHaveLength(1);
    // What CI said isn't taken as something the thread works on.
    expect(t.link(id, "other/lib#45")).toBeUndefined();
    expect(notes()[0]).toContain(`Checks failed on PR ${ref}:\n  - \`lint\`: see other/lib#45\n  - \`test\`: 2 tests failed (https://ci.example/1)`);
    // Unchanged: nothing more, even after the turn the note started looked at GitHub again.
    await refresh();
    expect(notes()).toHaveLength(1);
    // The same checks failing on a new push is news.
    t.github.setStatus("acme/app", number, { head: "c2" });
    await refresh();
    expect(notes()).toHaveLength(2);
    expect(notes()[1]).toContain("`lint`");
    // Review comments and a request for changes.
    t.github.setStatus("acme/app", number, { review: "changes-requested", unresolved: 2 });
    await refresh();
    expect(notes()).toHaveLength(3);
    expect(notes()[2]).toContain(`New review comments on PR ${ref}: a reviewer requested changes; 2 new unresolved review threads.`);
    // Fewer unresolved comments isn't news.
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    await refresh();
    expect(notes()).toHaveLength(3);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about a PR's failures and comments from before nimis first saw them", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("hello");
    t.github.put("acme/app", {
      kind: "github-pr",
      number: 5,
      title: "Already failing",
      state: "open",
      status: { head: "a", checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: "changes-requested", unresolved: 3 },
    });
    await t.backend.addLink(id, "acme/app#5", "implementing");
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr).toMatchObject({ checks: "failing", review: "changes-requested", unresolved: 3 });
    expect(users()).toBe(before);
    // What changes from there is news.
    t.github.setStatus("acme/app", 5, { unresolved: 4 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about a PR nimis only guessed it implements, until someone says it does", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "A colleague's", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0 } });
    const id = await t.start("this broke our build, fixes #7", "local");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "implementing", source: "auto", pr: { unresolved: 0 } });
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.github.setStatus("acme/app", 7, { unresolved: 2 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#7")?.pr?.unresolved).toBe(2);
    expect(users()).toBe(before);
    // Marked as implementing by the user: news from then on.
    t.backend.setLinkRole(id, t.link(id, "acme/app#7")!.id, "implementing");
    t.github.setStatus("acme/app", 7, { unresolved: 3 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("doesn't let a note jump ahead of a paused queue", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    // Stopped with a message queued: the queue waits for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    expect(users()).toBe(before);
    expect(t.statusOf(id)).toBe("idle");
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    expect(t.backend.getEvents(id).some((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE))).toBe(true);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about PRs it's reviewing, and doesn't wake a snoozed one", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.backend.setLinkRole(id, t.link(id, ref)!.id, "reviewing");
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.checks).toBe("failing");
    expect(users()).toBe(before);
    // Implementing again. The review waits until wake.
    t.backend.setLinkRole(id, t.link(id, ref)!.id, "implementing");
    t.backend.snoozeThread(id, 60);
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before);
    expect(t.thread(id)!.snoozedUntil).not.toBeNull();
    t.backend.unsnoozeThread(id);
    await waitFor(() => users() === before + 1, "deferred review");
    t.backend.shutdown();
  });

  it("doesn't tell a thread taken back from settled about what happened while it was settled", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    await t.backend.settleThread(id);
    t.github.setStatus("acme/app", number, { review: "changes-requested", unresolved: 3, checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    // Seen now, as where things start from.
    expect(t.link(id, ref)?.pr).toMatchObject({ review: "changes-requested", unresolved: 3 });
    expect(users()).toBe(before);
    // What happens from here on is news again.
    t.github.setStatus("acme/app", number, { unresolved: 4 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("shows a PR's new status while its thread can't take a note, and tells it later", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    const cwd = t.thread(id)!.cwd;
    rmSync(cwd, { recursive: true, force: true });
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    // The chip shows it at once; the thread hears about it once it can.
    expect(t.link(id, ref)?.pr?.review).toBe("changes-requested");
    expect(users()).toBe(before);
    t.github.setStatus("acme/app", number, { unresolved: 2 });
    await t.backend.refreshLinks(id);
    expect(users()).toBe(before);
    // Removed and added back meanwhile: it starts afresh, so there's nothing to tell.
    const linkId = t.link(id, ref)!.id;
    t.backend.removeLink(id, linkId);
    await t.backend.addLink(id, ref);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.unresolved).toBe(2);
    t.github.setStatus("acme/app", number, { unresolved: 3 });
    await t.backend.refreshLinks(id);
    mkdirSync(cwd);
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    const notes = t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE) ? [e.event.text] : []));
    // One note, with what happened since the link was added back.
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(": 1 new unresolved review thread.");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });
});

describe("projectPath", () => {
  it("takes a full path, or one from the home folder, as typed on a phone", () => {
    expect(projectPath("~")).toBe(homedir());
    expect(projectPath("~/code/app/")).toBe(join(homedir(), "code", "app"));
    expect(projectPath("  /x/y  ")).toBe("/x/y");
    expect(projectPath("/x/../y")).toBe("/y");
  });

  it("refuses a path it would have to guess the start of", () => {
    for (const typed of ["app", "./app", "~other/app", "", "   "]) expect(() => projectPath(typed), typed).toThrow(/full path/);
    // From a device's JSON, anything can arrive.
    expect(() => projectPath(42 as unknown as string)).toThrow(/full path/);
  });
});

describe("threadModel", () => {
  const settings = { defaultModel: "claude-sonnet-5-5" };

  it("takes the model asked for, or Settings' default, with the provider it belongs to", () => {
    expect(threadModel({}, settings)).toEqual({ provider: "claude", model: "claude-sonnet-5-5" });
    expect(threadModel({ model: "claude-haiku-5-5" }, settings)).toEqual({ provider: "claude", model: "claude-haiku-5-5" });
    expect(threadModel({ provider: "claude" }, settings)).toEqual({ provider: "claude", model: "claude-sonnet-5-5" });
    // A model nimis doesn't list yet is the default provider's.
    expect(threadModel({ model: "claude-next-1" }, settings)).toEqual({ provider: "claude", model: "claude-next-1" });
  });

  it("keeps a fork on its parent's provider and model", () => {
    expect(threadModel({}, settings, { provider: "claude", model: "claude-opus-5-5" })).toEqual({ provider: "claude", model: "claude-opus-5-5" });
    expect(threadModel({ model: "claude-haiku-5-5" }, settings, { provider: "claude", model: "claude-opus-5-5" })).toEqual({ provider: "claude", model: "claude-haiku-5-5" });
  });

  it("falls back from a project's model to the global one, then the provider's own", () => {
    // Project model Claude, global model Codex, asked for Codex: the global Codex model.
    expect(threadModel({ provider: "codex" }, settings, undefined, "gpt-6.2-sol")).toEqual({ provider: "codex", model: "gpt-6.2-sol" });
    expect(threadModel({ provider: "codex" }, settings, undefined, "claude-opus-5-5").model).toBe("gpt-6.3-astra");
    expect(threadModel({}, settings, undefined, "gpt-6.2-sol")).toEqual({ provider: "claude", model: "claude-sonnet-5-5" });
  });

  it("refuses a provider nimis doesn't have", () => {
    expect(() => threadModel({ provider: "nope" as never }, settings)).toThrow(/isn't a provider Nimis can run threads with/);
  });
});

describe("the utility model", () => {
  it("names threads with the model Settings give, Haiku until they say otherwise", async () => {
    const titler = new FakeTitler({ timeScale: 0.02 });
    const generate = vi.spyOn(titler, "generate");
    const t = await makeProject({ titler });
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "fix the flaky test", workspace: "local" });
    await waitFor(() => t.thread(first.id)?.titleSource === "auto", "the first name");
    expect((generate.mock.calls.at(-1) as unknown[])[2]).toEqual({ provider: "claude", model: "claude-haiku-5-5" });
    await t.backend.updateSettings({ utilityModel: "claude-sonnet-5-5" });
    generate.mockClear();
    await t.backend.regenerateTitle(first.id);
    expect((generate.mock.calls.at(-1) as unknown[])[2]).toEqual({ provider: "claude", model: "claude-sonnet-5-5" });
    t.backend.shutdown();
  });
});

describe("the providers turned on", () => {
  it("starts with Claude Code alone, and won't start threads of a provider that's off", async () => {
    const t = await makeProject({ backend: { findAgent: (p) => (p === "codex" ? "/opt/codex" : null) } });
    expect(t.backend.getSettings().providers).toEqual(["claude"]);
    expect(t.backend.providerStatus()).toEqual([
      { provider: "claude", installed: false, path: null },
      { provider: "codex", installed: true, path: "/opt/codex" },
    ]);
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", model: "gpt-6-sol" })).rejects.toThrow(/Codex is turned off/);
    await expect(t.backend.updateSettings({ defaultModel: "gpt-6-sol" })).rejects.toThrow(/turned off/);

    await t.backend.updateSettings({ providers: ["codex", "claude"] });
    expect(t.backend.getSettings().providers).toEqual(["claude", "codex"]);
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", model: "gpt-6-sol" });
    expect(thread).toMatchObject({ provider: "codex", model: "gpt-6-sol" });
    t.backend.shutdown();
  });

  it("moves the default and utility models to a provider that's on, and keeps one on", async () => {
    const t = await makeProject();
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.updateSettings({ providers: ["codex"] });
    expect(t.backend.getSettings()).toMatchObject({ providers: ["codex"], defaultModel: "gpt-6.3-astra", utilityModel: "gpt-6-luna" });
    await expect(t.backend.updateSettings({ providers: [] })).rejects.toThrow(/at least one/);
    await expect(t.backend.updateSettings({ providers: ["nope" as never] })).rejects.toThrow(/at least one/);
    t.backend.shutdown();
  });

  it("forks a Codex thread in its own worktree at the selected completed turn", async () => {
    const t = await makeProject();
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const reply = t.backend.getEvents(thread.id).findLast((e) => e.event.kind === "reply");
    const end = t.backend.getEvents(thread.id).findLast(e => e.event.kind === "turn-end")!;
    await waitFor(() => !!t.store.turnCommit(thread.id, end.seq), "record commit");
    const before = sh(t.repo, "rev-parse", "HEAD");
    commit(t.repo, "later.txt", "later");
    t.backend.sendMessage(thread.id, "later");
    await waitFor(() => t.results(thread.id).length === 2, "next turn");
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "carry on", workspace: "local", fork: { threadId: thread.id, seq: reply!.seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "fork");
    const child = t.thread(fork.id)!;
    expect(child).toMatchObject({ provider: "codex", workspace: "worktree", forkedFrom: {
      commit: before, sessionId: t.thread(thread.id)!.sessionId, codexTurnId: end.event.kind === "turn-end" && end.event.codexTurnId,
    } });
    expect(child.forkedFrom?.codexTurnId).toBeTruthy();
    expect(child.sessionId).not.toBe(t.thread(thread.id)!.sessionId);
    expect(sh(child.cwd, "rev-parse", "HEAD")).toBe(before);
    t.store.saveTurnCommit(thread.id, end.seq, "f".repeat(40));
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "local",
      fork: { threadId: thread.id, seq: reply!.seq } })).rejects.toThrow(/commit.*gone/);
    const db = new DatabaseSync(join(t.dir, "nimis.db"));
    db.prepare("DELETE FROM turn_commits WHERE thread_id = ?").run(thread.id);
    db.close();
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "local",
      fork: { threadId: thread.id, seq: reply!.seq } })).rejects.toThrow(/No commit was recorded/);
    t.backend.shutdown();
  });
});
