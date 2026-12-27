import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { replyText, type Thread } from "@shared/types";
import { buildItems, currentTurnStart } from "../renderer/src/timelineItems";
import type { AgentRunner, RunnerHooks } from "./runner";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { commit, makeBackend, makeClone, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { Backend, projectPath, threadModel } from "./backend";
import { MIGRATIONS, Store } from "./db";
import { feedSdk } from "../test/sdkEvents";
import { threadBase } from "../test/threadBase";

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

  it.each(["ignored", "partial", "failed hook"])("keeps a thread when cancellation can't remove the new worktree (%s)", async (kind) => {
    const t = await makeProject();
    commit(t.repo, ".gitignore", ".env\n");
    mkdirSync(join(t.repo, "locked"));
    commit(t.repo, "locked/file", "tracked\n");
    const ready = join(t.dir, "ready");
    writeFileSync(join(t.repo, ".git/hooks/post-checkout"), `#!/bin/sh
${kind === "partial" ? "chmod 555 locked" : "echo local > .env"}
pwd > "${ready}"
for i in $(seq 1 200); do test -e "${ready}" || break; sleep 0.05; done
${kind === "failed hook" ? "exit 1" : ""}
`, { mode: 0o755 });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => existsSync(ready) && !!readFileSync(ready, "utf8").trim(), "the checkout hook");
    const path = readFileSync(ready, "utf8").trim();
    const deletion = t.backend.deleteThread(id, false);
    rmSync(ready);
    if (kind === "failed hook") {
      await expect(deletion).rejects.toThrow(/leftover files/);
      expect(t.thread(id)).toMatchObject({ worktreePath: null, status: "error", cleanupBlocked: expect.stringContaining(basename(path)) });
      expect(readFileSync(join(path, ".env"), "utf8")).toBe("local\n");
      return;
    }
    if (kind === "partial") {
      try {
        await expect(deletion).rejects.toThrow(/leftover files/);
        expect(t.thread(id)).toMatchObject({ worktreePath: null, status: "error", cleanupBlocked: expect.stringContaining(basename(path)) });
        expect(() => t.backend.sendMessage(id, "go")).toThrow(/no worktree/);
      } finally {
        chmodSync(join(path, "locked"), 0o755);
      }
      return;
    }
    await expect(deletion).rejects.toThrow(/ignored or untracked files/);
    const thread = t.thread(id)!;
    expect(thread.status).toBe("error");
    expect(existsSync(join(thread.worktreePath!, ".env"))).toBe(true);
    expect(t.runnersCreated()).toBe(0);
    await t.backend.deleteThread(id, false);
    expect(existsSync(join(thread.worktreePath!, ".env"))).toBe(true);
  });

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
    // A tracked folder git can't delete: git forgets the worktree, then fails on the files.
    const locked = join(path, "out", "locked");
    mkdirSync(locked, { recursive: true });
    commit(path, "out/locked/f", "x\n");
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

  it("Stop and pause closes an unread steer and holds later input", async () => {
    const t = await localThread("slow one");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.steer(t.created.id, "slow follow-up");
    t.backend.sendMessage(t.created.id, "later");
    await t.backend.interruptThread(t.created.id, { pauseQueue: true });
    await waitFor(() => t.results(t.created.id).length === 1, "the stopped turn");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.results(t.created.id)[0]).toMatchObject({ ok: false });
    expect(t.results(t.created.id)[0].answers).toHaveLength(2);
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
    const { phoneQuietHours, snoozeMinutes } = backend.getSettings();
    await backend.updateSettings({
      phoneQuietHours: { ...phoneQuietHours, start: "21:00" },
      snoozeMinutes: [...snoozeMinutes, 40],
    });
    const saved = await backend.updateSettings({
      phoneQuietHours: { ...phoneQuietHours, end: "09:00" },
      snoozeMinutes: snoozeMinutes.slice(1),
    }, { phoneQuietHours, snoozeMinutes });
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
