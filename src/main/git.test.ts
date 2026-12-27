import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commit, isAlive, makeClone, makeRepo, sh, stubbornChildScript, tempDir, waitFor, waitForPid } from "../test/helpers";
import {
  addWorktree,
  deleteBranch,
  git,
  hasUnmergedBranch,
  isRegisteredWorktree,
  isValidBranchPrefix,
  listBranches,
  listWorktrees,
  forgetMissingWorktree,
  forgetWorktrees,
  removeWorktree,
  readingWorktrees,
  resolveBaseRef,
  runSetupScript,
  slugify,
  unpushedCommits,
  untrackedRemovalRisk,
  wordSlug,
  workAtRisk,
} from "./git";

/** A worktree on `branch`, created from the freshly fetched remote default branch like nimis does. */
async function worktreeFromOrigin(dir: string, branch: string) {
  const repo = makeClone(dir);
  repo.advanceOrigin(); // the clone's local main is now behind origin/main
  const base = await resolveBaseRef(repo.clone);
  const path = join(dir, "wt", "thread");
  await addWorktree(repo.clone, path, branch, base);
  return { ...repo, base, path };
}

describe("git", () => {
  it("runs git by its absolute path, without searching the PATH on every run", async () => {
    const dir = tempDir();
    const path = process.env.PATH;
    try {
      await git(dir, "--version");
      // A bare "git" would now fail with ENOENT.
      process.env.PATH = "/nonexistent";
      expect(await git(dir, "--version")).toMatch(/^git version/);
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("resolveBaseRef", () => {
  it("uses the freshly fetched remote default branch", async () => {
    const dir = tempDir();
    const repo = makeClone(dir);
    repo.advanceOrigin();
    expect(await resolveBaseRef(repo.clone)).toBe("origin/main");
    // The fetch brought in the new commit.
    expect(sh(repo.clone, "log", "--oneline", "origin/main")).toContain("upstream-1.txt");
  });

  it("gives up on a fetch that hangs, says so, and uses what was fetched before", async () => {
    const repo = makeClone(tempDir());
    sh(repo.clone, "config", "remote.origin.uploadpack", "sleep 60; git-upload-pack");
    const stalled = vi.fn();
    expect(await resolveBaseRef(repo.clone, undefined, stalled, 300)).toBe("origin/main");
    expect(stalled.mock.calls).toEqual([["origin", "origin/main"]]);
    // Cancelling still cancels.
    await expect(resolveBaseRef(repo.clone, AbortSignal.timeout(300), stalled, 60_000)).rejects.toThrow();
    expect(stalled).toHaveBeenCalledTimes(1);
    // A fetch that fails by itself, as when offline, isn't one that hung.
    sh(repo.clone, "config", "remote.origin.uploadpack", "false");
    expect(await resolveBaseRef(repo.clone, undefined, stalled)).toBe("origin/main");
    expect(stalled).toHaveBeenCalledTimes(1);
  });

  it("stops what a hung fetch started, as ssh is, and names the local branch when nothing was ever fetched", async () => {
    const repo = makeClone(tempDir());
    const pidFile = join(repo.clone, ".git", "hung.pid");
    sh(repo.clone, "config", "remote.origin.uploadpack", `echo $$ > "${pidFile}"; sleep 60; git-upload-pack`);
    for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]) sh(repo.clone, "update-ref", "--no-deref", "-d", ref);
    const stalled = vi.fn();
    expect(await resolveBaseRef(repo.clone, undefined, stalled, 2000)).toBe("main");
    expect(stalled.mock.calls).toEqual([["origin", "main"]]);
    const hung = await waitForPid(pidFile);
    await waitFor(() => !isAlive(hung), "the hung connection stopped");
  });
});

describe("removeWorktree", () => {
  it("deletes a branch with no commits of its own, even when local main is behind", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/stale-main");
    expect(await removeWorktree(clone, path, "test/stale-main")).toEqual({ branchKept: false });
    expect(existsSync(path)).toBe(false);
    expect(sh(clone, "branch", "--list", "test/stale-main")).toBe("");
  });

  it("keeps a branch that has commits of its own", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/own-work");
    commit(path, "work.txt", "work\n");
    expect(await removeWorktree(clone, path, "test/own-work")).toEqual({ branchKept: true });
    expect(sh(clone, "branch", "--list", "test/own-work")).toContain("test/own-work");
  });

  it("keeps a branch whose commits only the main checkout's detached HEAD has besides", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/tried-out");
    commit(path, "work.txt", "work\n");
    const work = sh(path, "rev-parse", "HEAD");
    // The branch can't be checked out twice, so trying it out in the main checkout takes a detached HEAD.
    sh(clone, "checkout", "-q", "--detach", "test/tried-out");
    expect(await hasUnmergedBranch(clone, "test/tried-out")).toBe(true);
    expect(await removeWorktree(clone, path, "test/tried-out")).toEqual({ branchKept: true });
    // Nor once the main checkout has gone on from there.
    commit(clone, "more.txt", "more\n");
    expect(await hasUnmergedBranch(clone, "test/tried-out")).toBe(true);
    expect(await deleteBranch(clone, "test/tried-out")).toEqual({ branchKept: true });
    expect(sh(clone, "rev-parse", "test/tried-out")).toBe(work);
  });

  it("still deletes a merged branch while the main checkout is on a detached HEAD", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/merged");
    sh(clone, "checkout", "-q", "--detach");
    expect(await hasUnmergedBranch(clone, "test/merged")).toBe(false);
    expect(await removeWorktree(clone, path, "test/merged")).toEqual({ branchKept: false });
    expect(sh(clone, "branch", "--list", "test/merged")).toBe("");
  });

  it("keeps the branch when the main checkout's HEAD is detached and there's no remote to compare with", async () => {
    const repo = makeRepo(join(tempDir(), "repo"));
    sh(repo, "branch", "test/local");
    sh(repo, "checkout", "-q", "--detach");
    expect(await hasUnmergedBranch(repo, "test/local")).toBe(true);
    expect(await deleteBranch(repo, "test/local")).toEqual({ branchKept: true });
    expect(sh(repo, "branch", "--list", "test/local")).toContain("test/local");
  });

  // Checked out by a name in another case, the branch is the same one only where the filesystem says so.
  // The record is written by hand, so this covers the comparison on a case-sensitive one too.
  it.each(["removed", "missing"])("keeps a merged branch another worktree has checked out in another case, its own worktree %s", async (how) => {
    const dir = tempDir();
    const { clone, base, path } = await worktreeFromOrigin(dir, "feature/work");
    const other = join(dir, "wt", "other");
    await addWorktree(clone, other, "test/other", base);
    sh(other, "symbolic-ref", "HEAD", "refs/heads/Feature/Work");
    if (how === "missing") rmSync(path, { recursive: true });
    expect(await (how === "missing" ? forgetMissingWorktree(clone, path, "feature/work") : removeWorktree(clone, path, "feature/work"))).toEqual({ branchKept: true });
    expect(sh(clone, "rev-parse", "refs/heads/feature/work")).toBe(sh(clone, "rev-parse", base));
    // Once that worktree is gone too, it's deleted as usual.
    sh(other, "symbolic-ref", "HEAD", "refs/heads/test/other");
    expect(await deleteBranch(clone, "feature/work")).toEqual({ branchKept: false });
  });

  it("never deletes untracked files, even when the user's config hides them from git status", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/hidden-untracked");
    sh(clone, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(path, "new-file.txt"), "agent's work\n");

    expect(await workAtRisk(path)).toMatch(/uncommitted changes/);
    await expect(removeWorktree(clone, path, "test/hidden-untracked")).rejects.toThrow();
    expect(existsSync(join(path, "new-file.txt"))).toBe(true);
  });

  it("allows installed dependencies but keeps files hidden by personal ignores", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/ignores");
    writeFileSync(join(path, ".gitignore"), "node_modules/\n");
    sh(path, "add", ".gitignore");
    sh(path, "commit", "-qm", "Ignore node_modules");
    mkdirSync(join(path, "node_modules"));
    writeFileSync(join(path, "node_modules", "dep.js"), "x\n");
    expect(await workAtRisk(path)).toBeNull();

    // A global gitignore (the user's core.excludesFile)…
    const globalIgnore = join(dir, "global-ignore");
    writeFileSync(globalIgnore, "*.notes\n*.tsbuildinfo\n");
    sh(clone, "config", "core.excludesFile", globalIgnore);
    writeFileSync(join(path, "plan.notes"), "the agent's plan\n");
    expect(await workAtRisk(path)).toMatch(/untracked files/);
    await expect(removeWorktree(clone, path, "test/ignores")).rejects.toThrow(/ignored or untracked files/);
    rmSync(join(path, "plan.notes"));
    writeFileSync(join(path, "personal.tsbuildinfo"), "local");
    await expect(removeWorktree(clone, path, "test/ignores")).rejects.toThrow(/ignored or untracked files/);
    rmSync(join(path, "personal.tsbuildinfo"));

    // …and the repository's .git/info/exclude hide files from git status, but not from nimis.
    // Absolute: a relative --git-common-dir would resolve against the test runner's directory.
    writeFileSync(join(sh(clone, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude"), "scratch/\n");
    mkdirSync(join(path, "scratch"));
    writeFileSync(join(path, "scratch", "draft.md"), "draft\n");
    expect(sh(path, "status", "--porcelain")).toBe(""); // hidden from git status…
    expect(await workAtRisk(path)).toMatch(/untracked files/); // …but not from nimis
    rmSync(join(path, "scratch", "draft.md"));
    await removeWorktree(clone, path, "test/ignores");
    expect(existsSync(path)).toBe(false);
  });

  it("fails closed when the listing is cut off even after only generated files", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/many");
    commit(path, ".gitignore", "*.tsbuildinfo\n");
    for (let i = 0; i < 10; i++) writeFileSync(join(path, i + ".tsbuildinfo"), "x");
    expect(await untrackedRemovalRisk(path, 28)).toMatch(/git status --ignored -uall/);
    expect(await untrackedRemovalRisk(path)).toBeNull();
    expect(await isRegisteredWorktree(clone, path)).toBe(true);
  });

  it("keeps local files inside a gitlink even without an initialized submodule", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/gitlink");
    sh(path, "update-index", "--add", "--cacheinfo", `160000,${sh(path, "rev-parse", "HEAD")},sub`);
    commit(path, ".gitignore", ".env\n");
    mkdirSync(join(path, "sub"));
    const file = join(path, "sub/.env");
    writeFileSync(file, "local");
    expect(sh(path, "status", "--porcelain", "--ignored")).toBe("");
    await expect(removeWorktree(clone, path, "test/gitlink")).rejects.toThrow(/submodule folder "sub"/);
    expect(readFileSync(file, "utf8")).toBe("local");
    rmSync(file);
    await removeWorktree(clone, path, "test/gitlink");
    expect(existsSync(path)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("keeps an unreadable ignored directory even when git only warns", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/unreadable");
    commit(path, ".gitignore", "node_modules/\n");
    const folder = join(path, "node_modules");
    mkdirSync(folder);
    writeFileSync(join(folder, "local"), "x");
    chmodSync(folder, 0);
    try {
      await expect(removeWorktree(clone, path, "test/unreadable")).rejects.toThrow(/couldn't check every folder/);
      expect(await isRegisteredWorktree(clone, path)).toBe(true);
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(readFileSync(join(folder, "local"), "utf8")).toBe("x");
  });

  it("sees a bisect or a stopped rebase in the worktree as at risk", async () => {
    const { path } = await worktreeFromOrigin(tempDir(), "test/in-progress");
    commit(path, "a.txt", "a\n");
    commit(path, "b.txt", "b\n");
    sh(path, "bisect", "start");
    sh(path, "bisect", "bad", "HEAD");
    sh(path, "bisect", "good", "HEAD~2");
    expect(await workAtRisk(path)).toMatch(/in progress/);
    sh(path, "bisect", "reset");
    expect(await workAtRisk(path)).toBeNull();

    sh(path, "-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-q", "-i", "HEAD~1");
    expect(await workAtRisk(path)).toMatch(/in progress/);
  });

  it("sees an edit to a tracked file as at risk", async () => {
    const { path } = await worktreeFromOrigin(tempDir(), "test/tracked-edit");
    writeFileSync(join(path, "README.md"), "edited\n");
    expect(await workAtRisk(path)).toMatch(/uncommitted changes/);
  });

  it("allows empty folders but guards ignored files inside otherwise untracked folders", async () => {
    const { clone, path } = await worktreeFromOrigin(tempDir(), "test/empty-dirs");
    writeFileSync(join(path, ".gitignore"), "*.log\n");
    sh(path, "add", ".gitignore");
    sh(path, "commit", "-qm", "Ignore logs");
    mkdirSync(join(path, "empty"));
    mkdirSync(join(path, "logs"));
    writeFileSync(join(path, "logs", "run.log"), "log\n");
    expect(await workAtRisk(path)).toBeNull();
    await expect(removeWorktree(clone, path, "test/empty-dirs")).rejects.toThrow(/ignored or untracked files/);
    writeFileSync(join(path, "logs", "notes.txt"), "real work\n");
    expect(await workAtRisk(path)).toMatch(/untracked files/);
    rmSync(join(path, "logs", "notes.txt"));
    rmSync(join(path, "logs", "run.log"));
    await removeWorktree(clone, path, "test/empty-dirs");
    expect(existsSync(path)).toBe(false);
  });

  it("sees nothing at risk in a clean worktree on its branch", async () => {
    const { path } = await worktreeFromOrigin(tempDir(), "test/clean");
    expect(await workAtRisk(path)).toBeNull();
  });

  it("sees commits on a detached HEAD that no branch contains as at risk", async () => {
    const { path } = await worktreeFromOrigin(tempDir(), "test/detached");
    sh(path, "checkout", "-q", "--detach");
    commit(path, "detached.txt", "work\n");
    expect(await workAtRisk(path)).toMatch(/detached HEAD/);
    // A detached HEAD on a commit a branch contains is fine.
    sh(path, "checkout", "-q", "--detach", "test/detached");
    expect(await workAtRisk(path)).toBeNull();
  });

  it("recognises a registered worktree by either its real path or a path through a symlink", async () => {
    const dir = realpathSync(tempDir());
    const link = join(dir, "link");
    symlinkSync(dir, link);
    const repo = makeClone(dir);
    const path = join(link, "wt", "thread"); // git records the path it was given, through the link
    await addWorktree(repo.clone, path, "test/symlinked", await resolveBaseRef(repo.clone));
    expect(await isRegisteredWorktree(repo.clone, path)).toBe(true);
    expect(await isRegisteredWorktree(repo.clone, join(dir, "wt", "thread"))).toBe(true);
    expect(await isRegisteredWorktree(repo.clone, join(dir, "wt", "other"))).toBe(false);
  });

  it("refuses to remove a worktree with uncommitted changes and leaves it alone", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/dirty");
    writeFileSync(join(path, "README.md"), "edited\n");
    await expect(removeWorktree(clone, path, "test/dirty")).rejects.toThrow();
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(sh(clone, "branch", "--list", "test/dirty")).toContain("test/dirty");
  });
});

describe("deleteBranch with where a fork's branch started", () => {
  /** A repository where `parent` has a commit main doesn't, and `fork` was made at it. */
  function forked() {
    const repo = makeRepo(join(tempDir(), "repo"));
    sh(repo, "switch", "-q", "-c", "parent");
    commit(repo, "p.txt", "p\n");
    const start = sh(repo, "rev-parse", "HEAD");
    sh(repo, "switch", "-q", "main");
    sh(repo, "branch", "fork", start);
    const has = (b: string) => sh(repo, "branch", "--list", b) !== "";
    return { repo, start, has };
  }

  it("deletes a branch still at its start while another branch has that commit", async () => {
    const { repo, start, has } = forked();
    expect(await deleteBranch(repo, "fork", { commit: start })).toEqual({ branchKept: false });
    expect(has("fork")).toBe(false);
    expect(has("parent")).toBe(true);
  });

  it("counts a remote-tracking branch as holding the commit", async () => {
    const { repo, start, has } = forked();
    sh(repo, "update-ref", "refs/remotes/origin/parent", start);
    sh(repo, "branch", "-D", "parent");
    expect(await deleteBranch(repo, "fork", { commit: start })).toEqual({ branchKept: false });
    expect(has("fork")).toBe(false);
  });

  it("keeps a branch that's the last to hold its start commit, unless it was made just now", async () => {
    const { repo, start, has } = forked();
    sh(repo, "branch", "-D", "parent");
    expect(await deleteBranch(repo, "fork", { commit: start })).toEqual({ branchKept: true });
    expect(has("fork")).toBe(true);
    // A setup cut short made it moments ago: nothing but nimis has used it.
    expect(await deleteBranch(repo, "fork", { commit: start, justMade: true })).toEqual({ branchKept: false });
    expect(has("fork")).toBe(false);
  });

  it("doesn't count the branch itself, listed in another case, as another one holding the commit", async () => {
    const { repo, start } = forked();
    sh(repo, "branch", "-D", "parent");
    // Made in this order both exist on a case-sensitive filesystem, and are one ref on any other.
    sh(repo, "update-ref", "refs/heads/Feature/fork", start);
    sh(repo, "update-ref", "refs/heads/feature/fork", start);
    sh(repo, "branch", "-D", "fork");
    expect(await deleteBranch(repo, "feature/fork", { commit: start })).toEqual({ branchKept: true });
    expect(sh(repo, "rev-parse", "refs/heads/feature/fork")).toBe(start);
  });

  it("keeps the branch when git won't delete it", async () => {
    const { repo, start, has } = forked();
    const other = join(repo, "..", "other");
    sh(repo, "worktree", "add", "-q", other, "fork");
    // Git still counts the branch as in use while it's being bisected on a detached HEAD.
    sh(other, "bisect", "start");
    sh(other, "checkout", "-q", "--detach");
    expect(await deleteBranch(repo, "fork", { commit: start })).toEqual({ branchKept: true });
    expect(has("fork")).toBe(true);
  });

  it("keeps a branch that has moved on from its start, even one made just now", async () => {
    const { repo, start, has } = forked();
    sh(repo, "switch", "-q", "fork");
    commit(repo, "f.txt", "f\n");
    sh(repo, "switch", "-q", "main");
    expect(await deleteBranch(repo, "fork", { commit: start, justMade: true })).toEqual({ branchKept: true });
    expect(has("fork")).toBe(true);
  });

  it("keeps the branch when its start isn't a commit in the repository", async () => {
    const { repo, has } = forked();
    expect(await deleteBranch(repo, "fork", { commit: "0123456789abcdef0123456789abcdef01234567" })).toEqual({ branchKept: true });
    expect(has("fork")).toBe(true);
  });
});

describe("listWorktrees and listBranches", () => {
  it("lists each worktree with its branch, and every local branch by its full name", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/listed");
    sh(path, "checkout", "-q", "--detach");
    const other = join(dir, "wt", "other");
    sh(clone, "worktree", "add", "-q", "-b", "test/other", other);
    // A tag with a branch's name makes the short ref name ambiguous.
    sh(clone, "branch", "plain");
    sh(clone, "tag", "plain");

    const worktrees = await listWorktrees(clone);
    expect(worktrees[0]).toEqual({ path: realpathSync(clone), branch: "main", prunable: false, locked: false });
    expect(worktrees.slice(1).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: realpathSync(other), branch: "test/other", prunable: false, locked: false },
      { path: realpathSync(path), branch: null, prunable: false, locked: false },
    ]);
    expect((await listBranches(clone)).sort()).toEqual(["main", "plain", "test/listed", "test/other"]);
  });

  it("marks worktrees whose folders are gone, and locked ones; forgetting one leaves the others, the locked ones and every branch", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/gone");
    const other = join(dir, "wt", "other");
    sh(clone, "worktree", "add", "-q", "-b", "test/other", other);
    const realOther = realpathSync(other);
    const locked = join(dir, "wt", "locked");
    sh(clone, "worktree", "add", "-q", "-b", "test/locked", locked);
    sh(clone, "worktree", "lock", locked);
    const realGone = realpathSync(path);
    const realLocked = realpathSync(locked);
    for (const gone of [path, other, locked]) rmSync(gone, { recursive: true, force: true });

    const before = await listWorktrees(clone);
    expect(before.find((w) => w.path === realGone)).toMatchObject({ prunable: true, locked: false });
    expect(before.find((w) => w.path === realLocked)).toMatchObject({ locked: true });

    const left = async () => (await listWorktrees(clone)).slice(1).map((w) => w.path).sort();
    await forgetWorktrees(clone, [realGone, realLocked]);
    expect(await left()).toEqual([realLocked, realOther].sort());
    // Its folder is back without what made it a worktree. Git only drops that along with every other missing one.
    mkdirSync(other);
    sh(clone, "worktree", "add", "-q", "-b", "test/third", path);
    rmSync(path, { recursive: true, force: true });
    await forgetWorktrees(clone, [realOther]);
    expect(await left()).toEqual([realLocked, realOther, realGone].sort());
    await forgetWorktrees(clone, [realOther, realGone]);
    expect(await left()).toEqual([realLocked]);
    expect(existsSync(other)).toBe(true);
    expect(await listBranches(clone)).toEqual(expect.arrayContaining(["test/gone", "test/other", "test/third"]));
  });
});

describe("forgetMissingWorktree", () => {
  it("forgets one whose folders are gone up to a symlink, and its branch", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"), "dir");
    const path = join(dir, "link", "repo", "one");
    sh(repo, "worktree", "add", "-q", "-b", "test/one", path);
    rmSync(join(dir, "real", "repo"), { recursive: true });
    expect(await forgetMissingWorktree(repo, path, "test/one")).toEqual({ branchKept: false });
    expect(await listWorktrees(repo)).toHaveLength(1);
  });

  it("doesn't fail on one replaced by a symlink to a disk that isn't there, and keeps the others", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    const [path, other] = [join(dir, "wt", "one"), join(dir, "wt", "other")];
    sh(repo, "worktree", "add", "-q", "-b", "test/one", path);
    sh(repo, "worktree", "add", "-q", "-b", "test/other", other);
    for (const gone of [path, other]) rmSync(gone, { recursive: true });
    symlinkSync(join(dir, "away"), path, "dir");
    expect(await forgetMissingWorktree(repo, path, "test/one")).toEqual({ branchKept: true });
    expect(await listWorktrees(repo)).toHaveLength(3);
    await forgetWorktrees(repo, (await listWorktrees(repo)).slice(1).map((w) => w.path));
    expect(await listWorktrees(repo)).toHaveLength(1);
  });
});

describe("a worktree's record that another git is still writing", () => {
  /** A worktree with a record that's only half there, as git leaves it for a moment, and what completes it. */
  function halfWritten(dir: string, repo = makeRepo(join(dir, "repo")), gitDir = join(repo, ".git")) {
    sh(repo, "worktree", "add", "-q", "-b", "test/other", join(dir, "other"));
    const record = join(gitDir, "worktrees/other/commondir");
    const whole = readFileSync(record, "utf8");
    writeFileSync(record, "");
    return { repo, complete: () => writeFileSync(record, whole) };
  }

  it("doesn't stop another worktree from being added, listed or removed", async () => {
    const dir = tempDir();
    const project = makeRepo(join(dir, "repo"));
    const old = join(dir, "old");
    sh(project, "worktree", "add", "-q", "-b", "test/old", old);
    const { repo, complete } = halfWritten(dir, project);
    // What each would run into.
    expect(() => sh(repo, "worktree", "list")).toThrow(/commondir/);
    const path = join(dir, "wt", "thread");
    const added = addWorktree(repo, path, "test/thread", "main");
    const listed = listWorktrees(repo);
    const removed = removeWorktree(repo, old, "test/old");
    // Git leaves the new branch behind when it dies there.
    await waitFor(() => existsSync(join(repo, ".git/refs/heads/test/thread")), "a first try");
    complete();
    await added;
    expect(await removed).toEqual({ branchKept: false });
    expect(existsSync(old)).toBe(false);
    expect((await listed).map((w) => w.branch)).toEqual(expect.arrayContaining(["main", "test/other"]));
    expect((await listWorktrees(repo)).find((w) => w.branch === "test/thread")).toMatchObject({ path: realpathSync(path) });
    expect(sh(path, "status", "--porcelain")).toBe("");
  });

  it("is recognized in a bare repository too", async () => {
    const dir = tempDir();
    const bare = join(dir, "bare");
    sh(dir, "clone", "-q", "--bare", makeRepo(join(dir, "source")), bare);
    const { repo, complete } = halfWritten(dir, bare, bare);
    expect(() => sh(repo, "worktree", "list")).toThrow(/ worktrees\/other\/commondir/);
    const listed = listWorktrees(repo);
    setTimeout(complete, 100);
    expect((await listed).map((w) => w.branch)).toContain("test/other");
  });

  it("doesn't matter either when the record goes while git reads it", async () => {
    const dir = tempDir();
    const { repo, complete } = halfWritten(dir);
    // Where git finds nothing, as when the record is deleted between its two looks.
    writeFileSync(join(repo, ".git/worktrees/other/commondir"), "../gone/../..\n");
    expect(() => sh(repo, "worktree", "list")).toThrow(/Invalid path '.*\/worktrees\/gone'/);
    const listed = listWorktrees(repo);
    setTimeout(complete, 100);
    expect((await listed).map((w) => w.branch)).toContain("test/other");
  });

  it("doesn't keep a merged branch from being deleted", async () => {
    const { repo, complete } = halfWritten(tempDir());
    sh(repo, "update-ref", "refs/heads/test/merged", "main");
    const deleted = deleteBranch(repo, "test/merged");
    setTimeout(complete, 100);
    expect(await deleted).toEqual({ branchKept: false });
    expect(await listBranches(repo)).not.toContain("test/merged");
  });

  it.each([
    ["commondir", ""],
    // Git before 2.44 writes this first, and the real one with another process.
    ["HEAD", `${"0".repeat(40)}\n`],
  ])("doesn't leave a new thread on an old commit by failing its fetch (%s)", async (file, half) => {
    const dir = tempDir();
    const { origin, clone, advanceOrigin } = makeClone(dir);
    sh(clone, "worktree", "add", "-q", "-b", "test/other", join(dir, "other"));
    const record = join(clone, ".git/worktrees/other", file);
    const whole = join(dir, "whole");
    copyFileSync(record, whole);
    writeFileSync(record, half);
    advanceOrigin();
    const old = sh(clone, "rev-parse", "origin/main");
    // The remote notes each fetch, and once `complete` is there completes the record at the second.
    const tries = join(dir, "tries");
    const complete = join(dir, "complete");
    sh(clone, "config", "remote.origin.uploadpack", `echo >> '${tries}'; [ $(wc -l < '${tries}') = 2 ] && [ -e '${complete}' ] && cp '${whole}' '${record}'; git-upload-pack`);
    // One that stays that way isn't fetched for over and over.
    expect(await resolveBaseRef(clone)).toBe("origin/main");
    expect(sh(clone, "rev-parse", "origin/main")).toBe(old);
    expect(readFileSync(tries, "utf8")).toBe("\n\n\n");

    advanceOrigin();
    writeFileSync(complete, "");
    rmSync(tries);
    expect(await resolveBaseRef(clone)).toBe("origin/main");
    expect(sh(clone, "rev-parse", "origin/main")).toBe(sh(origin, "rev-parse", "main"));
    expect(readFileSync(tries, "utf8")).toBe("\n\n");
  });

  it.each([
    "fatal: failed to read .git/worktrees/other/commondir: Undefined error: 0",
    "Schwerwiegend: Fehler beim Lesen von '/repo/.git/worktrees/other/locked': Datei oder Verzeichnis nicht gefunden",
    "fatal: lettura di .git/worktrees/other/commondir non riuscita: Success",
    "fatal: '.git/worktrees/other/locked'을(를) 읽는데 실패했습니다: 성공",
    "onulmaz: .git/worktrees/other/commondir okunamadı: Success",
    "фатална грешка: файлът „/repo/.git/worktrees/other/commondir“ не може да се прочете: Success",
    "致命错误：无法读取 worktrees/other/commondir：成功",
    "致命错误：bad object worktrees/other/HEAD",
  ])("is recognized in git's other languages: %s", async (stderr) => {
    const run = vi.fn().mockRejectedValueOnce(Object.assign(new Error("Command failed"), { stderr })).mockResolvedValue("done");
    expect(await readingWorktrees(run)).toBe("done");
  });

  it("isn't confused with a hook that names the new worktree's HEAD as it fails", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    writeFileSync(join(repo, ".git/hooks/post-checkout"), '#!/bin/sh\necho "refused: $(git rev-parse --git-path HEAD)" >&2\nexit 1\n', { mode: 0o755 });
    // Another try would only say the folder is already there.
    await expect(addWorktree(repo, join(dir, "wt"), "test/hook", "main")).rejects.toThrow(/refused: .*worktrees\/wt\/HEAD/);
  });

  it("isn't confused with a worktree in a folder with such a name", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    mkdirSync(join(repo, "stuck"));
    commit(repo, "stuck/file.txt", "a\n");
    const path = join(dir, "worktrees", "repo", "locked");
    await addWorktree(repo, path, "test/locked", "main");
    chmodSync(join(path, "stuck"), 0o555);
    try {
      // Another try would only say it's no longer a worktree.
      await expect(removeWorktree(repo, path, null)).rejects.toThrow(/failed to delete/);
    } finally {
      chmodSync(join(path, "stuck"), 0o755);
    }
  });

  it("is reported when it stays that way, and other failures are at once", async () => {
    const dir = tempDir();
    const { repo } = halfWritten(dir);
    await expect(listWorktrees(repo)).rejects.toThrow(/commondir/);
    const plain = makeRepo(join(dir, "plain"));
    await expect(addWorktree(plain, join(dir, "x"), "main", "main")).rejects.toThrow(/already exists/);
  });
});

describe("unpushedCommits", () => {
  it("counts the commits no remote branch has, and gives null without a remote", async () => {
    const dir = tempDir();
    const { path } = await worktreeFromOrigin(dir, "test/unpushed");
    expect(await unpushedCommits(path)).toBe(0);
    commit(path, "a.txt", "a\n");
    commit(path, "b.txt", "b\n");
    expect(await unpushedCommits(path)).toBe(2);

    const local = makeRepo(join(dir, "local"));
    expect(await unpushedCommits(local)).toBeNull();
    // A remote added but never fetched has nothing to compare with either.
    sh(local, "remote", "add", "origin", join(dir, "nowhere.git"));
    expect(await unpushedCommits(local)).toBeNull();
  });
});

describe("runSetupScript", () => {
  it("finishes when the script exits, even if it left a background process running", async () => {
    const dir = tempDir();
    const output: string[] = [];
    const started = Date.now();
    const pidFile = join(dir, "pid");
    let code: number;
    try {
      code = await runSetupScript(`sleep 30 & echo $! > "${pidFile}"; echo started`, dir, {}, (_s, text) => output.push(text));
    } finally {
      if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, "utf8")));
    }
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(output.join("")).toContain("started");
    expect(output.join("")).toContain("left processes running");
  });

  it("returns the script's exit code", async () => {
    expect(await runSetupScript("exit 3", tempDir(), {}, () => {})).toBe(3);
  });

  /** Runs a script whose background child ignores SIGTERM, and returns that child's pid once known. */
  async function stubbornChild(dir: string, signal: AbortSignal, killSignal?: AbortSignal) {
    const pidFile = join(dir, "pid");
    const run = runSetupScript(stubbornChildScript(pidFile), dir, {}, () => {}, signal, killSignal);
    run.catch(() => {}); // Rejections are asserted by the caller.
    return { run, pid: await waitForPid(pidFile) };
  }

  it("when cancelled, settles once the script exits and still kills a child that ignores SIGTERM", async () => {
    const abort = new AbortController();
    const { run, pid } = await stubbornChild(tempDir(), abort.signal);
    try {
      const cancelledAt = Date.now();
      abort.abort();
      await expect(run).rejects.toThrow(/cancelled/);
      // Settling doesn't wait for the 3 second SIGKILL that the stubborn child needs.
      expect(Date.now() - cancelledAt).toBeLessThan(2000);
      await waitFor(() => !isAlive(pid), "the child to be killed", 6000);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("the kill signal kills the script and its children at once, even mid-cancel", async () => {
    const abort = new AbortController();
    const kill = new AbortController();
    const { run, pid } = await stubbornChild(tempDir(), abort.signal, kill.signal);
    try {
      abort.abort(); // a cancel already under way…
      const killedAt = Date.now();
      kill.abort(); // …and then nimis quits
      await expect(run).rejects.toThrow(/cancelled/);
      await waitFor(() => !isAlive(pid), "the child to be killed", 2000);
      expect(Date.now() - killedAt).toBeLessThan(2000);
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });
});

describe("branch names", () => {
  it("accepts usual prefixes and rejects ones git can't use", async () => {
    expect(await isValidBranchPrefix("nimis/")).toBe(true);
    expect(await isValidBranchPrefix("rigidity/")).toBe(true);
    expect(await isValidBranchPrefix("bad prefix/")).toBe(false);
    expect(await isValidBranchPrefix("x..y/")).toBe(false);
  });

  it("slugifies titles into branch-safe names", () => {
    expect(slugify("Fix the login bug!")).toBe("fix-the-login-bug");
    expect(slugify("")).toBe("thread");
    expect(slugify("日本語のタイトル")).toBe("thread");
    expect(slugify("!!!")).toBe("thread");
    expect(slugify("a".repeat(100))).toHaveLength(40);
    expect(slugify(`${"word ".repeat(20)}`)).not.toMatch(/-$/);
  });

  it("makes short slugs of whole words for branch names", () => {
    const message = "Use retro diffusion to create a pixel art logo and open a PR to swap out the current one with it";
    expect(wordSlug(message, { maxWords: 4, maxChars: 30, dropFiller: true })).toBe("use-retro-diffusion-create");
    expect(wordSlug("Fix the flaky test", { maxWords: 4, dropFiller: true })).toBe("fix-flaky-test");
    // Never cut mid-word: stop at the last whole word that fits.
    expect(wordSlug("internationalisation localisation", { maxChars: 30 })).toBe("internationalisation");
    expect(wordSlug("add dark mode toggle to settings page", { maxChars: 20 })).toBe("add-dark-mode-toggle");
    // A first word that's too long on its own is cut, since there's nothing shorter to use.
    expect(wordSlug("a".repeat(50), { maxChars: 30 })).toHaveLength(30);
    // Only filler: keep it rather than name the branch "thread".
    expect(wordSlug("do it", { dropFiller: true })).toBe("do");
    expect(wordSlug("to the", { dropFiller: true })).toBe("to-the");
    expect(wordSlug("!!!")).toBe("thread");
    // Contractions stay whole words, so they don't leave "s" or "m" behind.
    expect(wordSlug("Let's add dark mode to the settings page", { maxWords: 4, dropFiller: true })).toBe("add-dark-mode-settings");
    expect(wordSlug("I'm seeing a crash when I open settings", { maxWords: 4, dropFiller: true })).toBe("seeing-crash-when-open");
    expect(wordSlug("Don’t break the API", { dropFiller: true })).toBe("dont-break-api");
  });
});
