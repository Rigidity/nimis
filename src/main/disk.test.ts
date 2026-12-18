import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("checks the live branch at removal and keeps pushed but unmerged work", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    await t.backend.settleThread(thread.id);
    const path = thread.worktreePath!;
    const branch = "test/switched";
    sh(path, "switch", "-c", branch);
    commit(path, "work.txt", "done\n");
    sh(path, "branch", "test/upstream");
    sh(path, "branch", "--set-upstream-to=test/upstream");
    expect(await t.backend.removeDiskWorktree(path)).toEqual({ keptBranch: branch });
    expect(await listBranches(t.repo)).toEqual(expect.arrayContaining([branch, thread.branch]));
    expect(t.thread(thread.id)!.branch).toBe(branch);
    expect(t.backend.getEvents(thread.id).at(-1)?.event).toMatchObject({ kind: "worktree-removed", branch, branchKept: true });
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
      provider: "claude",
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

  it("never offers a private thread's worktree while it's being created", async () => {
    const t = await setup();
    const id = "c0ffee00-private";
    mkdirSync(t.worktreesDir, { recursive: true });
    const path = join(realpathSync(t.worktreesDir), "repo", "private");
    t.store.insertThread({
      id, projectId: t.project.id, title: "new", titleSource: "user", titledAtTurn: 0, status: "creating", workspace: "worktree",
      cwd: t.project.path, worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "default",
      effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0, privacy: "private",
    });
    t.store.setSetting("pendingWorktrees", { [id]: { branch: "test/private", worktreePath: path } });
    sh(t.repo, "worktree", "add", "-q", "-b", "test/private", path);

    expect(await t.listed(realpathSync(path))).toBeUndefined();
    await expect(t.backend.removeDiskWorktree(path)).rejects.toThrow();
    expect(existsSync(path)).toBe(true);
  });

  it("never offers a project's own folder, even when that project is a worktree in the worktrees folder", async () => {
    const t = await setup();
    const asProject = t.addOrphan("as-project");
    const project = await t.backend.addProject(asProject);
    const local = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(local.id) === "idle", "the first turn");
    expect(await t.listed(asProject)).toBeUndefined();
    await expect(t.backend.removeDiskWorktree(asProject)).rejects.toThrow(/isn't one of the worktrees/);
    expect(existsSync(asProject)).toBe(true);
  });

  it("never offers a worktree with a project inside it", async () => {
    const t = await setup();
    const orphan = t.addOrphan("holds-project");
    mkdirSync(join(orphan, "pkg"));
    commit(orphan, "pkg/index.js", "x\n");
    await t.backend.addProject(join(orphan, "pkg"));
    expect(await t.listed(orphan)).toBeUndefined();
    await expect(t.backend.removeDiskWorktree(orphan)).rejects.toThrow(/isn't one of the worktrees/);
    expect(existsSync(orphan)).toBe(true);
  });

  it("never offers a worktree that another thread's worktree is inside", async () => {
    const t = await setup();
    const orphan = t.addOrphan("outer");
    const nested = join(orphan, "nested");
    sh(t.repo, "worktree", "add", "-q", "-b", "test/nested", nested);
    t.store.insertThread({
      id: "c0ffee00-nested",
      projectId: t.project.id,
      title: "nested",
      titleSource: "user",
      titledAtTurn: 0,
      status: "idle",
      workspace: "worktree",
      cwd: nested,
      worktreePath: nested,
      branch: "test/nested",
      sessionId: null,
      provider: "claude",
      model: null,
      permissionMode: "default",
      effort: "medium",
      costUsd: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    });
    expect(await t.listed(orphan)).toBeUndefined();
    await expect(t.backend.removeDiskWorktree(orphan)).rejects.toThrow(/isn't one of the worktrees/);
    expect(existsSync(nested)).toBe(true);
  });

  it("won't remove a settled thread's worktree that a project, or another thread, also runs in", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const other = await t.backend.addProject(thread.worktreePath!);
    const local = await t.backend.createThread({ projectId: other.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(local.id) === "idle", "the local thread's turn");
    await t.backend.settleThread(thread.id);
    expect((await t.listed(realpathSync(thread.worktreePath!)))?.notRemovable).toMatch(/another thread, uses this folder/);
    await expect(t.backend.removeDiskWorktree(thread.worktreePath!)).rejects.toThrow(/uses this folder/);
    expect(existsSync(thread.worktreePath!)).toBe(true);
  });

  it("still knows a thread's worktree once its folder is gone, when the worktrees folder is reached through a symlink", async () => {
    const t = await setup();
    const link = join(t.dir, "link");
    symlinkSync(t.dir, link);
    await t.backend.updateSettings({ worktreesDir: join(link, "worktrees") });
    const thread = await t.worktreeThread();
    expect(thread.worktreePath!.startsWith(link)).toBe(true);
    sh(thread.worktreePath!, "switch", "-c", "test/switched");
    rmSync(thread.worktreePath!, { recursive: true, force: true });
    const row = (await t.backend.listDiskWorktrees()).find((w) => w.missing);
    expect(row).toMatchObject({ thread: { id: thread.id } });
    await t.backend.deleteThread(thread.id, true);
    const branches = await listBranches(t.repo);
    expect(branches).toContain(thread.branch);
    expect(branches).not.toContain("test/switched");
  });

  it("a worktree git only partly removes leaves its settled thread in error, and cleanup keeps the thread", async () => {
    const t = await setup();
    const thread = await t.worktreeThread();
    const path = thread.worktreePath!;
    // An ignored folder git can't delete: git forgets the worktree, then fails on the files.
    writeFileSync(join(path, ".gitignore"), "out/\n");
    sh(path, "add", ".gitignore");
    sh(path, "commit", "-qm", "Ignore out");
    const locked = join(path, "out", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "f"), "x\n");
    chmodSync(locked, 0o555);
    try {
      await t.backend.settleThread(thread.id);
      await expect(t.backend.removeDiskWorktree(path)).rejects.toThrow(/only partly removed/);
      expect(t.thread(thread.id)).toMatchObject({ worktreePath: null, status: "error", cleanupBlocked: expect.stringMatching(/only partly removed/) });
      t.advance(4 * 86_400_000);
      await t.backend.sweepSettled();
      expect(t.thread(thread.id)).toBeDefined();
    } finally {
      chmodSync(locked, 0o755);
    }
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
