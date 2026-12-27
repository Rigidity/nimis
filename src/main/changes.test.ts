import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { reviewKey, type ChangeTotals } from "@shared/types";
import { commit, makeBackend, makeClone, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import type { BackendEvent, Thread } from "@shared/types";
import { MAX_REVIEW_IMAGE } from "./reviewContent";
import { ChangeTracker } from "./changes";
import { addWorktree, changesBase, countChanges, fileDiff, findChange, listChanges, MAX_UNTRACKED, resolveBaseRef } from "./git";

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

  it("finds the remote's default branch when the clone doesn't record it, whatever the remote is called", async () => {
    const t = await worktree();
    const commit = sh(t.path, "rev-parse", "HEAD");
    sh(t.clone, "remote", "set-head", "origin", "--delete");
    expect(await changesBase(t.clone, t.path)).toEqual({ ref: "origin/main", commit });
    sh(t.clone, "remote", "rename", "origin", "upstream");
    expect(await changesBase(t.clone, t.path)).toEqual({ ref: "upstream/main", commit });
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
    expect(await countChanges(t.clone, t.path)).toEqual(changes.totals);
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

  it("keeps each file's counts with it among renames, binary files and odd names", async () => {
    const t = await worktree();
    const lines = "1\n2\n3\n4\n5\n6\n7\n8\n";
    for (const [name, text] of [["b.txt", lines], [":c d.txt", "x\n"], ["tab\tname", "x\n"], ["gone.txt", "x\ny\n"], ["z.bin", "\0"]]) writeFileSync(join(t.path, name), text);
    sh(t.path, "add", "-A");
    sh(t.path, "commit", "-qm", "Files");
    const base = sh(t.path, "rev-parse", "HEAD");
    renameSync(join(t.path, "b.txt"), join(t.path, "a.txt"));
    writeFileSync(join(t.path, "a.txt"), `${lines}9\n`);
    writeFileSync(join(t.path, ":c d.txt"), "x\ny\nz\n");
    writeFileSync(join(t.path, "tab\tname"), "y\n");
    rmSync(join(t.path, "gone.txt"));
    writeFileSync(join(t.path, "z.bin"), "\0\0");
    sh(t.path, "add", "-A");
    sh(t.path, "commit", "-qm", "Change them");
    expect((await listChanges(t.path, base)).committed).toEqual([
      { path: ":c d.txt", oldPath: null, status: "modified", added: 2, removed: 0 },
      { path: "a.txt", oldPath: "b.txt", status: "renamed", added: 1, removed: 0 },
      { path: "gone.txt", oldPath: null, status: "deleted", added: 0, removed: 2 },
      { path: "tab\tname", oldPath: null, status: "modified", added: 1, removed: 1 },
      { path: "z.bin", oldPath: null, status: "modified", added: null, removed: null },
    ]);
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

  it("tells a file removed from the index but still on disk apart from its untracked copy, and leaves out nested repositories", async () => {
    const t = await worktree();
    sh(t.path, "rm", "-q", "--cached", "README.md");
    execFileSync("git", ["init", "-q", join(t.path, "nested")]);
    writeFileSync(join(t.path, "nested", "x.txt"), "x\n");
    const { uncommitted } = await listChanges(t.path, null);
    expect(uncommitted.map((f) => [f.path, f.status, !!f.untracked])).toEqual([
      ["README.md", "deleted", false],
      ["README.md", "added", true],
    ]);
    const [deleted, replacement] = uncommitted.map(file => reviewKey({ ...file, source: "uncommitted" }));
    expect(new Set([deleted]).has(replacement)).toBe(false);
    expect(await fileDiff(t.path, null, "uncommitted", uncommitted[1])).toMatch(/^\+hi$/m);
  });

  it("never writes the checkout's index, even when files' timestamps are stale", async () => {
    const t = await worktree();
    const base = sh(t.path, "rev-parse", "HEAD");
    commit(t.path, "a.txt", "one\n");
    const index = sh(t.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = statSync(index).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    // Same contents, newer timestamps: a plain `git diff HEAD` would refresh (rewrite) the index here.
    const later = new Date(Date.now() + 5000);
    for (const file of ["a.txt", "README.md"]) utimesSync(join(t.path, file), later, later);
    const changes = await listChanges(t.path, base);
    await countChanges(t.clone, t.path);
    await fileDiff(t.path, base, "uncommitted", { path: "a.txt", oldPath: null, status: "modified", added: 0, removed: 0 });
    expect(changes.uncommitted).toEqual([]);
    expect(statSync(index).mtimeMs).toBe(before);
  });

  it("counts a symlink as a line and a large untracked file as binary, and cuts long diffs short", async () => {
    const t = await worktree();
    symlinkSync("README.md", join(t.path, "link"));
    writeFileSync(join(t.path, "big.txt"), "x\n".repeat(600_000)); // 1.2MB
    const { uncommitted } = await listChanges(t.path, null);
    expect(uncommitted.map((f) => [f.path, f.added])).toEqual([
      ["big.txt", null],
      ["link", 1],
    ]);
    const diff = await fileDiff(t.path, null, "uncommitted", uncommitted[0]);
    expect(diff.length).toBeLessThan(1.1 * 1024 * 1024);
    expect(diff).toMatch(/too long to show\)\n$/);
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

describe("countChanges", () => {
  type Worktree = { clone: string; path: string; dir: string };

  /** Counts a worktree's changes, checking they're what the full listing adds up to. */
  async function counted(t: Pick<Worktree, "clone" | "path">) {
    const { totals } = await listChanges(t.path, (await changesBase(t.clone, t.path))?.commit ?? null);
    expect(await countChanges(t.clone, t.path)).toEqual(totals);
    return totals;
  }

  /** Leaves a worktree with a commit, a staged change, an unstaged one, a rename and an untracked file. */
  function work(path: string) {
    commit(path, "old.txt", "1\n2\n3\n4\n5\n6\n");
    sh(path, "mv", "old.txt", "new.txt");
    writeFileSync(join(path, "staged.txt"), "a\nb\n");
    sh(path, "add", "staged.txt");
    writeFileSync(join(path, "README.md"), "changed\n");
    writeFileSync(join(path, "untracked.txt"), "x\ny\n");
  }
  const worked = { added: 11, removed: 1, files: 4 };

  /** The git commands `use` runs, less any git starts itself. */
  async function runs(dir: string, use: () => Promise<unknown>) {
    const trace = join(dir, "trace");
    mkdirSync(trace);
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      await use();
    } finally {
      delete process.env.GIT_TRACE2_EVENT;
    }
    const events = readdirSync(trace).flatMap((f) => readFileSync(join(trace, f), "utf8").trim().split("\n")).map((line) => JSON.parse(line));
    return events.filter((e) => e.event === "start" && !e.sid.includes("/")).map((e) => e.argv[1]).sort();
  }

  it("counts commits, staged and unstaged edits, renames and untracked files in two runs of git", async () => {
    const t = await worktree();
    work(t.path);
    expect(await counted(t)).toEqual(worked);
    t.advanceOrigin();
    await resolveBaseRef(t.clone); // origin/main moving on doesn't change what the thread did.
    expect(await counted(t)).toEqual(worked);
    expect(await runs(t.dir, () => countChanges(t.clone, t.path))).toEqual(["diff", "ls-files"]);
    // A rename of a file the base has is one file, with only the lines that changed.
    sh(t.path, "checkout", "-qf", "HEAD", "--", "README.md");
    sh(t.path, "mv", "README.md", "READ ME.md");
    expect(await counted(t)).toEqual({ added: 10, removed: 0, files: 4 });
  });

  it("counts on a detached HEAD and during a merge conflict", async () => {
    const t = await worktree();
    work(t.path);
    sh(t.path, "checkout", "-q", "--detach");
    expect(await counted(t)).toEqual(worked);
    sh(t.path, "add", "-A");
    sh(t.path, "commit", "-qm", "Mine");
    sh(t.path, "checkout", "-q", "-b", "theirs", "HEAD~1");
    commit(t.path, "README.md", "theirs\n");
    expect(() => sh(t.path, "merge", "-q", "HEAD@{2}")).toThrow();
    expect(sh(t.path, "ls-files", "--unmerged")).not.toBe("");
    expect((await counted(t)).files).toBeGreaterThan(0);
  });

  it("finds the index and the base through links that only git can follow", async () => {
    const t = await worktree();
    // The folder is reached through a symlink, and its relative link leads out of where that really is.
    mkdirSync(join(t.dir, "deep", "er"), { recursive: true });
    sh(t.clone, "worktree", "move", t.path, join(t.dir, "deep", "er", "wt"));
    symlinkSync(join(t.dir, "deep", "er"), join(t.dir, "short"));
    const path = join(t.dir, "short", "wt");
    work(path);
    expect(await counted({ clone: t.clone, path })).toEqual(worked);
    const gitDir = sh(path, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(path, ".git"), `gitdir: ${relative(realpathSync(path), gitDir)}\n`);
    expect(await counted({ clone: t.clone, path })).toEqual(worked);
    writeFileSync(join(path, ".git"), `gitdir: ${gitDir}\n\n`);
    expect(await counted({ clone: t.clone, path })).toEqual(worked);
    // A broken link is an error, not a checkout with everything deleted.
    writeFileSync(join(path, ".git"), `gitdir: ${gitDir}-gone\n`);
    await expect(countChanges(t.clone, path)).rejects.toThrow();
  });

  it("counts submodules that moved or have changes of their own", async () => {
    const t = await worktree();
    sh(t.path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", t.origin, "sub");
    sh(t.path, "commit", "-qm", "Add a submodule");
    expect(await counted(t)).toEqual({ added: 4, removed: 0, files: 2 });
    commit(join(t.path, "sub"), "inner.txt", "1\n");
    expect((await counted(t)).files).toBe(2);
    writeFileSync(join(t.path, "sub", "README.md"), "dirty\n");
    writeFileSync(join(t.path, "sub", "untracked.txt"), "x\n");
    await counted(t);
  });

  it("counts from the same base when origin's default branch isn't recorded, or was pruned", async () => {
    const t = await worktree();
    work(t.path);
    sh(t.clone, "remote", "set-head", "origin", "--delete");
    expect(await counted(t)).toEqual(worked);
    // A commit rather than a branch, which fetching doesn't move, isn't origin's default branch.
    sh(t.clone, "update-ref", "refs/remotes/origin/HEAD", sh(t.path, "rev-parse", "HEAD"));
    expect(await counted(t)).toEqual(worked);
    sh(t.clone, "update-ref", "-d", "refs/remotes/origin/HEAD");
    sh(t.clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
    // Without a base, only what isn't committed counts.
    expect(await counted(t)).toEqual({ added: 5, removed: 1, files: 4 });
    sh(t.clone, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    sh(t.clone, "remote", "rename", "origin", "upstream");
    expect(await counted(t)).toEqual(worked);
  });

  it("counts only what isn't committed once the project's folder doesn't lead to its repository, as the Changes panel does", async () => {
    const t = await worktree();
    work(t.path);
    const uncommitted = { added: 5, removed: 1, files: 4 };
    expect(await counted({ clone: join(t.clone, "gone"), path: t.path })).toEqual(uncommitted);
    // Emptied, a submodule's folder is part of the repository around it, whose default branch isn't its own.
    const around = makeClone(join(t.dir, "around"));
    sh(around.clone, "branch", "-q", "-m", "trunk");
    sh(around.clone, "push", "-q", "origin", "trunk");
    sh(around.clone, "remote", "set-head", "origin", "trunk");
    sh(around.clone, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", t.origin, "sub");
    sh(around.clone, "commit", "-qm", "Add a submodule");
    const sub = { clone: join(around.clone, "sub"), path: join(t.dir, "of-sub") };
    sh(sub.clone, "worktree", "add", "-q", "-b", "mine", sub.path);
    work(sub.path);
    expect(await counted(sub)).toEqual(worked);
    sh(around.clone, "submodule", "deinit", "-q", "-f", "sub");
    expect(await counted(sub)).toEqual(uncommitted);
  });

  it("counts from the main checkout's branch when there's no remote", async () => {
    const p = await makeProject();
    const path = join(p.dir, "wt");
    await addWorktree(p.repo, path, "test/x", "main");
    work(path);
    expect((await counted({ clone: p.repo, path })).files).toBe(4);
  });

  it("counts without a common commit, and with several equally good ones", async () => {
    const t = await worktree();
    commit(t.path, "a.txt", "a\n");
    const a = sh(t.path, "rev-parse", "HEAD");
    const root = sh(t.path, "rev-parse", "HEAD~1");
    sh(t.path, "checkout", "-q", "-b", "other", root);
    commit(t.path, "b.txt", "b\n");
    const b = sh(t.path, "rev-parse", "HEAD");
    sh(t.path, "merge", "-q", "--no-edit", a);
    sh(t.clone, "update-ref", "refs/remotes/origin/main", sh(t.path, "rev-parse", "HEAD"));
    sh(t.path, "checkout", "-q", "test/thread");
    sh(t.path, "merge", "-q", "--no-edit", b);
    commit(t.path, "mine.txt", "1\n2\n");
    expect(sh(t.path, "merge-base", "--all", "HEAD", "origin/main").split("\n")).toHaveLength(2);
    expect((await counted(t)).files).toBe(2);
    sh(t.path, "checkout", "-q", "--orphan", "fresh");
    sh(t.path, "commit", "-qm", "Unrelated");
    writeFileSync(join(t.path, "mine.txt"), "1\n");
    expect(await counted(t)).toEqual({ added: 0, removed: 1, files: 1 });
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
    expect(await findChange(t.path, base, "uncommitted", "a.txt", false)).toMatchObject({ path: "a.txt", status: "modified" });
    expect(await findChange(t.path, base, "uncommitted", "a.txt", true)).toBeNull();
    expect(await findChange(t.path, base, "committed", "new.txt", false)).toBeNull();
    expect(u).toContain("+two");
    expect(u).not.toContain("+one");

    const n = await fileDiff(t.path, base, "uncommitted", uncommitted.find((f) => f.path === "new.txt")!);
    expect(n).toContain("+fresh");
  });
});

describe("Backend changes", () => {
  it("previews the exact two Git versions for working, staged, historical and renamed images", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const cwd = t.thread(id)!.worktreePath!;
    const path = "art #1.png";
    const write = (value: number) => {
      const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, value]);
      writeFileSync(join(cwd, path), bytes);
      return "data:image/png;base64," + bytes.toString("base64");
    };
    const read = (source = "uncommitted", untracked = false) => t.backend.reviewFile(id, { path, source, untracked });
    const first = write(1);
    expect(await read("uncommitted", true)).toMatchObject({ binary: true, before: "", after: first });
    sh(cwd, "add", path);
    sh(cwd, "commit", "-qm", "Add image");
    const second = write(2);
    sh(cwd, "add", path);
    const staged = await read();
    expect(staged).toMatchObject({ before: first, after: second });
    const poll = { source: "uncommitted", path, knownBinary: staged.binaryVersion };
    expect(await t.backend.reviewFile(id, poll)).toMatchObject({ binary: true, before: "", after: "" });
    const third = write(3);
    expect(await t.backend.reviewFile(id, poll)).toMatchObject({ before: first, after: third });
    sh(cwd, "commit", "-qm", "Replace image");
    expect(await read()).toMatchObject({ before: second, after: third });
    expect(await read("committed")).toMatchObject({ before: "", after: second });
    truncateSync(join(cwd, path), 65 * 1024 * 1024);
    expect(await read()).toMatchObject({ before: second, after: expect.stringContaining("64 MiB") });
    write(3);
    const revision = sh(cwd, "rev-parse", "HEAD");
    sh(cwd, "rm", "--cached", "-q", path);
    expect(await read()).toMatchObject({ before: second, after: "" });
    expect(await read("uncommitted", true)).toMatchObject({ before: "", after: third });
    write(2);
    sh(cwd, "add", path);
    sh(cwd, "mv", path, "renamed");
    expect(await t.backend.reviewFile(id, { source: "uncommitted", path: "renamed" })).toMatchObject({ before: second, after: second });
    expect(await read(revision)).toMatchObject({ before: first, after: second });
  });

  it("only previews supported, bounded image bytes from eligible files without following links", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "first turn");
    const read = (path: string) => t.backend.reviewFile(id, { source: "uncommitted", untracked: true, path });
    const outside = join(tempDir(), "outside.png");
    const bytes = Buffer.from("GIF89a\0outside");
    writeFileSync(outside, bytes);
    symlinkSync(outside, join(t.repo, "link.png"));
    expect(await read("link.png")).toMatchObject({ mode: "120000", after: outside });
    await expect(read(outside)).rejects.toThrow("no longer in changes");
    const svg = '<svg><image href="https://example.org/track"/></svg>';
    writeFileSync(join(t.repo, "fake.png"), svg);
    expect(await read("fake.png")).toMatchObject({ before: "", after: svg, mode: "100644" });
    writeFileSync(join(t.repo, "unknown.png"), "bad\0data");
    expect(await read("unknown.png")).toMatchObject({ binary: true, after: "Unsupported binary file." });
    writeFileSync(join(t.repo, "large.gif"), Buffer.concat([bytes, Buffer.alloc(MAX_REVIEW_IMAGE)]));
    expect(await read("large.gif")).toMatchObject({ binary: true, after: expect.stringContaining("5 MiB") });
  });

  it("reports HEAD even when an external commit leaves totals unchanged", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "first turn");
    const cwd = t.thread(thread.id)!.worktreePath!;
    const request = { source: "uncommitted", path: "README.md" };
    writeFileSync(join(cwd, request.path), "first\n");
    const before = await t.backend.getChanges(thread.id);
    writeFileSync(join(cwd, request.path), "other\n");
    expect(await t.backend.getChanges(thread.id)).toEqual(before);
    expect((await t.backend.reviewFile(thread.id, request)).after).toBe("other\n");
    sh(cwd, "commit", "-qam", "External edit");
    const after = await t.backend.getChanges(thread.id);
    expect(after?.totals).toEqual(before?.totals);
    expect(after?.head).toBe(sh(cwd, "rev-parse", "HEAD"));
    expect(after?.head).not.toBe(before?.head);
    const key = reviewKey(request);
    for (const value of ["first", "other", null]) {
      t.backend.setViewed(thread.id, key, value);
      expect(t.events.at(-1)).toEqual({ type: "viewed-changed", threadId: thread.id, key, marked: value !== null });
      expect(t.backend.viewedPaths(thread.id)).toEqual(value ? [key] : []);
    }
  });

  it("compares Git text in a CRLF checkout and remembers executable changes separately", async () => {
    const t = await makeProject();
    commit(t.repo, ".gitattributes", "*.ts text eol=crlf\n");
    commit(t.repo, "script.ts", "a\nb\n");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "first turn");
    const cwd = t.thread(thread.id)!.worktreePath!;
    const request = { source: "uncommitted", path: "script.ts" };
    const path = join(cwd, request.path);
    const fresh = { ...request, path: "fresh.ts", untracked: true };
    writeFileSync(join(cwd, fresh.path), "a\r\nb\r\n");
    const seen = await t.backend.reviewFile(thread.id, fresh);
    t.backend.setViewed(thread.id, reviewKey(fresh), seen.after, seen.mode);
    sh(cwd, "add", fresh.path);
    const staged = await t.backend.reviewFile(thread.id, { ...fresh, untracked: false });
    expect(staged.after).toBe(staged.viewed);
    expect(staged.mode).toBe(staged.viewedMode);
    chmodSync(path, 0o755);
    const mode = await t.backend.reviewFile(thread.id, request);
    expect(mode).toMatchObject({ oldMode: "100644", mode: "100755", before: "a\nb\n", after: "a\nb\n" });
    t.backend.setViewed(thread.id, reviewKey(request), mode.after, mode.mode);
    writeFileSync(path, "a\r\nc\r\n");
    expect(await t.backend.reviewFile(thread.id, request)).toMatchObject({ mode: "100755", after: "a\nc\n", viewedMode: "100755" });
    sh(cwd, "commit", "-qam", "Edit script");
    expect(await t.backend.reviewFile(thread.id, { ...request, source: "committed" })).toMatchObject({
      mode: "100755",
      oldMode: "100644",
      after: "a\nc\n",
    });
  });

  it("retries a missing PR image on refresh, then caches both sides", async () => {
    const t = await makeProject();
    let attempts = 0;
    const before = "data:image/gif;base64,R0lGODlh";
    const after = "data:image/png;base64,iVBORw0KGgo=";
    t.github.review = async () => ({
      revision: "head.base",
      files: [{ path: "art", status: "modified", oldPath: null, added: null, removed: null }],
      async read() {
        return { binary: true, before, after: ++attempts === 1 ? "Image unavailable." : after };
      },
    });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const { ref: source } = await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
    const { revision } = await t.backend.reviewList(id, source);
    const read = () => t.backend.reviewFile(id, { source, path: "art", revision });
    expect(await read()).toMatchObject({ before, after: "Image unavailable." });
    expect(await read()).toMatchObject({ before, after });
    expect(await read()).toMatchObject({ before, after });
    expect(attempts).toBe(2);
  });

  it("keeps PR snapshots local to each thread, pins the merge base and rechecks links even on cache hits", async () => {
    const t = await makeProject();
    let reads = 0;
    let base = "first";
    t.github.review = async () => {
      const before = base;
      return {
        revision: "tip." + before,
        files: [{ path: "a", oldPath: null, status: "modified", added: 1, removed: 1 }],
        async read() {
          reads++;
          return { before, after: "tip" };
        },
      };
    };
    const link = async (role: "reviewing" | "implementing") => {
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      const pr = await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", role);
      return { id, pr };
    };
    const a = await link("reviewing"),
      b = await link("implementing");
    const source = a.pr.ref;
    const request = { source, path: "a", revision: (await t.backend.reviewList(a.id, source)).revision };
    t.backend.setViewed(a.id, reviewKey(request), "tip");
    expect(await t.backend.reviewFile(a.id, request)).toMatchObject({ before: "first", viewed: "tip" });
    expect(await t.backend.reviewFile(b.id, request)).toMatchObject({ before: "first", viewed: null });
    expect(reads).toBe(1);
    base = "second";
    const { revision } = await t.backend.reviewList(a.id, source);
    expect(await t.backend.reviewFile(a.id, { ...request, revision })).toMatchObject({ before: "second", viewed: "tip" });
    expect(reads).toBe(2);
    t.backend.removeLink(a.id, a.pr.id);
    await expect(t.backend.reviewFile(a.id, request)).rejects.toThrow("Link this PR first");
    expect(reads).toBe(2);
  });

  it("reads complete revisions and snapshots without accepting arbitrary paths or revisions", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "first turn");
    const cwd = t.thread(thread.id)!.worktreePath!;
    const request = { source: "uncommitted", path: "review.ts", untracked: true };
    writeFileSync(join(cwd, request.path), "+x\nlast");
    expect(await t.backend.reviewFile(thread.id, request)).toMatchObject({ before: "", after: "+x\nlast" });
    t.backend.setViewed(thread.id, reviewKey(request), "+x\nlast");
    sh(cwd, "add", request.path);
    writeFileSync(join(cwd, request.path), "+x\nchanged");
    expect(await t.backend.reviewFile(thread.id, { ...request, untracked: false })).toMatchObject({
      after: "+x\nchanged",
      viewed: "+x\nlast",
    });
    expect(reviewKey({ ...request, separateDeletion: true })).not.toBe(reviewKey(request));
    await expect(t.backend.reviewFile(thread.id, { ...request, path: "../outside" })).rejects.toThrow();
    await expect(t.backend.reviewList(thread.id, "--all")).rejects.toThrow();
    await expect(t.backend.reviewList(thread.id, "a/b#1")).rejects.toThrow();
    commit(cwd, request.path, "first\n");
    commit(cwd, request.path, "second\n");
    sh(cwd, "config", "log.showSignature", "true");
    const history = await t.backend.reviewCommits(thread.id);
    expect(history.map((c) => c.sha)).toEqual([sh(cwd, "rev-parse", "HEAD"), sh(cwd, "rev-parse", "HEAD^")]);
    const [head] = history;
    expect((await t.backend.reviewList(thread.id, head.sha)).files[0].path).toBe(request.path);
    expect(await t.backend.reviewFile(thread.id, { source: head.sha, path: request.path })).toMatchObject({ before: "first\n", after: "second\n" });
    expect(await t.backend.reviewFile(thread.id, { source: "committed", path: request.path })).toMatchObject({ before: "", after: "second\n" });
  });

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

    // Reading the changes counts them too, so the sidebar keeps up with an open panel between turns.
    await t.backend.changesCounted();
    writeFileSync(join(worktreePath!, "more.txt"), "c\n");
    const changes = await t.backend.getChanges(thread.id);
    expect(t.backend.changeTotals()[thread.id]).toEqual({ added: 3, removed: 0, files: 2 });
    expect(totals()).toEqual({ added: 3, removed: 0, files: 2 });
    expect(changes?.base?.ref).toBe("main");
    expect(changes?.uncommitted.map((f) => f.path)).toEqual(["made.txt", "more.txt"]);
    expect(await t.backend.getFileDiff(thread.id, "uncommitted", "made.txt", true)).toContain("+b");
    // Only files the listing has: an untracked file's diff reads it whole.
    await expect(t.backend.getFileDiff(thread.id, "uncommitted", "../../etc/passwd", true)).rejects.toThrow(/no uncommitted changes/);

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

  it("counts a new worktree's changes once it's created, before its first turn ends", async () => {
    const t = await makeProject();
    // A tool call waiting for approval holds the first turn open, with no result yet to count after.
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "worktree" });
    await waitFor(() => t.backend.changeTotals()[thread.id] !== undefined, "the first count");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    expect(t.backend.changeTotals()[thread.id]).toEqual({ added: 0, removed: 0, files: 0 });
    await t.backend.interruptThread(thread.id);
  });

  it("counts again after each tool call, while the turn is still going", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    // "tools" asks to run Bash, then to Edit. Change a file while the first approval waits, once every
    // count asked for so far is done: from here, only the Bash call's result asks for one before the turn ends.
    t.backend.sendMessage(thread.id, "tools");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the Bash approval");
    await t.backend.changesCounted();
    writeFileSync(join(t.thread(thread.id)!.worktreePath!, "made.txt"), "a\n");
    // The Bash call's result counts again, while the turn waits on the Edit approval.
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.backend.changeTotals()[thread.id]?.files === 1, "the changes to be counted");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
  });

  it("counts every worktree thread's changes when it starts, settled ones too", async () => {
    const t = await makeProject();
    const open = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    const settled = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    const local = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => [open, settled, local].every((th) => t.statusOf(th.id) === "idle"), "the first turns");
    await t.backend.settleThread(settled.id);
    writeFileSync(join(t.thread(open.id)!.worktreePath!, "a.txt"), "1\n");
    writeFileSync(join(t.thread(settled.id)!.worktreePath!, "b.txt"), "1\n2\n");
    t.backend.shutdown();

    const again = await makeBackend(t.dir, { backend: { countChangesOnStart: true } });
    await waitFor(() => Object.keys(again.backend.changeTotals()).length === 2, "the counts");
    expect(again.backend.changeTotals()).toEqual({ [open.id]: { added: 1, removed: 0, files: 1 }, [settled.id]: { added: 2, removed: 0, files: 1 } });
    again.backend.shutdown();
  });

  it("reads a project in a subfolder of its repository from the repository's top", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    mkdirSync(join(repo, "sub"));
    commit(repo, "sub/t.txt", "one\n");
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(join(repo, "sub"));
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    writeFileSync(join(repo, "sub", "t.txt"), "one\ntwo\n");
    writeFileSync(join(repo, "sub", "new.txt"), "x\n");

    const changes = await t.backend.getChanges(thread.id);
    expect(changes?.uncommitted).toEqual([
      { path: "sub/new.txt", oldPath: null, status: "added", added: 1, removed: 0, untracked: true },
      { path: "sub/t.txt", oldPath: null, status: "modified", added: 1, removed: 0 },
    ]);
    expect(await t.backend.getFileDiff(thread.id, "uncommitted", "sub/t.txt", false)).toContain("+two");
    expect(await t.backend.getFileDiff(thread.id, "uncommitted", "sub/new.txt", true)).toContain("+x");
  });

  it("has nothing to show for a worktree thread whose worktree is gone", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    rmSync(t.thread(thread.id)!.worktreePath!, { recursive: true, force: true });
    expect(await t.backend.getChanges(thread.id)).toBeNull();
  });
});

describe("ChangeTracker", () => {
  /** A tracker over one worktree thread, with a store whose thread a test can change. */
  async function tracker() {
    const t = await worktree();
    const thread = { id: "t", projectId: "p", worktreePath: t.path, workspace: "worktree", cwd: t.path, settledAt: null } as unknown as Thread;
    const store = { getThread: () => (thread.worktreePath === "gone" ? undefined : thread), getProject: () => ({ path: t.clone }), listThreads: () => [thread] };
    const events: BackendEvent[] = [];
    const onEmit: (() => void)[] = [];
    const changes = new ChangeTracker(store as never, (e) => {
      events.push(e);
      onEmit.shift()?.();
    }, 10);
    return { t, thread, changes, events, onEmit };
  }

  it("counts again when asked during a count, so a change made meanwhile isn't missed", async () => {
    const { t, changes, events, onEmit } = await tracker();
    let again: Promise<void> | undefined;
    // While the first count is still going (recording its totals), a file changes and a count is asked for.
    onEmit.push(() => {
      writeFileSync(join(t.path, "late.txt"), "1\n");
      again = changes.count("t");
    });
    await changes.count("t");
    await again;
    expect(events.at(-1)).toEqual({ type: "changes-updated", threadId: "t", totals: { added: 1, removed: 0, files: 1 } });
  });

  it("counts nothing once stopped", async () => {
    const { changes, events } = await tracker();
    changes.schedule("t");
    changes.stop();
    await new Promise((r) => setTimeout(r, 50));
    await changes.count("t");
    expect(events).toEqual([]);
  });

  it("doesn't record totals for a thread deleted while it counted", async () => {
    const { thread, changes, events } = await tracker();
    const counting = changes.count("t");
    thread.worktreePath = "gone";
    await counting;
    expect(events).toEqual([]);
    expect(changes.all()).toEqual({});
  });
});
