import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewKey, turnSource } from "@shared/types";
import type { BackendOptions } from "./backend";
import type { AgentRunner, RunnerHooks } from "./runner";
import { FakeRunner, type FakeRunnerOptions } from "../sandbox/fakeRunner";
import { commit, makeBackend, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { workAtRisk } from "./git";
import { KEEP_MS, KEEP_TURNS, LIMITS, MAX_FILE_BYTES, writeTree } from "./turnSnapshots";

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

describe("writeTree", { timeout: 60_000 }, () => {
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

  it("leaves out a large file with a merge conflict", async () => {
    const t = repo();
    commit(t.path, "both.txt", "base\n");
    sh(t.path, "checkout", "-qb", "other");
    commit(t.path, "both.txt", "theirs\n");
    sh(t.path, "checkout", "-q", "main");
    commit(t.path, "both.txt", "ours\n");
    expect(() => sh(t.path, "merge", "other")).toThrow();
    truncateSync(join(t.path, "both.txt"), MAX_FILE_BYTES + 1);
    expect(await t.snapshot()).toMatchObject({ files: ["README.md"], skipped: ["both.txt"] });
  });

  it("notices a file rewritten at the same length just after it was staged", async () => {
    const t = repo();
    t.write("a.txt", "one\n");
    sh(t.path, "add", "a.txt");
    // Both in the second the index was written.
    const second = Math.floor(statSync(join(t.path, "a.txt")).mtimeMs / 1000);
    utimesSync(join(t.path, "a.txt"), second, second);
    sh(t.path, "add", "a.txt");
    writeFileSync(join(t.path, "a.txt"), "two\n");
    utimesSync(join(t.path, "a.txt"), second, second);
    utimesSync(join(t.path, ".git", "index"), second, second);
    // Git also compares when a file's details last changed, unless told not to.
    sh(t.path, "config", "core.trustctime", "false");
    expect((await t.snapshot()).read("a.txt")).toBe("two");
  });

  it("isn't put off by the user's line ending and index settings", async () => {
    const t = repo();
    sh(t.path, "config", "core.autocrlf", "true");
    sh(t.path, "config", "core.safecrlf", "true");
    sh(t.path, "config", "core.splitIndex", "true");
    t.write("mixed.txt", "one\r\ntwo\n");
    expect((await t.snapshot()).files).toContain("mixed.txt");
    expect(readdirSync(join(t.path, ".git")).filter((f) => f.startsWith("sharedindex"))).toEqual([]);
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
async function project({ provider = "claude", dir, fake: options, backend: backendOptions }: { provider?: "claude" | "codex"; dir?: string; fake?: FakeRunnerOptions; backend?: BackendOptions } = {}) {
  const edits: (() => void | Promise<void>)[] = [];
  let backend: Awaited<ReturnType<typeof makeBackend>>["backend"];
  const runner = (thread: ConstructorParameters<typeof FakeRunner>[0], hooks: RunnerHooks): AgentRunner => {
    const fake = new FakeRunner(thread, hooks, { timeScale: 0.02, ...options });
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
  const t = dir ? { ...(await makeBackend(dir, { runner, backend: backendOptions })), dir } : await makeProject({ runner, backend: backendOptions });
  backend = t.backend;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const ended = (id: string) => t.backend.getEvents(id).filter((e) => e.event.kind === "turn-end" || e.event.kind === "error").length;
  return {
    ...t,
    /** Starts a thread whose first turn makes `edit`. */
    async start(edit: () => void, prompt = "first", workspace: "local" | "worktree" = "local") {
      edits.push(edit);
      const [project] = t.backend.listProjects();
      const { id } = await t.backend.createThread({ projectId: project.id, prompt, workspace, provider, permissionMode: "bypassPermissions" });
      await waitFor(() => ended(id) >= 1, "the first turn");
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
  const limits = { ...LIMITS };
  afterEach(() => void Object.assign(LIMITS, limits));

  it.each(["claude", "codex"] as const)("are what changed while it ran, committed or not (%s)", async (provider) => {
    const t = await project({ provider });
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
    const [head, start] = sh(path, "rev-parse", ...["^1", "^2"].map((parent) => `refs/nimis/checkpoints/${id}/${first.seq}${parent}`)).split("\n");
    expect(sh(path, "log", "-1", "--format=%s", head)).toBe("Change committed.txt");
    expect(sh(path, "show", `${start}:mine.txt`)).toBe("the user's, before");
    expect(sh(path, "log", "--format=%s", "HEAD")).toBe("Change committed.txt\nInitial commit");
    expect(t.events.filter((e) => e.type === "turn-changes-updated" && e.threadId === id)).toHaveLength(3);
  });

  it("previews both saved images even after the working copy disappears", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const file = join(path, "example.gif");
    const before = Buffer.from("GIF89a\0before");
    const after = Buffer.from("GIF89a\0after");
    writeFileSync(file, before);
    const id = await t.start(() => writeFileSync(file, after));
    rmSync(file);
    expect(await t.backend.reviewFile(id, { source: turnSource(t.turns(id)[0].seq), path: "example.gif" })).toMatchObject({
      binary: true, before: "data:image/gif;base64," + before.toString("base64"), after: "data:image/gif;base64," + after.toString("base64"),
    });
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
    expect(t.eventKinds(id)).toContain("interrupted");

    await t.turn(id, () => writeFileSync(join(path, "c.txt"), "c\n"), "crash");
    const [crashed] = t.turns(id);
    expect(await t.files(id, crashed.seq)).toEqual(["added c.txt"]);
    expect(t.backend.getEvents(id).find((e) => e.seq === crashed.seq)?.event.kind).toBe("error");
    expect(crashed.prompt).toBe("crash");
    await t.turn(id, () => {}, "after it");
    expect(t.turns(id)[0].prompt).toBe("after it");
  });

  it("are each turn's own when queued messages follow one another", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "one.txt"), "1\n"), () => writeFileSync(join(path, "two.txt"), "2\n"));
    t.backend.sendMessage(id, "one");
    t.backend.sendMessage(id, "two");
    await waitFor(() => t.results(id).length === 3, "both turns");
    await t.backend.turnsRecorded();
    const [two, one] = t.turns(id);
    expect([one, two]).toMatchObject([{ prompt: "one", since: null }, { prompt: "two", since: null }]);
    expect(await t.files(id, one.seq)).toEqual(["added one.txt"]);
    expect(await t.files(id, two.seq)).toEqual(["added two.txt"]);
  });

  it("are recorded for a steered message that gets a turn of its own", async () => {
    const t = await project({ fake: { timeScale: 0.25 } });
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "one.txt"), "1\n"));
    t.backend.sendMessage(id, "slow apierror");
    await waitFor(() => existsSync(join(path, "one.txt")), "the edit");
    await t.steer(id, "slow steered");
    // Its turn goes on until it's stopped below.
    t.runners[0]["timeScale"] = 10;
    await waitFor(() => t.results(id).length === 2, "the failed turn");
    await t.backend.turnsRecorded();
    writeFileSync(join(path, "two.txt"), "2\n");
    await t.backend.interruptThread(id);
    await waitFor(() => t.results(id).length === 3, "the steered message's turn");
    await t.backend.turnsRecorded();
    const [steered, failed] = t.turns(id);
    expect(await t.files(id, failed.seq)).toEqual(["added one.txt"]);
    expect(steered).toMatchObject({ prompt: "slow steered", since: null, problem: null });
    expect(await t.files(id, steered.seq)).toEqual(["added two.txt"]);
  });

  it("aren't guessed at when the next turn gets to work before the end was recorded", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    const turns = t.backend["turns"];
    turns.begin(id);
    await t.backend.turnsRecorded();
    writeFileSync(join(path, "a.txt"), "a\n");
    const seq = t.store.lastEventSequence(id);
    turns.end(id, seq + 1);
    turns.begin(id);
    turns.touched(id);
    await t.backend.turnsRecorded();
    expect(t.turns(id)[0]).toMatchObject({ files: 0, problem: expect.stringContaining("next turn was already") });
    turns.end(id, seq + 2);
    await t.backend.turnsRecorded();
    expect(t.turns(id)[0]).toMatchObject({ files: 1, since: "last-turn", problem: null });
  });

  it("hear about tools that can change files, and only those", async () => {
    const t = await project();
    const id = await t.start(() => {});
    const touched = vi.spyOn(t.backend["turns"], "touched");
    const reply = (name: string) => t.runners[0]["hooks"].onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "tool", id: name, name, input: {} }] } });
    reply("Read");
    expect(touched).not.toHaveBeenCalled();
    reply("Bash");
    expect(touched).toHaveBeenCalledWith(id);
  });

  it("say why a turn is too much to record, and count it with the next", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    LIMITS.files = 2;
    const id = await t.start(() => ["a", "b", "c"].forEach((f) => writeFileSync(join(path, f), "x\n")));
    expect(t.turns(id)).toMatchObject([{ files: 0, problem: expect.stringMatching(/^3 files are new or changed/) }]);
    expect(refs(path)).toEqual([`refs/nimis/checkpoints/${id}/start`]);
    LIMITS.files = limits.files;
    await t.turn(id, () => {});
    expect(t.turns(id)[0]).toMatchObject({ files: 3, since: "last-turn", problem: null });

    LIMITS.totalBytes = 1024 * 1024;
    await t.turn(id, () => writeFileSync(join(path, "d"), Buffer.alloc(3 * 1024 * 1024)));
    expect(t.turns(id)[0].problem).toMatch(/^3 MB of files/);
  });

  it("leave a folder alone for a while once git was too slow in it", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => writeFileSync(join(path, ".gitattributes"), "*.slow filter=slow\n"));
    sh(path, "config", "filter.slow.clean", "sleep 20; cat");
    LIMITS.gitMs = 2000;
    await t.turn(id, () => writeFileSync(join(path, "a.slow"), "a\n"));
    expect(t.turns(id)[0].problem).toContain("took too long");
    sh(path, "config", "filter.slow.clean", "cat");
    LIMITS.gitMs = limits.gitMs;
    await t.turn(id, () => {});
    expect(t.turns(id)[0].problem).toContain("took too long");
    t.backend["turns"]["slow"].clear();
    await t.turn(id, () => {});
    expect(t.turns(id)[0].problem).toBeNull();
  });

  it("take in what background work changed after the turn before ended, and say so", async () => {
    let finish = () => {};
    const t = await project({ fake: { backgroundRuns: () => new Promise((resolve) => (finish = resolve)) } });
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {}, "background");
    expect(t.turns(id)).toMatchObject([{ files: 0, since: null }]);
    writeFileSync(join(path, "later.txt"), "by the background command\n");
    finish();
    await waitFor(() => t.results(id).length === 2, "the turn reporting it");
    await t.backend.turnsRecorded();
    const [report] = t.turns(id);
    expect(report).toMatchObject({ files: 1, since: "last-turn", prompt: null });
    expect(refs(path)).toHaveLength(2);
  });

  it("don't take an error between turns for a turn, whatever background work was left running", async () => {
    const t = await project({ fake: { backgroundRuns: () => new Promise(() => {}) } });
    const [{ path }] = t.backend.listProjects();
    await t.backend.updateSettings({ resumeOnLaunch: false });
    const id = await t.start(() => {}, "background");
    t.runners[0]["hooks"].onExit(new Error("The session died."));
    await t.backend.turnsRecorded();
    expect(t.eventKinds(id).at(-1)).toBe("error");
    expect(t.turns(id)).toHaveLength(1);

    const second = await t.start(() => {}, "background");
    await t.backend.shutdown();
    writeFileSync(join(path, "while-closed.txt"), "the user's\n");
    const again = await project({ dir: t.dir });
    await again.backend.turnsRecorded();
    expect(again.eventKinds(second).at(-1)).toBe("error");
    expect(again.turns(second)).toHaveLength(1);
    // The next one takes in what changed meanwhile.
    await again.turn(second, () => {});
    expect(again.turns(second)[0]).toMatchObject({ files: 1, since: "last-turn", reopened: false });
  });

  it("are recorded at the next launch before a thread is resumed for background work it lost", async () => {
    const fake = { backgroundRuns: () => new Promise<void>(() => {}) };
    for (const resumeOnLaunch of [true, false]) {
      const t = await project({ fake });
      const [{ path }] = t.backend.listProjects();
      await t.backend.updateSettings({ resumeOnLaunch });
      const end = vi.spyOn(t.backend["turns"], "end").mockImplementation(() => {});
      const id = await t.start(() => writeFileSync(join(path, "a.txt"), "a\n"), "background");
      await t.backend.shutdown();
      const again = await project({ dir: t.dir, fake });
      await again.backend.turnsRecorded();
      expect(again.turns(id).at(-1)).toMatchObject({ seq: end.mock.calls[0][1], files: 1, prompt: "background", since: null, reopened: true });
      if (!resumeOnLaunch) expect(again.turns(id)).toHaveLength(1);
      await again.backend.shutdown();
    }
  });

  it("go on being recorded after the repository was made anew during one", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {
      rmSync(join(path, ".git"), { recursive: true });
      sh(path, "init", "-q");
    });
    expect(t.turns(id)).toMatchObject([{ problem: "The folder was in another repository when this turn started." }]);
    await t.turn(id, () => writeFileSync(join(path, "a.txt"), "a\n"));
    expect(await t.files(id, t.turns(id)[0].seq)).toEqual(["added a.txt"]);
    expect(t.turns(id)[0]).toMatchObject({ problem: null, since: null });
  });

  it("don't take an error for a turn once the wait for a report was given up", async () => {
    let finish = () => {};
    const t = await project({ fake: { backgroundRuns: () => new Promise((resolve) => (finish = resolve)), reportsBackground: () => false }, backend: { ownTurnWaitMs: 50 } });
    const id = await t.start(() => {}, "background");
    const cancel = vi.spyOn(t.backend["turns"], "cancel");
    finish();
    await waitFor(() => cancel.mock.calls.length > 0, "giving up");
    t.runners[0]["hooks"].onExit(new Error("The session died."));
    await t.backend.turnsRecorded();
    expect(t.eventKinds(id).at(-1)).toBe("error");
    expect(t.turns(id)).toHaveLength(1);
  });

  it("say so when git fails, and count the turn with the next", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const index = join(path, ".git", "index");
    const good = readFileSync(index);
    const id = await t.start(() => {
      writeFileSync(join(path, "a.txt"), "a\n");
      writeFileSync(index, "not an index");
    });
    expect(t.turns(id)).toMatchObject([{ files: 0, problem: "Git couldn't record the folder." }]);
    writeFileSync(index, good);
    // Wherever that turn was counted from, the next is counted from an earlier one.
    t.store.saveTurnSnapshot({ ...t.store.turnSnapshot(id, 0)!, since: "resumed" });
    await t.turn(id, () => writeFileSync(join(path, "b.txt"), "b\n"));
    expect(await t.files(id, t.turns(id)[0].seq)).toEqual(["added a.txt", "added b.txt"]);
    expect(t.turns(id)[0].since).toBe("last-turn");
    // The same at a turn's start.
    writeFileSync(index, "not an index");
    await t.turn(id, () => writeFileSync(index, good));
    expect(t.turns(id)[0].problem).toBe("Git couldn't record the folder.");
  });

  it("leave nothing behind when the thread is deleted during one", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "a.txt"), "a\n"));
    t.backend.sendMessage(id, "slow");
    await waitFor(() => existsSync(join(path, "a.txt")), "the edit");
    await t.backend.deleteThread(id, false);
    await t.backend.turnsRecorded();
    expect(refs(path)).toEqual([]);
    expect(t.store.runningTurns()).toEqual([]);
  });

  it("say so when the folder went away during the turn", async () => {
    const t = await project();
    const id = await t.start(() => rmSync(t.thread(t.backend.listThreads()[0].id)!.worktreePath!, { recursive: true }), "first", "worktree");
    expect(t.turns(id)).toMatchObject([{ files: 0, problem: expect.stringContaining("The folder was gone") }]);
    expect(refs(t.backend.listProjects()[0].path)).toEqual([]);
  });

  it("are named after an attachment sent without words", async () => {
    const t = await project();
    const id = await t.start(() => {});
    const { seq } = t.store.appendEvent(id, { kind: "user", text: "", uuid: "u" });
    expect(t.store.turnPrompt(id, seq + 1)).toBe("Attachment");
  });

  it("don't name a turn the session began by itself after a message it left for the next", async () => {
    const t = await project();
    const id = await t.start(() => {});
    const end = { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null } as const;
    t.store.appendEvent(id, { kind: "user", text: "steered", uuid: "u" });
    const own = t.store.appendEvent(id, end);
    const next = t.store.appendEvent(id, { ...end, answers: ["u"] });
    expect([own, next].map((e) => t.store.turnPrompt(id, e.seq))).toEqual([null, "steered"]);
    // An event nested too deeply for SQLite's JSON functions is passed over.
    let deep: unknown = "z";
    for (let i = 0; i < 1100; i++) deep = [deep];
    t.store.appendEvent(id, { kind: "user", text: "deep", deep } as never);
    expect(t.store.turnPrompt(id, next.seq + 2)).toBeNull();
    expect(t.store.lastTurnEnd(id)).toBe(next.seq);
  });

  it("carry on from the same start when a restart cuts the turn off", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "before.txt"), "before the restart\n"));
    t.backend.sendMessage(id, "slow");
    await waitFor(() => existsSync(join(path, "before.txt")), "the edit");
    await t.backend.shutdown();

    const again = await project({ dir: t.dir });
    again.edits.push(() => writeFileSync(join(path, "after.txt"), "after it\n"));
    await again.backend.resumeInterrupted();
    await waitFor(() => again.results(id).length === 2, "the resumed turn");
    await again.backend.turnsRecorded();
    const [turn] = again.turns(id);
    expect(await again.files(id, turn.seq)).toEqual(["added after.txt", "added before.txt"]);
    expect(turn).toMatchObject({ since: "resumed", reopened: false, prompt: "slow" });
  });

  it("are recorded at the next launch if Nimis quit before it could", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {});
    const turns = t.backend["turns"];
    // Stopped as shutdown does, just as the turn's result comes in.
    const end = vi.spyOn(turns, "end").mockImplementation(() => {});
    await t.turn(id, () => writeFileSync(join(path, "a.txt"), "a\n"));
    expect(end).toHaveBeenCalledOnce();
    expect(t.turns(id)).toHaveLength(1);
    await t.backend.shutdown();
    const again = await project({ dir: t.dir });
    await again.backend.turnsRecorded();
    expect(again.turns(id)).toHaveLength(2);
    expect(again.turns(id)[0]).toMatchObject({ seq: end.mock.calls[0][1], files: 1, prompt: "next", since: null, reopened: true });
  });

  it("run up to when Nimis opened again if a turn it cut off isn't resumed", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    await t.backend.updateSettings({ resumeOnLaunch: false });
    const id = await t.start(() => {});
    t.edits.push(() => writeFileSync(join(path, "a.txt"), "a\n"));
    t.backend.sendMessage(id, "slow");
    await waitFor(() => existsSync(join(path, "a.txt")), "the edit");
    await t.backend.shutdown();
    writeFileSync(join(path, "while-closed.txt"), "the user's\n");
    const again = await project({ dir: t.dir });
    await again.backend.turnsRecorded();
    expect(again.turns(id)[0]).toMatchObject({ files: 2, prompt: "slow", since: null, reopened: true });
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
    expect(refs(path)).toHaveLength(1);
    await t.backend.deleteThread(id, false);
    await t.backend.turnsRecorded();
    expect(refs(path)).toEqual([]);
    expect(t.store.staleTurnSnapshots(KEEP_TURNS, 0)).toEqual([]);
  });

  it("go with the project, or at the next cleanup if the repository couldn't be written then", async () => {
    const other = await project();
    const [{ path: otherPath }] = other.backend.listProjects();
    await other.start(() => {});
    await other.backend.removeProject(other.backend.listProjects()[0].id);
    await other.backend.turnsRecorded();
    expect(refs(otherPath)).toEqual([]);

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

  it("are cleaned up as turns end, and on a timer", async () => {
    const t = await project();
    const id = await t.start(() => {});
    const [row] = t.store.turnSnapshots(id);
    for (let i = 1; i <= KEEP_TURNS; i++) t.store.saveTurnSnapshot({ ...row, seq: row.seq - i / 100 });
    await t.turn(id, () => {});
    expect(t.turns(id)).toHaveLength(KEEP_TURNS);

    const old = Date.now() - KEEP_MS - 1000;
    t.store.saveTurnSnapshot({ ...row, at: old });
    t.store.saveTurnSnapshot({ ...row, seq: 0, at: old });
    await t.backend.shutdown();
    const again = await project({ dir: t.dir, backend: { sweepIntervalMs: 20 } });
    await waitFor(() => again.turns(id).length === KEEP_TURNS - 1, "the cleanup");
    expect(again.store.turnSnapshot(id, 0)).toBeUndefined();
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
    // Committing one, or ignoring it, doesn't change it.
    await t.turn(id, () => {
      sh(path, "add", "same.bin");
      sh(path, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "Large");
      writeFileSync(join(path, ".gitignore"), "build.txt\ngrows.bin\n");
    });
    expect(t.turns(id)[0]).toMatchObject({ files: 1, skipped: 0 });
    // A late start takes up from there, without naming again what was already gone.
    rmSync(join(path, "new.bin"));
    await t.turn(id, () => {});
    t.backend["turns"].begin(id);
    t.backend["turns"].touched(id);
    await t.backend.turnsRecorded();
    t.backend["turns"].end(id, t.store.lastEventSequence(id) + 1);
    await t.backend.turnsRecorded();
    expect(t.turns(id)[0]).toMatchObject({ files: 0, skipped: 0, since: "last-turn" });
  });

  it("aren't listed for a turn that was running before Nimis recorded them, or a session failing while idle", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    const id = await t.start(() => {
      const [thread] = t.backend.listThreads();
      t.store.deleteTurnSnapshots([{ threadId: thread.id, seq: 0 }]);
      writeFileSync(join(path, "a.txt"), "a\n");
    });
    expect(t.turns(id)).toEqual([]);
    await t.turn(id, () => writeFileSync(join(path, "b.txt"), "b\n"));
    t.runners[0]["hooks"].onExit(new Error("The session died."));
    await t.backend.turnsRecorded();
    expect(t.eventKinds(id).at(-1)).toBe("error");
    expect(t.turns(id)).toHaveLength(1);
    expect(await t.files(id, t.turns(id)[0].seq)).toEqual(["added b.txt"]);
  });

  it("say so when the folder only became a repository during the turn", async () => {
    const t = await project();
    const [{ path }] = t.backend.listProjects();
    renameSync(join(path, ".git"), join(path, "not-git"));
    const id = await t.start(() => renameSync(join(path, "not-git"), join(path, ".git")));
    expect(t.turns(id)).toMatchObject([{ files: 0, problem: expect.stringContaining("wasn’t a Git repository") }]);
    await expect(t.backend.reviewList(id, turnSource(t.turns(id)[0].seq))).rejects.toThrow("weren't recorded");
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

  it("aren't recorded in a folder that isn't a repository or for an assistant", async () => {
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
