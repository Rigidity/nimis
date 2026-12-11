import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commit, makeProject, sh, tempDir, waitFor } from "../test/helpers";
import { listBranches, listWorktrees } from "./git";
import { measureFolder, parseDu } from "./disk";

describe("parseDu", () => {
  it("takes the root's total and adds up the outermost build folders", () => {
    const out = [
      "4\t/w/src",
      "100\t/w/node_modules/a/node_modules",
      "300\t/w/node_modules",
      "50\t/w/packages/x/node_modules",
      "20\t/w/packages/x",
      "70\t/w/target",
      "10\t/w/notnode_modules",
      "600\t/w",
    ].join("\n");
    expect(parseDu(out, "/w")).toEqual({ bytes: 600 * 1024, buildBytes: (300 + 50 + 70) * 1024 });
  });
});

describe("measureFolder", () => {
  it("measures a folder and the build folders in it", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "big.js"), "x".repeat(200_000));
    writeFileSync(join(dir, "small.txt"), "hi");
    const size = await measureFolder(dir);
    expect(size.buildBytes).toBeGreaterThanOrEqual(200_000);
    expect(size.bytes).toBeGreaterThan(size.buildBytes);
  });
});

describe("disk cleanup", () => {
  /** A project with a worktree thread, settled or not, and helpers to add worktrees no thread has. */
  async function setup() {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, scheduleTimer: false, now: () => clock } });
    const worktreesDir = t.backend.getSettings().worktreesDir;
    const addOrphan = (name: string) => {
      const path = join(worktreesDir, "repo", name);
      sh(t.repo, "worktree", "add", "-q", "-b", `test/${name}`, path);
      return realpathSync(path);
    };
    const worktreeThread = async () => {
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
      await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
      return t.thread(thread.id)!;
    };
    const listed = async (path: string) => (await t.backend.listDiskWorktrees()).find((w) => w.path === path);
    return { ...t, worktreesDir, addOrphan, worktreeThread, listed, advance: (ms: number) => (clock += ms) };
  }

  it("lists threads' worktrees and others in the worktrees folder, but not the main checkout or the user's own worktrees", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const orphan = t.addOrphan("orphan");
    const elsewhere = join(t.dir, "mine");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/mine", elsewhere);

    const list = await t.backend.listDiskWorktrees();
    expect(list.map((w) => w.path).sort()).toEqual([realpathSync(thread.worktreePath!), orphan].sort());
    expect(list.find((w) => w.path === orphan)).toMatchObject({ thread: null, branch: "test/orphan", missing: false, atRisk: null, notRemovable: null });
    expect(list.find((w) => w.thread)).toMatchObject({
      thread: { id: thread.id, settled: false, status: "idle" },
      notRemovable: expect.stringMatching(/isn't settled/),
    });
  });

  it("says when a worktree has work that would be lost, or commits no remote has", async () => {
    const t = await setup();
    const orphan = t.addOrphan("dirty");
    writeFileSync(join(orphan, "new.txt"), "work\n");
    expect((await t.listed(orphan))?.atRisk).toMatch(/uncommitted/);
    // The project has no remote, so there's nothing to count unpushed commits against.
    expect((await t.listed(orphan))?.unpushed).toBeNull();
  });

  it("removes a worktree no thread has, deleting its branch if it's merged", async () => {
    const t = await setup();
    const orphan = t.addOrphan("orphan");
    expect(await t.backend.removeDiskWorktree(orphan)).toEqual({ keptBranch: null });
    expect(existsSync(orphan)).toBe(false);
    expect(await listBranches(t.repo)).not.toContain("test/orphan");
    expect(await t.listed(orphan)).toBeUndefined();
  });

  it("keeps a removed worktree's branch when it has commits of its own", async () => {
    const t = await setup();
    const orphan = t.addOrphan("ahead");
    commit(orphan, "a.txt", "a\n");
    expect(await t.backend.removeDiskWorktree(orphan)).toEqual({ keptBranch: "test/ahead" });
    expect(existsSync(orphan)).toBe(false);
    expect(await listBranches(t.repo)).toContain("test/ahead");
  });

  it("refuses to remove a worktree with uncommitted work, and leaves it as it was", async () => {
    const t = await setup();
    const orphan = t.addOrphan("dirty");
    writeFileSync(join(orphan, "new.txt"), "work\n");
    await expect(t.backend.removeDiskWorktree(orphan)).rejects.toThrow(/uncommitted/);
    expect(existsSync(join(orphan, "new.txt"))).toBe(true);
    expect(await listBranches(t.repo)).toContain("test/dirty");
  });

  it("refuses paths it doesn't look after", async () => {
    const t = await setup();
    const elsewhere = join(t.dir, "mine");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/mine", elsewhere);
    await expect(t.backend.removeDiskWorktree(elsewhere)).rejects.toThrow(/isn't one of the worktrees/);
    await expect(t.backend.removeDiskWorktree(t.repo)).rejects.toThrow(/isn't one of the worktrees/);
    await expect(t.backend.measureWorktree(t.dir)).rejects.toThrow(/isn't one of the worktrees/);
    expect(existsSync(elsewhere)).toBe(true);
  });

  it("won't remove the worktree of a thread that isn't settled", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await expect(t.backend.removeDiskWorktree(thread.worktreePath!)).rejects.toThrow(/isn't settled/);
    expect(existsSync(thread.worktreePath!)).toBe(true);
  });

  it("removes a settled thread's worktree and keeps the thread, settled, with nowhere to run", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    const settled = t.thread(thread.id)!;

    expect(await t.backend.removeDiskWorktree(thread.worktreePath!)).toEqual({ keptBranch: null });
    expect(existsSync(thread.worktreePath!)).toBe(false);
    expect(await listBranches(t.repo)).not.toContain(thread.branch);
    expect(t.thread(thread.id)).toMatchObject({ worktreePath: null, settledAt: settled.settledAt, updatedAt: settled.updatedAt });
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toEqual({ kind: "worktree-removed", path: thread.worktreePath, branch: thread.branch, branchKept: false });
    // Replying to it can't run Claude in the main checkout instead.
    expect(() => t.backend.sendMessage(thread.id, "more")).toThrow(/no worktree/);
  });

  it("won't remove a settled thread's worktree that has uncommitted work", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    writeFileSync(join(thread.worktreePath!, "notes.txt"), "keep me\n");
    await expect(t.backend.removeDiskWorktree(thread.worktreePath!)).rejects.toThrow(/uncommitted/);
    expect(existsSync(join(thread.worktreePath!, "notes.txt"))).toBe(true);
    expect(t.thread(thread.id)?.worktreePath).toBe(thread.worktreePath);
  });

  it("a delete while a settled thread's worktree is being removed waits for it, then deletes the thread", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    const removal = t.backend.removeDiskWorktree(thread.worktreePath!);
    // Give the removal a moment to start, so it holds the thread.
    await waitFor(() => (t.backend as unknown as { freeing: Set<string> }).freeing.has(thread.id), "the removal to start");
    expect(() => t.backend.unsettleThread(thread.id)).toThrow(/worktree is being removed/);
    const deletion = t.backend.deleteThread(thread.id, true);
    await removal;
    await deletion;
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(thread.worktreePath!)).toBe(false);
  });

  it("keeps a settled thread's branch with unmerged commits, and says so on the thread", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    commit(thread.worktreePath!, "work.txt", "done\n");
    await t.backend.settleThread(thread.id);
    expect(await t.backend.removeDiskWorktree(thread.worktreePath!)).toEqual({ keptBranch: thread.branch });
    expect(existsSync(thread.worktreePath!)).toBe(false);
    expect(await listBranches(t.repo)).toContain(thread.branch);
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toEqual({ kind: "worktree-removed", path: thread.worktreePath, branch: thread.branch, branchKept: true });
  });

  it("won't remove the worktree of a thread taken back while the worktrees were being listed", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    // Listing awaits git; the user unsettles and replies meanwhile.
    const removal = t.backend.removeDiskWorktree(thread.worktreePath!);
    t.backend.unsettleThread(thread.id);
    t.backend.sendMessage(thread.id, "slow please");
    await expect(removal).rejects.toThrow(/isn't settled/);
    expect(existsSync(thread.worktreePath!)).toBe(true);
    expect(t.thread(thread.id)?.worktreePath).toBe(thread.worktreePath);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the reply's turn to finish");
  });

  it("cleanup still deletes a settled thread once its worktree was removed", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    await t.backend.removeDiskWorktree(thread.worktreePath!);
    t.advance(4 * 86_400_000);
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
  });

  it("won't remove a settled thread's worktree that a schedule sends messages to", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    t.backend.createSchedule({
      projectId: t.project.id,
      name: "",
      prompt: "check my PRs",
      when: { kind: "cron", cron: "0 * * * *" },
      threadId: thread.id,
      workspace: "local",
      model: "claude-haiku-5-5",
      permissionMode: "acceptEdits",
      effort: "low",
    });
    expect((await t.listed(realpathSync(thread.worktreePath!)))?.notRemovable).toMatch(/schedule/);
    await expect(t.backend.removeDiskWorktree(thread.worktreePath!)).rejects.toThrow(/schedule/);
    expect(existsSync(thread.worktreePath!)).toBe(true);
  });

  it("counts a worktree still being created as its thread's, not one without a thread", async () => {
    const t = await setup();
    const id = "c0ffee00-creating";
    const path = join(t.worktreesDir, "repo", "creating");
    t.store.insertThread({
      id,
      projectId: t.project.id,
      title: "new",
      titleSource: "user",
      titledAtTurn: 0,
      status: "creating",
      workspace: "worktree",
      cwd: t.repo,
      worktreePath: null,
      branch: null,
      sessionId: null,
      model: null,
      permissionMode: "default",
      effort: "medium",
      costUsd: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    });
    t.store.setSetting("pendingWorktrees", { [id]: { branch: "test/creating", worktreePath: path } });
    sh(t.repo, "worktree", "add", "-q", "-b", "test/creating", path);

    expect(await t.listed(realpathSync(path))).toMatchObject({ thread: { id, status: "creating" }, notRemovable: expect.stringMatching(/isn't settled/) });
    await expect(t.backend.removeDiskWorktree(path)).rejects.toThrow(/isn't settled/);
    expect(existsSync(path)).toBe(true);
  });

  it("prunes worktrees whose folders are gone, keeping their branches", async () => {
    const t = await setup();
    const orphan = t.addOrphan("gone");
    rmSync(orphan, { recursive: true, force: true });
    expect(await t.listed(orphan)).toMatchObject({ missing: true, notRemovable: expect.stringMatching(/already gone/) });
    await expect(t.backend.removeDiskWorktree(orphan)).rejects.toThrow(/already gone/);

    expect(await t.backend.pruneMissingWorktrees()).toEqual({ pruned: 1 });
    expect((await listWorktrees(t.repo)).map((w) => w.path)).not.toContain(orphan);
    expect(await listBranches(t.repo)).toContain("test/gone");
  });

  it("measures a listed worktree", async () => {
    const t = await setup();
    const orphan = t.addOrphan("sized");
    mkdirSync(join(orphan, "node_modules"));
    writeFileSync(join(orphan, "node_modules", "dep.js"), "x".repeat(100_000));
    const size = await t.backend.measureWorktree(orphan);
    expect(size.buildBytes).toBeGreaterThanOrEqual(100_000);
    expect(size.bytes).toBeGreaterThan(size.buildBytes);
  });
});
