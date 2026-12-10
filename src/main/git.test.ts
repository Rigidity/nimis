import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commit, makeClone, sh, tempDir } from "../test/helpers";
import { addWorktree, isValidBranchPrefix, removeWorktree, resolveBaseRef, slugify } from "./git";

/** A worktree on `branch`, created from the freshly fetched remote default branch like nimis does. */
async function worktreeFromOrigin(dir: string, branch: string) {
  const repo = makeClone(dir);
  repo.advanceOrigin(); // the clone's local main is now behind origin/main
  const base = await resolveBaseRef(repo.clone);
  const path = join(dir, "wt", "thread");
  await addWorktree(repo.clone, path, branch, base);
  return { ...repo, base, path };
}

describe("resolveBaseRef", () => {
  it("uses the freshly fetched remote default branch", async () => {
    const dir = tempDir();
    const repo = makeClone(dir);
    repo.advanceOrigin();
    expect(await resolveBaseRef(repo.clone)).toBe("origin/main");
    // The fetch brought in the new commit.
    expect(sh(repo.clone, "log", "--oneline", "origin/main")).toContain("upstream-1.txt");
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

  it("refuses to remove a worktree with uncommitted changes and leaves it alone", async () => {
    const dir = tempDir();
    const { clone, path } = await worktreeFromOrigin(dir, "test/dirty");
    writeFileSync(join(path, "README.md"), "edited\n");
    await expect(removeWorktree(clone, path, "test/dirty")).rejects.toThrow();
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(sh(clone, "branch", "--list", "test/dirty")).toContain("test/dirty");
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
});
