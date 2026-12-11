import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChangeTotals } from "@shared/types";
import { commit, makeClone, makeProject, sh, tempDir, waitFor } from "../test/helpers";
import { addWorktree, changesBase, countChanges, fileDiff, listChanges, MAX_UNTRACKED, resolveBaseRef } from "./git";

/** A worktree made the way nimis makes one: from the freshly fetched origin/main, which the clone's local main is behind. */
async function worktree() {
  const dir = tempDir();
  const repo = makeClone(dir);
  repo.advanceOrigin();
  const path = join(dir, "wt");
  await addWorktree(repo.clone, path, "test/thread", await resolveBaseRef(repo.clone));
  return { ...repo, path, dir };
}

describe("changesBase", () => {
  it("is where the branch forked from the remote's default branch, even after that moved on", async () => {
    const t = await worktree();
    const forked = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "mine.txt", "mine\n");
    t.advanceOrigin();
    await resolveBaseRef(t.clone); // fetch: origin/main is now past the fork point
    expect(await changesBase(t.clone, t.path)).toEqual({ ref: "origin/main", commit: forked });
  });

  it("follows a branch that merged the default branch in, so the merged commits aren't the thread's", async () => {
    const t = await worktree();
    commit(t.path, "mine.txt", "mine\n");
    t.advanceOrigin();
    await resolveBaseRef(t.clone);
    sh(t.path, "merge", "-q", "--no-edit", "origin/main");
    const { committed } = await listChanges(t.path, (await changesBase(t.clone, t.path))!.commit);
    expect(committed.map((f) => f.path)).toEqual(["mine.txt"]);
  });

  it("uses the main checkout's branch when there's no remote", async () => {
    const t = await makeProject();
    const path = join(t.dir, "wt");
    await addWorktree(t.repo, path, "test/x", "main");
    expect(await changesBase(t.repo, path)).toEqual({ ref: "main", commit: sh(t.repo, "rev-parse", "main") });
  });
});

describe("listChanges", () => {
  it("splits committed from uncommitted changes, with line counts and statuses", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "a.txt", "one\ntwo\nthree\n");
    writeFileSync(join(t.path, "README.md"), "hi\nthere\n"); // tracked, changed
    mkdirSync(join(t.path, "dir"));
    writeFileSync(join(t.path, "dir", "new file.txt"), "x\ny"); // untracked, no final newline, a space in its name
    writeFileSync(join(t.path, "bin.dat"), Buffer.from([0, 1, 2, 0]));
    writeFileSync(join(t.path, ".gitignore"), "ignored.log\n");
    writeFileSync(join(t.path, "ignored.log"), "noise\n");

    const changes = await listChanges(t.path, base);
    expect(changes.committed).toEqual([{ path: "a.txt", oldPath: null, status: "added", added: 3, removed: 0 }]);
    expect(changes.uncommitted).toEqual([
      { path: ".gitignore", oldPath: null, status: "added", added: 1, removed: 0, untracked: true },
      { path: "README.md", oldPath: null, status: "modified", added: 1, removed: 0 },
      { path: "bin.dat", oldPath: null, status: "added", added: null, removed: null, untracked: true },
      { path: "dir/new file.txt", oldPath: null, status: "added", added: 2, removed: 0, untracked: true },
    ]);
    expect(changes.totals).toEqual({ added: 7, removed: 0, files: 5 });
    expect(await countChanges(t.path, base)).toEqual(changes.totals);
  });

  it("nets out work that was committed and then undone", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "a.txt", "one\n");
    rmSync(join(t.path, "a.txt"));
    const changes = await listChanges(t.path, base);
    expect(changes.committed.map((f) => f.status)).toEqual(["added"]);
    expect(changes.uncommitted.map((f) => f.status)).toEqual(["deleted"]);
    expect(changes.totals).toEqual({ added: 0, removed: 0, files: 0 });
  });

  it("shows renames with their old path", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "long.txt", "1\n2\n3\n4\n5\n6\n7\n8\n");
    const middle = sh(t.path, "rev-parse", "HEAD");
    renameSync(join(t.path, "long.txt"), join(t.path, "moved.txt"));
    sh(t.path, "add", "-A");
    sh(t.path, "commit", "-qm", "Move");
    const changes = await listChanges(t.path, middle);
    expect(changes.committed).toEqual([{ path: "moved.txt", oldPath: "long.txt", status: "renamed", added: 0, removed: 0 }]);
    expect((await listChanges(t.path, base)).committed).toEqual([{ path: "moved.txt", oldPath: null, status: "added", added: 8, removed: 0 }]);
  });

  it("lists only uncommitted changes without a base, and caps untracked files", async () => {
    const t = await worktree();
    for (let i = 0; i < MAX_UNTRACKED + 2; i++) writeFileSync(join(t.path, `f${i}.txt`), "x\n");
    const changes = await listChanges(t.path, null);
    expect(changes.committed).toEqual([]);
    expect(changes.uncommitted).toHaveLength(MAX_UNTRACKED);
    expect(changes.untrackedOmitted).toBe(2);
    expect(changes.totals.files).toBe(MAX_UNTRACKED);
  });

  it("isn't changed by the user's diff settings", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    sh(t.clone, "config", "diff.relative", "true");
    sh(t.clone, "config", "color.diff", "always");
    sh(t.clone, "config", "diff.external", "false");
    commit(t.path, "a.txt", "one\n");
    const changes = await listChanges(t.path, base);
    expect(changes.committed).toEqual([{ path: "a.txt", oldPath: null, status: "added", added: 1, removed: 0 }]);
    expect(await fileDiff(t.path, base, "committed", changes.committed[0])).toContain("+one");
  });
});

describe("fileDiff", () => {
  it("diffs committed, tracked and untracked files", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "a.txt", "one\n");
    writeFileSync(join(t.path, "a.txt"), "one\ntwo\n");
    writeFileSync(join(t.path, "new.txt"), "fresh\n");
    const { committed, uncommitted } = await listChanges(t.path, base);

    const c = await fileDiff(t.path, base, "committed", committed[0]);
    expect(c).toMatch(/^diff --git a\/a.txt b\/a.txt/);
    expect(c).toContain("+one");
    expect(c).not.toContain("+two");

    const u = await fileDiff(t.path, base, "uncommitted", uncommitted.find((f) => f.path === "a.txt")!);
    expect(u).toContain("+two");
    expect(u).not.toContain("+one");

    const n = await fileDiff(t.path, base, "uncommitted", uncommitted.find((f) => f.path === "new.txt")!);
    expect(n).toContain("+fresh");
  });
});

describe("Backend changes", () => {
  it("counts a worktree thread's changes after its turns, and lists and diffs them", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { worktreePath } = t.thread(thread.id)!;
    const totals = () =>
      t.events.flatMap((e) => (e.type === "changes-updated" && e.threadId === thread.id ? [e.totals] : [])).at(-1) as ChangeTotals | null | undefined;

    writeFileSync(join(worktreePath!, "made.txt"), "a\nb\n");
    t.backend.sendMessage(thread.id, "tool");
    await waitFor(() => totals()?.added === 2, "the changes to be counted");
    expect(t.backend.changeTotals()).toEqual({ [thread.id]: { added: 2, removed: 0, files: 1 } });

    const changes = await t.backend.getChanges(thread.id);
    expect(changes?.base?.ref).toBe("main");
    expect(changes?.uncommitted.map((f) => f.path)).toEqual(["made.txt"]);
    expect(await t.backend.getFileDiff(thread.id, "uncommitted", "made.txt")).toContain("+b");
    // Only files the listing has: an untracked file's diff reads it whole.
    await expect(t.backend.getFileDiff(thread.id, "uncommitted", "../../etc/passwd")).rejects.toThrow(/no uncommitted changes/);

    await t.backend.deleteThread(thread.id, false);
    expect(t.backend.changeTotals()).toEqual({});
  });

  it("shows a project-folder thread the checkout's uncommitted changes, without counting them for the sidebar", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    writeFileSync(join(t.repo, "README.md"), "changed\n");
    const changes = await t.backend.getChanges(thread.id);
    expect(changes).toMatchObject({ base: null, committed: [], uncommitted: [{ path: "README.md", status: "modified" }] });
    expect(t.backend.changeTotals()).toEqual({});
  });

  it("has nothing to show for a worktree thread whose worktree is gone", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    rmSync(t.thread(thread.id)!.worktreePath!, { recursive: true, force: true });
    expect(await t.backend.getChanges(thread.id)).toBeNull();
  });
});
