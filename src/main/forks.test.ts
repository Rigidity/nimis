import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { nimisMcp } from "./mcp";
import { realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forkPoints } from "@shared/forks";
import { commit, makeBackend, makeProject, makeRepo, sh, waitFor } from "../test/helpers";

type Test = Awaited<ReturnType<typeof makeProject>>;

/** Sends a message to an idle thread and waits for the turn to end. */
async function turn(t: Test, threadId: string, text: string): Promise<void> {
  const results = t.results(threadId).length;
  t.backend.sendMessage(threadId, text);
  await waitFor(() => t.results(threadId).length > results && t.statusOf(threadId) === "idle", `the turn "${text}"`);
}

/** The thread's fork points, once the commit of each has been recorded. */
async function recordedPoints(t: Test, threadId: string) {
  const points = forkPoints(t.backend.getEvents(threadId));
  await waitFor(() => points.every((p) => t.store.turnCommit(threadId, p.resultSeq) !== null), "the turns' commits to be recorded");
  return points;
}

/** A worktree thread with two finished turns and a commit made in between, and its fork points. */
async function twoTurns(direct = false) {
  const t = await makeProject();
  const parent = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "worktree", ...(direct && { fromUser: true as const }) });
  await waitFor(() => t.statusOf(parent.id) === "idle", "the first turn");
  const worktree = t.thread(parent.id)!.worktreePath!;
  const before = sh(worktree, "rev-parse", "HEAD");
  await recordedPoints(t, parent.id);
  commit(worktree, "later.txt", "later\n");
  await turn(t, parent.id, "second");
  const points = await recordedPoints(t, parent.id);
  return { t, parent, worktree, before, after: sh(worktree, "rev-parse", "HEAD"), points };
}

/** Amends the parent's last commit, so only the reflog (and any fork) still has the one forked from. */
function rewriteLastCommit(t: Pick<Test, "repo">, worktree: string): void {
  commit(worktree, "later.txt", "amended\n");
  sh(worktree, "reset", "-q", "--soft", "HEAD~2");
  sh(worktree, "commit", "-qm", "Amended");
  sh(t.repo, "reflog", "expire", "--expire=now", "--all");
}

const setupLines = (t: Pick<Test, "backend">, threadId: string) => t.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "setup" ? [e.event.text] : []));

// Each test sets up several worktree threads, which takes a while on a busy machine.
describe("forking a thread", { timeout: 60_000 }, () => {
  it("keeps the fresh fork prompt direct without inheriting user consent", async () => {
    const { t, parent, points } = await twoTurns(true);
    const { id } = await t.backend.createThread({
      projectId: t.project.id, prompt: "slow ship docs", fromUser: true,
      workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq },
    });
    const assistant = await t.backend.createAssistant({});
    t.backend.watchThread(assistant.id, id, ["finished"]);
    await waitFor(() => t.statusOf(id) === "running", "fork ready");
    expect(t.backend.getEvents(id).filter(e => e.event.kind === "user" && e.event.fromUser).map(e => e.event))
      .toMatchObject([{ text: "slow ship docs" }]);
    expect(t.backend["directTurn"](id)).toBe(true);
    await waitFor(() => t.statusOf(id) === "idle", "fork done");
    expect(t.backend["watchNews"].has(assistant.id)).toBe(false);
    expect(t.backend.getEvents(assistant.id).some(e => e.event.kind === "user")).toBe(false);
    t.backend.shutdown();
  });

  it("records the commit each finished turn ended on", async () => {
    const { t, parent, before, after, points } = await twoTurns();
    expect(points.map((p) => t.store.turnCommit(parent.id, p.resultSeq))).toEqual([before, after]);
  });

  it("starts the fork's branch from the parent's commit at that reply, and its session from the parent's, cut off after it", async () => {
    const { t, parent, before, points } = await twoTurns();
    const parentEvents = t.backend.getEvents(parent.id).length;
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "try it another way", workspace: "local", fork: { threadId: parent.id, seq: points[0].seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");

    const stored = t.thread(fork.id)!;
    // Always a worktree of its own, never the parent's or the project folder.
    expect(stored.workspace).toBe("worktree");
    expect(stored.worktreePath).toBeTruthy();
    expect(stored.worktreePath).not.toBe(t.thread(parent.id)!.worktreePath);
    expect(sh(stored.worktreePath!, "rev-parse", "HEAD")).toBe(before);
    expect(stored.forkedFrom).toEqual({ threadId: parent.id, seq: points[0].seq, sessionId: points[0].sessionId, messageUuid: points[0].uuid, commit: before, cwds: [t.thread(parent.id)!.cwd] });
    expect(setupLines(t, fork.id)[0]).toMatch(/^Forked from “.*”\. Its branch starts from \w+, the commit that thread was on when the reply was written\. Uncommitted changes aren't carried over\.$/);
    // Branched from that commit without fetching the default branch.
    expect(setupLines(t, fork.id).join("\n")).not.toMatch(/Fetching/);

    // The session forks from the parent's, cut off after the reply; the fake agent says so.
    const runner = t.runnerThreads.at(-1)!;
    expect(runner.id).toBe(fork.id);
    expect(runner.sessionId).toBeNull();
    expect(runner.forkedFrom).toMatchObject({ sessionId: points[0].sessionId, messageUuid: points[0].uuid });
    const reply = t.backend.getEvents(fork.id).flatMap((e) => (e.event.kind === "reply" ? [e.event] : []));
    expect(JSON.stringify(reply)).toContain(`carrying on from session ${points[0].sessionId}`);
    // It's a session of its own from then on.
    expect(t.thread(fork.id)!.sessionId).toBeTruthy();
    expect(t.thread(fork.id)!.sessionId).not.toBe(points[0].sessionId);

    // The parent is left as it was.
    expect(t.backend.getEvents(parent.id)).toHaveLength(parentEvents);
    expect(t.thread(parent.id)!.forkedFrom).toBeNull();
  });

  it("keeps the fork in the parent's project, with the model, permission mode and effort it's given", async () => {
    const { t, parent, points } = await twoTurns();
    const other = await t.backend.addProject(makeRepo(join(t.dir, "other")));
    const fork = await t.backend.createThread({
      projectId: other.id,
      prompt: "again",
      workspace: "worktree",
      model: "claude-haiku-5-5",
      permissionMode: "plan",
      effort: "high",
      fork: { threadId: parent.id, seq: points[1].seq },
    });
    expect(t.thread(fork.id)).toMatchObject({ model: "claude-haiku-5-5", permissionMode: "plan", effort: "high", projectId: parent.projectId });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    // A worktree of the parent's repository, at the parent's commit.
    expect(sh(t.thread(fork.id)!.worktreePath!, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(realpathSync(join(t.repo, ".git")));
  });

  it("starts from the parent's current commit, and says so, when the one at that reply is gone or wasn't recorded", async () => {
    const { t, parent, after, points } = await twoTurns();
    t.store.saveTurnCommit(parent.id, points[0].resultSeq, "0123456789abcdef0123456789abcdef01234567");
    const gone = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq } });
    expect(gone.forkedFrom!.commit).toBe(after);
    expect(setupLines(t, gone.id)[0]).toMatch(/The commit it was on when the reply was written \(0123456\) is gone, so its branch starts from \w+, the commit that thread is on now\./);

    new DatabaseSync(join(t.dir, "nimis.db")).prepare("DELETE FROM turn_commits WHERE thread_id = ?").run(parent.id);
    const unrecorded = await t.backend.createThread({ projectId: t.project.id, prompt: "b", workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq } });
    expect(unrecorded.forkedFrom!.commit).toBe(after);
    expect(setupLines(t, unrecorded.id)[0]).toMatch(/No commit was recorded when the reply was written, so its branch starts from \w+, the commit that thread is on now\./);
    await waitFor(() => t.statusOf(gone.id) === "idle" && t.statusOf(unrecorded.id) === "idle", "the forks' first turns");
    expect(sh(t.thread(gone.id)!.worktreePath!, "rev-parse", "HEAD")).toBe(after);
  });

  it("refuses a point that isn't the end of a finished turn, and a thread that doesn't exist", async () => {
    const t = await makeProject();
    const parent = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(parent.id) === "idle", "the first turn");
    t.backend.sendMessage(parent.id, "please fail");
    await waitFor(() => t.statusOf(parent.id) === "error", "the turn to fail");
    const events = t.backend.getEvents(parent.id);
    const userSeq = events.find((e) => e.event.kind === "user")!.seq;
    const threads = t.backend.listThreads().length;
    // A failed turn's reply isn't a fork point either; src/shared/forks.test.ts covers that, since the fake agent's failed turns have none.
    for (const seq of [userSeq, 9999]) {
      await expect(t.backend.createThread({ projectId: t.project.id, prompt: "x", workspace: "worktree", fork: { threadId: parent.id, seq } })).rejects.toThrow(/only be forked from/);
    }
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "x", workspace: "worktree", fork: { threadId: "nope", seq: 1 } })).rejects.toThrow(/Unknown thread/);
    expect(t.backend.listThreads()).toHaveLength(threads);
  });

  it("forks a thread in the project folder into a worktree from the folder's commit", async () => {
    const t = await makeProject();
    const parent = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(parent.id) === "idle", "the first turn");
    const [point] = await recordedPoints(t, parent.id);
    expect(t.store.turnCommit(parent.id, point.resultSeq)).toBe(sh(t.repo, "rev-parse", "HEAD"));
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "other", workspace: "local", fork: { threadId: parent.id, seq: point.seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    expect(t.thread(fork.id)!.worktreePath).toBeTruthy();
    expect(t.thread(fork.id)!.cwd).not.toBe(t.repo);
  });

  it("forks a parent whose worktree was removed from the recorded commit, and refuses when that's gone too", async () => {
    const { t, parent, after, worktree, points } = await twoTurns();
    sh(t.repo, "worktree", "remove", "--force", worktree);
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    expect(sh(t.thread(fork.id)!.worktreePath!, "rev-parse", "HEAD")).toBe(after);

    t.store.saveTurnCommit(parent.id, points[0].resultSeq, "0123456789abcdef0123456789abcdef01234567");
    const threads = t.backend.listThreads().length;
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "x", workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq } })).rejects.toThrow(
      /Nothing to start the fork's branch from: the commit recorded for that reply \(0123456\) is gone, and the thread's folder .* has none either\./,
    );
    expect(t.backend.listThreads()).toHaveLength(threads);
  });

  it("refuses to fork from a session Claude Code no longer has", async () => {
    const t = await makeProject({ backend: { readTranscript: async () => ({ received: new Set(), compactedAt: null }) } });
    const parent = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local" });
    await waitFor(() => t.statusOf(parent.id) === "idle", "the first turn");
    const [point] = forkPoints(t.backend.getEvents(parent.id));
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "x", workspace: "worktree", fork: { threadId: parent.id, seq: point.seq } })).rejects.toThrow(/no longer has this thread's session/);
    expect(t.backend.listThreads()).toHaveLength(1);
  });

  it("deleting a fork removes a branch it made no commits on, and keeps one it did", async () => {
    const { t, parent, points } = await twoTurns();
    const fork = (prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    const unused = await fork("a third way");
    const untouched = await fork("one way");
    const worked = await fork("another way");
    await waitFor(() => [unused, untouched, worked].every((f) => t.statusOf(f.id) === "idle"), "the forks' first turns");
    const workedBranch = t.thread(worked.id)!.branch!;
    commit(t.thread(worked.id)!.worktreePath!, "mine.txt", "mine\n");
    const untouchedBranch = t.thread(untouched.id)!.branch!;
    const unusedBranch = t.thread(unused.id)!.branch!;

    expect(await t.backend.deleteThread(unused.id, true)).toEqual({ keptBranch: null });

    // One whose folder was deleted by hand goes the same way.
    rmSync(t.thread(untouched.id)!.worktreePath!, { recursive: true, force: true });
    expect(await t.backend.deleteThread(untouched.id, true)).toEqual({ keptBranch: null });
    expect(await t.backend.deleteThread(worked.id, true)).toEqual({ keptBranch: workedBranch });
    const branches = sh(t.repo, "branch", "--format=%(refname:short)").split("\n");
    expect(branches).not.toContain(untouchedBranch);
    expect(branches).not.toContain(unusedBranch);
    expect(branches).toContain(workedBranch);
    // The parent's own branch, which holds the commit the forks started from, is untouched.
    expect(branches).toContain(t.thread(parent.id)!.branch);
  });

  it("keeps an unused fork's branch when deleting it, once no other branch holds the commit it started from", async () => {
    const { t, parent, worktree, after, points } = await twoTurns();
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    rewriteLastCommit(t, worktree);
    const branch = t.thread(fork.id)!.branch!;
    expect(await t.backend.deleteThread(fork.id, true)).toEqual({ keptBranch: branch });
    expect(sh(t.repo, "rev-parse", branch)).toBe(after);
  });

  it("warns a fork of a fork off every earlier thread's folder", async () => {
    const { t, parent, points } = await twoTurns();
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "one way", workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    const [point] = await recordedPoints(t, fork.id);
    const grandchild = await t.backend.createThread({ projectId: t.project.id, prompt: "and again", workspace: "worktree", fork: { threadId: fork.id, seq: point.seq } });
    expect(grandchild.forkedFrom!.cwds).toEqual([t.thread(parent.id)!.cwd, t.thread(fork.id)!.cwd]);
    await waitFor(() => t.statusOf(grandchild.id) === "idle", "the second fork's first turn");
  });

  it("keeps a fork's origin across a restart, and sets up again from its commit a fork cut off while being created", async () => {
    const { t, parent, worktree, after, points } = await twoTurns();
    t.backend.updateProject(t.project.id, { setupScript: "sleep 60" });
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    await waitFor(() => t.statusOf(fork.id) === "setting-up", "the setup script to start");
    t.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    // As if nimis quit just as `git worktree add` finished: the worktree and branch exist, at the
    // fork's commit (which isn't on the default branch), but the thread doesn't know them yet.
    const { worktreePath, branch } = t.thread(fork.id)!;
    const realWorktree = realpathSync(worktreePath!);
    // And the parent has since rewritten its history, so no other branch holds that commit.
    rewriteLastCommit(t, worktree);
    t.store.setSetting("pendingWorktrees", { [fork.id]: { branch, worktreePath } });
    t.store.updateThread(fork.id, { status: "creating", worktreePath: null, branch: null, cwd: t.repo });
    t.backend.updateProject(t.project.id, { setupScript: "" });

    const second = await makeBackend(t.dir);
    expect(second.thread(fork.id)!.forkedFrom).toEqual(t.thread(fork.id)!.forkedFrom);
    const before = second.backend.getEvents(fork.id).length;
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(fork.id) === "idle", "the fork's first turn");
    // The half-made worktree and its branch, which held nothing of the fork's own, were removed, and
    // the fork set up again from its commit rather than the default branch.
    // git names the folder with symlinks resolved (/private/var for /var on macOS).
    expect(setupLines(second, fork.id)).toContain(`Removed the unfinished worktree ${realWorktree} and its branch ${branch}.`);
    expect(second.backend.getEvents(fork.id).slice(before).some((e) => e.event.kind === "setup" && /Fetching/.test(e.event.text))).toBe(false);
    expect(sh(second.thread(fork.id)!.worktreePath!, "rev-parse", "HEAD")).toBe(after);
    expect(sh(t.repo, "rev-parse", "main")).not.toBe(after);
    expect(second.runnerThreads.at(-1)!.forkedFrom).toMatchObject({ messageUuid: points[1].uuid });
  });

  it("removes a branch a cut-off fork setup left at its commit, even once the parent rewrote that commit away", async () => {
    const { t, parent, worktree, after, points } = await twoTurns();
    rewriteLastCommit(t, worktree);
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "worktree", fork: { threadId: parent.id, seq: points[1].seq } });
    expect(fork.forkedFrom!.commit).toBe(after);
    await waitFor(() => t.statusOf(fork.id) === "idle", "the fork's first turn");
    t.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    // As if nimis quit after making the branch but before the worktree: only the branch is left.
    const { worktreePath, branch } = t.thread(fork.id)!;
    sh(t.repo, "worktree", "remove", "--force", worktreePath!);
    t.store.setSetting("pendingWorktrees", { [fork.id]: { branch, worktreePath } });
    t.store.updateThread(fork.id, { status: "creating", worktreePath: null, branch: null, cwd: t.repo });

    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(fork.id) === "idle", "the fork's first turn after the restart");
    expect(setupLines(second, fork.id)).toContain(`Removed the unfinished branch ${branch}.`);
    expect(sh(second.thread(fork.id)!.worktreePath!, "rev-parse", "HEAD")).toBe(after);
  });
});

it.each(["claude", "codex"] as const)("keeps Nimis lookups only on a %s fork, including cached MCP calls", async provider => {
  const t = await makeProject({ backend: { browser: new FakeBrowserHost(() => {}) } });
  const role = t.backend.createTemplate({ kind: "role", projectId: null, name: "Read", text: "Compare",
    workspace: null, model: null, permissionMode: null, effort: null, nimisLookupOnly: true });
  const projectId = t.project.id;
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const parent = await t.backend.createThread({ provider, projectId, prompt: "first", workspace: "worktree", workerRole: role, fromUser: true });
  await waitFor(() => t.statusOf(parent.id) === "idle", "worker");
  const [point] = await recordedPoints(t, parent.id);
  const fork = await t.backend.createThread({ projectId, prompt: "continue", workspace: "worktree", fork: { threadId: parent.id, seq: point.seq } });
  await waitFor(() => t.statusOf(fork.id) === "idle", "fork");
  expect(t.thread(fork.id)).toMatchObject({ provider, nimisLookupOnly: true });
  expect(t.runners.at(-1)!["hooks"].browser).toBeUndefined();
  const result = await nimisMcp(t.backend, fork.id).call("send_message", { threadId: parent.id, text: "more" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/lookups only/);
  t.backend.shutdown();
});
