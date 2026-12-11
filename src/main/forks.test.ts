import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forkPoints } from "@shared/forks";
import { commit, makeBackend, makeProject, sh, waitFor } from "../test/helpers";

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
async function twoTurns() {
  const t = await makeProject();
  const parent = await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "worktree" });
  await waitFor(() => t.statusOf(parent.id) === "idle", "the first turn");
  const worktree = t.thread(parent.id)!.worktreePath!;
  const before = sh(worktree, "rev-parse", "HEAD");
  await recordedPoints(t, parent.id);
  commit(worktree, "later.txt", "later\n");
  await turn(t, parent.id, "second");
  const points = await recordedPoints(t, parent.id);
  return { t, parent, worktree, before, after: sh(worktree, "rev-parse", "HEAD"), points };
}

const setupLines = (t: Test, threadId: string) => t.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "setup" ? [e.event.text] : []));

describe("forking a thread", () => {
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
    expect(stored.forkedFrom).toEqual({ threadId: parent.id, seq: points[0].seq, sessionId: points[0].sessionId, messageUuid: points[0].uuid, commit: before });
    expect(setupLines(t, fork.id)[0]).toMatch(/^Forked from “.*”\. Its branch starts from \w+, the commit that thread was on when the reply was written\. Uncommitted changes aren't carried over\.$/);
    // Branched from that commit without fetching the default branch.
    expect(setupLines(t, fork.id).join("\n")).not.toMatch(/Fetching/);

    // The session forks from the parent's, cut off after the reply; the fake agent says so.
    const runner = t.runnerThreads.at(-1)!;
    expect(runner.id).toBe(fork.id);
    expect(runner.sessionId).toBeNull();
    expect(runner.forkedFrom).toMatchObject({ sessionId: points[0].sessionId, messageUuid: points[0].uuid });
    const reply = t.backend.getEvents(fork.id).flatMap((e) => (e.event.kind === "sdk" && (e.event.message as { type: string }).type === "assistant" ? [e.event.message] : []));
    expect(JSON.stringify(reply)).toContain(`carrying on from session ${points[0].sessionId}`);
    // It's a session of its own from then on.
    expect(t.thread(fork.id)!.sessionId).toBeTruthy();
    expect(t.thread(fork.id)!.sessionId).not.toBe(points[0].sessionId);

    // The parent is left as it was.
    expect(t.backend.getEvents(parent.id)).toHaveLength(parentEvents);
    expect(t.thread(parent.id)!.forkedFrom).toBeNull();
  });

  it("takes the parent's model, and its own permission mode and effort when given", async () => {
    const { t, parent, points } = await twoTurns();
    const fork = await t.backend.createThread({
      projectId: t.project.id,
      prompt: "again",
      workspace: "worktree",
      model: "claude-haiku-5-5",
      permissionMode: "plan",
      effort: "high",
      fork: { threadId: parent.id, seq: points[1].seq },
    });
    expect(t.thread(fork.id)).toMatchObject({ model: "claude-haiku-5-5", permissionMode: "plan", effort: "high", projectId: parent.projectId });
  });

  it("starts from the parent's current commit, and says so, when the one at that reply is gone or wasn't recorded", async () => {
    const { t, parent, after, points } = await twoTurns();
    t.store.saveTurnCommit(parent.id, points[0].resultSeq, "0123456789abcdef0123456789abcdef01234567");
    const gone = await t.backend.createThread({ projectId: t.project.id, prompt: "a", workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq } });
    expect(gone.forkedFrom!.commit).toBe(after);
    expect(setupLines(t, gone.id)[0]).toMatch(/The commit it was on when the reply was written \(0123456789\) is gone, so its branch starts from \w+, the commit that thread is on now\./);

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
    const failedReply = events.findLast((e) => e.event.kind === "sdk")!.seq;
    const threads = t.backend.listThreads().length;
    for (const seq of [userSeq, failedReply, 9999]) {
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

  it("keeps a fork's origin across a restart, and sets up a fork cut off while being created from the same commit", async () => {
    const { t, parent, before, points } = await twoTurns();
    t.backend.updateProject(t.project.id, { setupScript: "sleep 60" });
    const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "worktree", fork: { threadId: parent.id, seq: points[0].seq } });
    await waitFor(() => t.statusOf(fork.id) === "setting-up", "the setup script to start");
    t.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    // As if nimis quit before the worktree was made: setup starts over, from the fork's commit.
    sh(t.repo, "worktree", "remove", "--force", t.thread(fork.id)!.worktreePath!);
    sh(t.repo, "branch", "-D", t.thread(fork.id)!.branch!);
    t.store.updateThread(fork.id, { status: "creating", worktreePath: null, branch: null, cwd: t.repo });
    t.backend.updateProject(t.project.id, { setupScript: "" });

    const second = await makeBackend(t.dir);
    expect(second.thread(fork.id)!.forkedFrom).toEqual(t.thread(fork.id)!.forkedFrom);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.statusOf(fork.id) === "idle", "the fork's first turn");
    expect(sh(second.thread(fork.id)!.worktreePath!, "rev-parse", "HEAD")).toBe(before);
    expect(second.runnerThreads.at(-1)!.forkedFrom).toMatchObject({ messageUuid: points[0].uuid });
  });
});
