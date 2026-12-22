import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reviewKey, turnSource } from "@shared/types";
import type { AgentRunner, RunnerHooks } from "./runner";
import { FakeRunner } from "../sandbox/fakeRunner";
import { commit, makeBackend, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { workAtRisk } from "./git";
import { KEEP_MS, KEEP_TURNS, MAX_FILE_BYTES, writeTree } from "./turnSnapshots";

/** A repository, and its snapshot's files by path. */
function repo() {
  const path = makeRepo(join(tempDir(), "repo"));
  const write = (file: string, text: string | Buffer) => {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), text);
  };
  const snapshot = async () => {
    const { tree, skipped } = await writeTree(path);
    const files = sh(path, "ls-tree", "-r", "--name-only", tree).split("\n").filter(Boolean);
    return { tree, files, skipped: skipped.map((f) => f.path), read: (file: string) => sh(path, "show", `${tree}:${file}`) };
  };
  return { path, write, snapshot };
}

const refs = (path: string) => sh(path, "for-each-ref", "--format=%(refname)", "refs/nimis").split("\n").filter(Boolean);

describe("writeTree", () => {
  it("holds the files as they are on disk, less ignored ones, leaving the index, branch and files alone", async () => {
    const t = repo();
    commit(t.path, ".gitignore", "ignored/\n");
    commit(t.path, "gone.txt", "x\n");
    commit(t.path, "forced.log", "tracked\n");
    t.write(".gitignore", "ignored/\n*.log\n");
    t.write("staged.txt", "staged\n");
    sh(t.path, "add", "staged.txt");
    t.write("staged.txt", "staged, then edited\n");
    t.write("README.md", "edited\n");
    t.write("new/file with spaces é.txt", "new\n");
    t.write("ignored/secret", "no\n");
    t.write("forced.log", "tracked although ignored\n");
    rmSync(join(t.path, "gone.txt"));
    const index = join(t.path, ".git", "index");
    const before = [sh(t.path, "status", "--porcelain=v2", "--branch", "--untracked-files=all"), sh(t.path, "ls-files", "--stage"), sh(t.path, "for-each-ref")];
    const bytes = readFileSync(index);

    const { files, read, skipped } = await t.snapshot();
    expect(bytes.equals(readFileSync(index))).toBe(true);
    expect(files).toEqual([".gitignore", "README.md", "forced.log", expect.stringContaining("file with spaces"), "staged.txt"]);
    expect(read("staged.txt")).toBe("staged, then edited");
    expect(read("README.md")).toBe("edited");
    expect(read("forced.log")).toBe("tracked although ignored");
    expect(skipped).toEqual([]);
    expect([sh(t.path, "status", "--porcelain=v2", "--branch", "--untracked-files=all"), sh(t.path, "ls-files", "--stage"), sh(t.path, "for-each-ref")]).toEqual(before);
  });

  it("copes with a merge conflict, files and folders that swapped places, links, and a nested repository", async () => {
    const t = repo();
    commit(t.path, "both.txt", "base\n");
    t.write("folder/x", "1\n");
    t.write("file", "1\n");
    sh(t.path, "add", ".");
    sh(t.path, "commit", "-qm", "More");
    sh(t.path, "checkout", "-qb", "other");
    commit(t.path, "both.txt", "theirs\n");
    sh(t.path, "checkout", "-q", "main");
    commit(t.path, "both.txt", "ours\n");
    expect(() => sh(t.path, "merge", "other")).toThrow();
    rmSync(join(t.path, "folder"), { recursive: true });
    t.write("elsewhere/x", "2\n");
    symlinkSync("elsewhere", join(t.path, "folder"));
    rmSync(join(t.path, "file"));
    t.write("file/inside", "3\n");
    makeRepo(join(t.path, "nested"));

    const { files, read } = await t.snapshot();
    expect(files).toEqual(["README.md", "both.txt", "elsewhere/x", "file/inside", "folder"]);
    expect(read("both.txt")).toContain("<<<<<<<");
    expect(read("folder")).toBe("elsewhere");
    expect(sh(t.path, "ls-files", "--unmerged")).not.toBe("");
  });

  it("works before the first commit without creating an index", async () => {
    const path = join(tempDir(), "empty");
    mkdirSync(path);
    sh(path, "init", "-q");
    writeFileSync(join(path, "a.txt"), "a\n");
    const { tree } = await writeTree(path);
    expect(sh(path, "ls-tree", "--name-only", tree)).toBe("a.txt");
    expect(existsSync(join(path, ".git", "index"))).toBe(false);
  });

  it("names large and unreadable files instead of reading them", async () => {
    const t = repo();
    t.write("large.bin", Buffer.alloc(MAX_FILE_BYTES + 1));
    t.write("locked.txt", "x\n");
    chmodSync(join(t.path, "locked.txt"), 0);
    const { files, skipped } = await t.snapshot();
    expect(files).toEqual(["README.md"]);
    expect(skipped.sort()).toEqual(["large.bin", "locked.txt"]);
  });

  it("doesn't run the user's hooks", async () => {
    const t = repo();
    const hook = join(t.path, ".git", "hooks", "post-index-change");
    writeFileSync(hook, `#!/bin/sh\ntouch "${join(t.path, "..", "ran")}"\n`);
    chmodSync(hook, 0o755);
    t.write("a.txt", "a\n");
    await t.snapshot();
    expect(existsSync(join(t.path, "..", "ran"))).toBe(false);
  });
});

/** A project whose agent, once a turn's start is recorded, does what `work` was given before it answers. */
async function project(provider: "claude" | "codex" = "claude", dir?: string) {
  const edits: (() => void | Promise<void>)[] = [];
  let backend: Awaited<ReturnType<typeof makeBackend>>["backend"];
  const runner = (thread: ConstructorParameters<typeof FakeRunner>[0], hooks: RunnerHooks): AgentRunner => {
    const fake = new FakeRunner(thread, hooks, { timeScale: 0.02 });
    const send = fake.send.bind(fake);
    fake.send = (...args) => {
      const edit = edits.shift();
      void (async () => {
        if (edit) await backend.turnsRecorded();
        await edit?.();
        send(...args);
      })();
    };
    return fake;
  };
  const t = dir ? { ...(await makeBackend(dir, { runner })), dir } : await makeProject({ runner });
  backend = t.backend;
  const ended = (id: string) => t.backend.getEvents(id).filter((e) => e.event.kind === "turn-end" || e.event.kind === "error").length;
  return {
    ...t,
    /** Starts a thread whose first turn makes `edit`. */
    async start(edit: () => void, prompt = "first", workspace: "local" | "worktree" = "local") {
      edits.push(edit);
      const [project] = t.backend.listProjects();
      const { id } = await t.backend.createThread({ projectId: project.id, prompt, workspace, provider });
      await waitFor(() => ended(id) === 1, "the first turn");
      await t.backend.turnsRecorded();
      return id;
    },
    async turn(id: string, edit: () => void, text = "next") {
      const before = ended(id);
      edits.push(edit);
      t.backend.sendMessage(id, text);
      await waitFor(() => ended(id) > before, `the turn "${text}"`);
      await t.backend.turnsRecorded();
    },
    edits,
    turns: (id: string) => t.backend.turnChanges(id),
    files: async (id: string, seq: number) => (await t.backend.reviewList(id, turnSource(seq))).files.map((f) => `${f.status} ${f.path}`),
  };
}

describe("a turn's changes", { timeout: 60_000 }, () => {
  it.each(["claude", "codex"] as const)("are what changed while it ran, committed or not (%s)", async (provider) => {
    const t = await project(provider);
    const [{ path }] = t.backend.listProjects();
    writeFileSync(join(path, "mine.txt"), "the user's, before\n");
    const id = await t.start(() => {
      writeFileSync(join(path, "README.md"), "hi\nthere\n");
      commit(path, "committed.txt", "one\n");
      writeFileSync(join(path, "new.txt"), "new\n");
    }, "Add things\nwith detail");
    // Between turns, by the user.
    writeFileSync(join(path, "mine.txt"), "the user's, edited\n");
    await t.turn(id, () => writeFileSync(join(path, "new.txt"), "new\nmore\n"));
    await t.turn(id, () => {});

    const [last, second, first] = t.turns(id);
    expect(first).toMatchObject({ files: 3, added: 3, removed: 0, prompt: "Add things", problem: null, since: null, skipped: 0 });
    expect(await t.files(id, first.seq)).toEqual(["modified README.md", "added committed.txt", "added new.txt"]);
    expect(second).toMatchObject({ files: 1, added: 1, prompt: "next" });
    expect(await t.files(id, second.seq)).toEqual(["modified new.txt"]);
    expect(last).toMatchObject({ files: 0, since: null });
    expect(t.backend.getEvents(id).find((e) => e.seq === first.seq)?.event.kind).toBe("turn-end");

    // Read as the panel reads any source, with its own viewed state, even after the files moved on.
    rmSync(join(path, "new.txt"));
    const request = { source: turnSource(second.seq), path: "new.txt" };
    expect(await t.backend.reviewFile(id, request)).toMatchObject({ before: "new\n", after: "new\nmore\n", viewed: null });
    t.backend.setViewed(id, reviewKey(request), "new\nmore\n", "100644");
    expect(await t.backend.reviewFile(id, request)).toMatchObject({ viewed: "new\nmore\n" });
    expect(await t.backend.reviewFile(id, { source: turnSource(first.seq), path: "new.txt" })).toMatchObject({ before: "", after: "new\n", viewed: null });
    expect(await t.backend.turnDiff(id, second.seq, "new.txt")).toContain("+more");
    await expect(t.backend.reviewFile(id, { ...request, path: "mine.txt" })).rejects.toThrow("no longer in changes");
    await expect(t.backend.turnDiff(id, second.seq, "../outside")).rejects.toThrow("isn't one of");

    // One ref a turn, whose parents are the commit the checkout was on and the turn's start.
    expect(refs(path)).toEqual([first, second, last].map((x) => `refs/nimis/checkpoints/${id}/${x.seq}`).sort());
    const [head, start] = sh(path, "rev-parse", `${refs(path)[0]}^1`, `${refs(path)[0]}^2`).split("\n");
    expect(sh(path, "log", "-1", "--format=%s", head)).toBe("Change committed.txt");
    expect(sh(path, "show", `${start}:mine.txt`)).toBe("the user's, before");
    expect(sh(path, "log", "--format=%s", "HEAD")).toBe("Change committed.txt\nInitial commit");
  });

  it("are recorded for turns that were stopped, failed or cut off by a crash", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"), "please fail");
    expect(t.turns(id)).toMatchObject([{ files: 1, prompt: "please fail" }]);

    t.edits.push(() => writeFileSync(join(path, "b.txt"), "b\n"));
    t.backend.sendMessage(id, "slow");
    await waitFor(() => existsSync(join(path, "b.txt")), "the edit");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.turnsRecorded();
    expect(await t.files(id, t.turns(id)[0].seq)).toEqual(["added b.txt"]);

    await t.turn(id, () => writeFileSync(join(path, "c.txt"), "c\n"), "crash");
    const [crashed] = t.turns(id);
    expect(await t.files(id, crashed.seq)).toEqual(["added c.txt"]);
    expect(t.backend.getEvents(id).find((e) => e.seq === crashed.seq)?.event.kind).toBe("error");
  });

  it("take in what background work changed after the turn before ended, and say so", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {}, "background");
    expect(t.turns(id)).toMatchObject([{ files: 0, since: null }]);
    writeFileSync(join(path, "later.txt"), "by the background command\n");
    await waitFor(() => t.results(id).length === 2, "the turn reporting it");
    await t.backend.turnsRecorded();
    const [report] = t.turns(id);
    expect(report).toMatchObject({ files: 1, since: "last-turn", prompt: null });
    expect(refs(path)).toHaveLength(2);
  });

  it("carry on from the same start when a restart cuts the turn off", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "before.txt"), "before the restart\n"));
    t.backend.sendMessage(id, "slow");
    await waitFor(() => existsSync(join(path, "before.txt")), "the edit");
    await t.backend.shutdown();

    const again = await project("claude", t.dir);
    again.edits.push(() => writeFileSync(join(path, "after.txt"), "after it\n"));
    await again.backend.resumeInterrupted();
    await waitFor(() => again.results(id).length === 2, "the resumed turn");
    await again.backend.turnsRecorded();
    const [turn] = again.turns(id);
    expect(await again.files(id, turn.seq)).toEqual(["added after.txt", "added before.txt"]);
    expect(turn.since).toBe("last-turn");
  });

  it("outlive the worktree, and go with the thread", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    let worktree = "";
    const id = await t.start(() => {
      worktree = t.backend.getThread(t.backend.listThreads()[0].id)!.worktreePath!;
      writeFileSync(join(worktree, "a.txt"), "a\n");
    }, "first", "worktree");
    rmSync(worktree, { recursive: true });
    expect(await t.backend.getChanges(id)).toBeNull();
    const [{ seq }] = t.turns(id);
    expect(await t.files(id, seq)).toEqual(["added a.txt"]);
    expect(await t.backend.reviewFile(id, { source: turnSource(seq), path: "a.txt" })).toMatchObject({ after: "a\n" });
    // A turn with nowhere to record it isn't listed.
    expect(refs(path)).toHaveLength(1);
    await t.backend.deleteThread(id, false);
    await t.backend.turnsRecorded();
    expect(refs(path)).toEqual([]);
    expect(t.store.staleTurnSnapshots(KEEP_TURNS, 0)).toEqual([]);
  });

  it("go with the project, or at the next cleanup if the repository couldn't be written then", async () => {
    const t = await project();
    const [{ id: projectId, path }] = t.backend.listProjects();
    await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"));
    const lock = join(path, ".git", "packed-refs.lock");
    writeFileSync(lock, "");
    await t.backend.removeProject(projectId);
    await t.backend.turnsRecorded();
    expect(refs(path)).toHaveLength(1);
    rmSync(lock);
    t.backend["turns"].clean();
    await t.backend.turnsRecorded();
    expect(refs(path)).toEqual([]);
    expect(t.store.staleTurnSnapshots(KEEP_TURNS, 0)).toEqual([]);
  });

  it("are kept for a limited number of turns and time, with what was viewed in them", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"));
    const [row] = t.store.turnSnapshots(id);
    const viewed = reviewKey({ source: turnSource(row.seq), path: "a.txt" });
    t.backend.setViewed(id, viewed, "a\n");
    t.backend.setViewed(id, reviewKey({ source: "uncommitted", path: "a.txt" }), "a\n");
    for (let i = 1; i <= KEEP_TURNS; i++) t.store.saveTurnSnapshot({ ...row, seq: row.seq + i });
    t.backend["turns"].clean();
    await t.backend.turnsRecorded();
    expect(t.turns(id)).toHaveLength(KEEP_TURNS);
    expect(refs(path)).toEqual([]);
    expect(t.backend.viewedPaths(id)).toEqual([reviewKey({ source: "uncommitted", path: "a.txt" })]);
    await expect(t.backend.reviewList(id, turnSource(row.seq))).rejects.toThrow("no longer kept");

    t.store.saveTurnSnapshot({ ...row, seq: row.seq + 1, at: Date.now() - KEEP_MS - 1000 });
    t.backend["turns"].clean();
    await t.backend.turnsRecorded();
    expect(t.turns(id)).toHaveLength(KEEP_TURNS - 1);
  });

  it("leave out files too large to hold or newly ignored, naming the ones that changed", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const large = (name: string, extra = 1) => writeFileSync(join(path, name), Buffer.alloc(MAX_FILE_BYTES + extra));
    large("same.bin");
    large("grows.bin");
    writeFileSync(join(path, "build.txt"), "output\n");
    const id = await t.start(() => {
      large("grows.bin", 2);
      large("new.bin");
      writeFileSync(join(path, ".gitignore"), "build.txt\n");
    });
    const [turn] = t.turns(id);
    expect(turn).toMatchObject({ files: 1, skipped: 2 });
    const { files, warning } = await t.backend.reviewList(id, turnSource(turn.seq));
    expect(files.map((f) => f.path)).toEqual([".gitignore"]);
    expect(warning).toMatch(/grows\.bin, new\.bin|new\.bin, grows\.bin/);
    expect(warning).not.toContain("same.bin");
  });

  it("say why when a turn's start is missing, as in a turn an update interrupted", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {
      // As if Nimis hadn't been recording when it began.
      const [thread] = t.backend.listThreads();
      t.store.deleteTurnSnapshots([{ threadId: thread.id, seq: 0 }]);
      writeFileSync(join(path, "a.txt"), "a\n");
    });
    const [turn] = t.turns(id);
    expect(turn).toMatchObject({ files: 0, problem: expect.stringContaining("wasn't recording") });
    await expect(t.backend.reviewList(id, turnSource(turn.seq))).rejects.toThrow("weren't recorded");
    // The next one is fine.
    await t.turn(id, () => writeFileSync(join(path, "b.txt"), "b\n"));
    expect(await t.files(id, t.turns(id)[0].seq)).toEqual(["added b.txt"]);
  });

  it("start where the last turn ended if the agent got to work before the start was recorded", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    writeFileSync(join(path, "between.txt"), "x\n");
    t.backend["turns"].begin(id);
    t.backend["turns"].touched(id);
    await t.backend.turnsRecorded();
    t.backend["turns"].end(id, t.store.lastEventSequence(id) + 1);
    await t.backend.turnsRecorded();
    expect(t.turns(id)[0]).toMatchObject({ files: 1, since: "last-turn" });
  });

  it("start from the commit the thread was on if that happens in its first turn", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.store.deleteTurnSnapshots(t.store.turnSnapshots(id));
    writeFileSync(join(path, "a.txt"), "x\n");
    t.backend["turns"].begin(id);
    t.backend["turns"].touched(id);
    await t.backend.turnsRecorded();
    t.backend["turns"].end(id, t.store.lastEventSequence(id) + 1);
    await t.backend.turnsRecorded();
    expect(t.turns(id)[0]).toMatchObject({ files: 1, since: "commit", problem: null });
  });

  it("aren't recorded in a folder that isn't a repository, or for an assistant", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    renameSync(join(path, ".git"), join(path, "not-git"));
    const id = await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"));
    expect(t.turns(id)).toEqual([]);
    const assistant = await t.backend.createAssistant({});
    sh(t.thread(assistant.id)!.cwd, "init", "-q");
    await t.turn(assistant.id, () => {});
    expect(t.turns(assistant.id)).toEqual([]);
  });

  it("don't make commits on a detached HEAD look safe to delete", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    let worktree = "";
    await t.start(() => {
      worktree = t.thread(t.backend.listThreads()[0].id)!.worktreePath!;
      sh(worktree, "checkout", "-q", "--detach");
      commit(worktree, "a.txt", "a\n");
    }, "first", "worktree");
    expect(refs(path)).toHaveLength(1);
    expect(await workAtRisk(worktree)).toContain("detached HEAD");
  });

  it("don't touch an index another git command has locked", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const lock = join(path, ".git", "index.lock");
    writeFileSync(lock, "");
    const { mtimeMs } = statSync(join(path, ".git", "index"));
    const id = await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"));
    expect(t.turns(id)).toMatchObject([{ files: 1, problem: null }]);
    expect(statSync(join(path, ".git", "index")).mtimeMs).toBe(mtimeMs);
    expect(existsSync(lock)).toBe(true);
  });
});
