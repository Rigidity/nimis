import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { commit, makeRepo, sh, tempDir } from "../test/helpers";
import { privateIndex } from "./git";
import { apply, checkRecordable, checkSettled, commitsSince, planRestore, putBack, Refused, type RestorePlan, setStaged, type Snapshot } from "./restore";
import { commitTree, LIMITS, MAX_FILE_BYTES, writeTree } from "./turnSnapshots";

/** A checkout, with what a rollback does to it. */
function checkout(path = makeRepo(join(tempDir(), "repo"))) {
  const at = (file: string) => join(path, file);
  const write = (file: string, text: string | Buffer) => {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(at(file), text);
  };
  const head = () => {
    try {
      return sh(path, "rev-parse", "--verify", "-q", "HEAD");
    } catch {
      return null;
    }
  };
  const snapshot = async (): Promise<Snapshot> => {
    const { tree, skipped } = await writeTree(path);
    const repo = sh(path, "rev-parse", "--path-format=absolute", "--git-common-dir");
    return { repo, commit: await commitTree(repo, tree, [head()], "snapshot"), head: head(), skipped };
  };
  const plan = <T,>(to: Snapshot, use: (plan: RestorePlan, env: Record<string, string>) => Promise<T>) =>
    privateIndex(path, async (env) => use(await planRestore(path, env, to, head()), env));
  const restore = (to: Snapshot) => plan(to, async (p, env) => {
    await apply(path, env, p);
    await setStaged(path, null);
    return p;
  });
  const read = (file: string) => readFileSync(at(file), "utf8");
  return { path, at, write, head, snapshot, plan, restore, read, status: () => sh(path, "status", "--porcelain", "--untracked-files=all") };
}

const names = (plan: RestorePlan) => plan.files.map((f) => `${f.status} ${f.path}`).sort();

describe("putting a checkout back", { timeout: 60_000 }, () => {
  it("restores edited, deleted, new and untracked files, links and modes, and nothing else", async () => {
    const t = checkout();
    commit(t.path, "kept.txt", "kept\n");
    commit(t.path, "removed.txt", "there\n");
    t.write("README.md", "uncommitted edit\n");
    t.write("untracked/é file.txt", "never added\n");
    t.write("run.sh", "#!/bin/sh\n");
    chmodSync(t.at("run.sh"), 0o755);
    symlinkSync("README.md", t.at("link"));
    const then = await t.snapshot();
    const untouched = statSync(t.at("kept.txt")).mtimeMs;

    t.write("README.md", "later\n");
    rmSync(t.at("removed.txt"));
    rmSync(t.at("untracked"), { recursive: true });
    chmodSync(t.at("run.sh"), 0o644);
    rmSync(t.at("link"));
    t.write("link", "a file now\n");
    t.write("new/deep.txt", "new\n");

    const plan = await t.restore(then);
    expect(names(plan)).toEqual(["added removed.txt", "added untracked/é file.txt", "deleted new/deep.txt", "modified README.md", "modified link", "modified run.sh"]);
    expect(plan).toMatchObject({ left: [], staged: null });
    expect(t.read("README.md")).toBe("uncommitted edit\n");
    expect(t.read("removed.txt")).toBe("there\n");
    expect(t.read("untracked/é file.txt")).toBe("never added\n");
    expect(statSync(t.at("run.sh")).mode & 0o111).not.toBe(0);
    expect(lstatSync(t.at("link")).isSymbolicLink()).toBe(true);
    expect(existsSync(t.at("new"))).toBe(false);
    expect(statSync(t.at("kept.txt")).mtimeMs).toBe(untouched);
    expect((await writeTree(t.path)).tree).toBe(sh(t.path, "rev-parse", `${then.commit}^{tree}`));
  });

  it("leaves committed files alone that are too large to snapshot once they're uncommitted", async () => {
    const t = checkout();
    const large = (letter: string) => letter.repeat(MAX_FILE_BYTES + 1);
    commit(t.path, "changed.bin", large("a"));
    commit(t.path, "gone.bin", large("b"));
    commit(t.path, "small.txt", "then\n");
    const then = await t.snapshot();
    commit(t.path, "changed.bin", large("c"));
    sh(t.path, "rm", "-q", "gone.bin");
    commit(t.path, "new.bin", large("d"));
    commit(t.path, "small.txt", "later\n");
    const now = await t.snapshot();
    const plan = await t.restore(then);
    expect([names(plan), plan.left]).toEqual([["modified small.txt"], ["changed.bin", "gone.bin", "new.bin"]]);
    expect([t.read("changed.bin")[0], existsSync(t.at("gone.bin")), t.read("small.txt")]).toEqual(["c", false, "then\n"]);
    // So going forward again brings everything back.
    expect(await t.restore(now)).toMatchObject({ left: [] });
    expect(t.status()).toBe("");
  });

  it("won't leave more uncommitted changes than can be snapshot", async () => {
    const t = checkout();
    for (const name of ["a", "b", "c"]) commit(t.path, `${name}.txt`, "then\n");
    const then = await t.snapshot();
    const tree = `${then.commit}^{tree}`;
    sh(t.path, "rm", "-q", "a.txt", "b.txt", "c.txt");
    sh(t.path, "commit", "-qm", "Remove them");
    const { files, totalBytes } = LIMITS;
    onTestFinished(() => void Object.assign(LIMITS, { files, totalBytes }));
    await checkRecordable(t.path, t.head(), tree);
    // Without a commit, everything is a change.
    await checkRecordable(t.path, null, tree);
    LIMITS.files = 2;
    await expect(checkRecordable(t.path, t.head(), tree)).rejects.toThrow(/so it couldn't be undone/);
    await checkRecordable(t.path, then.head, tree);
    Object.assign(LIMITS, { files, totalBytes: 14 });
    await expect(checkRecordable(t.path, t.head(), tree)).rejects.toThrow(Refused);
    LIMITS.totalBytes = 15;
    await checkRecordable(t.path, t.head(), tree);
  });

  it("writes nothing into a folder that became a repository of its own", async () => {
    const t = checkout();
    t.write("lib/old.txt", "old\n");
    t.write("lib/kept.txt", "kept\n");
    const then = await t.snapshot();
    sh(t.path, "init", "-q", "lib");
    rmSync(t.at("lib/old.txt"));
    const plan = await t.restore(then);
    expect([names(plan), plan.left]).toEqual([[], ["lib/kept.txt", "lib/old.txt"]]);
    expect(existsSync(t.at("lib/old.txt"))).toBe(false);
  });

  it("copes with names that end in a carriage return, as a folder's icon has on macOS", async () => {
    const t = checkout();
    t.write("Icon\r", "then");
    const then = await t.snapshot();
    t.write("Icon\r", "later");
    expect(await t.restore(then)).toMatchObject({ left: [] });
    expect(t.read("Icon\r")).toBe("then");
  });

  it("only looks, for a plan", async () => {
    const t = checkout();
    const then = await t.snapshot();
    t.write("README.md", "later\n");
    t.write("staged.txt", "x\n");
    sh(t.path, "add", "staged.txt");
    const state = () => [t.status(), sh(t.path, "ls-files", "--stage"), sh(t.path, "for-each-ref"), t.read("README.md")];
    const before = state();
    const plan = await t.plan(then, async (p) => p);
    expect(names(plan)).toEqual(["deleted staged.txt", "modified README.md"]);
    expect(state()).toEqual(before);
  });

  it("leaves commits on the branch and undoes them as uncommitted changes", async () => {
    const t = checkout();
    const then = await t.snapshot();
    commit(t.path, "one.txt", "1\n", "Add one");
    commit(t.path, "README.md", "changed\n", "Change the readme");
    const head = t.head();
    expect(await commitsSince(t.path, head, then)).toEqual(["Change the readme", "Add one"]);
    await t.restore(then);
    expect(t.head()).toBe(head);
    expect(t.status().split("\n").map((l) => l.trim())).toEqual(["M README.md", "D one.txt"]);
  });

  it("unstages what's staged, and can stage it again", async () => {
    const t = checkout();
    const then = await t.snapshot();
    t.write("a.txt", "staged\n");
    sh(t.path, "add", "a.txt");
    t.write("a.txt", "edited since\n");
    const { staged, before } = await t.restore(then);
    expect(staged).not.toBeNull();
    expect(t.status()).toBe("");
    // As Undo does.
    await t.restore({ ...then, commit: await commitTree(then.repo, before, [], "before") });
    await setStaged(t.path, staged);
    expect(t.read("a.txt")).toBe("edited since\n");
    expect(sh(t.path, "show", ":a.txt")).toBe("staged");
  });

  it("works in a worktree, and before the first commit", async () => {
    const main = checkout();
    const path = join(tempDir(), "worktree");
    sh(main.path, "worktree", "add", "-q", "-b", "side", path);
    const t = checkout(path);
    const then = await t.snapshot();
    t.write("README.md", "later\n");
    t.write("new.txt", "x\n");
    await checkSettled(t.path);
    await t.restore(then);
    expect(t.status()).toBe("");
    expect(main.status()).toBe("");

    const empty = join(tempDir(), "empty");
    mkdirSync(empty);
    sh(empty, "init", "-q");
    const e = checkout(empty);
    e.write("a.txt", "a\n");
    const first = await e.snapshot();
    e.write("a.txt", "b\n");
    e.write("b.txt", "b\n");
    sh(empty, "add", ".");
    expect((await e.restore(first)).staged).not.toBeNull();
    expect(e.read("a.txt")).toBe("a\n");
    expect(e.status()).toBe("?? a.txt");
  });
});

describe("files a snapshot doesn't hold", { timeout: 60_000 }, () => {
  it("never touches an ignored file, or one that was ignored then", async () => {
    const t = checkout();
    commit(t.path, ".gitignore", "*.env\n");
    t.write("secret.env", "then\n");
    const then = await t.snapshot();
    t.write("secret.env", "now\n");
    t.write(".gitignore", "other\n");
    t.write("new.env", "made since, though ignored then\n");
    const plan = await t.restore(then);
    expect(names(plan)).toEqual(["modified .gitignore"]);
    // Which it was isn't known, so it's told of.
    expect(plan.left).toEqual(["new.env", "secret.env"]);
    expect(t.read("secret.env")).toBe("now\n");
    expect(t.read("new.env")).toBe("made since, though ignored then\n");
  });

  it("doesn't overwrite an ignored file or folder that's where a file was", async () => {
    const t = checkout();
    commit(t.path, "config", "tracked\n");
    commit(t.path, "out", "tracked\n");
    t.write("dir/inner.txt", "tracked\n");
    sh(t.path, "add", "dir");
    commit(t.path, "same", "tracked\n");
    const then = await t.snapshot();
    sh(t.path, "rm", "-rq", "config", "out", "dir", "same");
    t.write(".gitignore", "config\nout\ndir\nsame\n");
    t.write("config", "the user's keys\n");
    t.write("out/build.bin", "built\n");
    t.write("dir", "a file\n");
    t.write("same", "tracked\n");
    const plan = await t.restore(then);
    // Without its .gitignore, the user's keys could be committed.
    expect(plan.left).toEqual([".gitignore", "config", "dir/inner.txt", "out"]);
    expect(names(plan)).toEqual([]);
    expect([t.read("config"), t.read("out/build.bin"), t.read("dir"), t.read("same")]).toEqual(["the user's keys\n", "built\n", "a file\n", "tracked\n"]);
  });

  it("leaves large files alone, telling of those that changed", async () => {
    const t = checkout();
    const large = Buffer.alloc(MAX_FILE_BYTES + 1);
    for (const name of ["same.bin", "changed.bin", "gone.bin"]) t.write(name, large);
    commit(t.path, "grew.txt", "small\n");
    const then = await t.snapshot();
    truncateSync(t.at("changed.bin"), MAX_FILE_BYTES + 2);
    rmSync(t.at("gone.bin"));
    t.write("new.bin", large);
    truncateSync(t.at("grew.txt"), MAX_FILE_BYTES + 1);
    t.write("README.md", "later\n");
    const plan = await t.restore(then);
    expect(plan.left).toEqual(["changed.bin", "gone.bin", "grew.txt", "new.bin"]);
    expect(names(plan)).toEqual(["modified README.md"]);
    expect(statSync(t.at("changed.bin")).size).toBe(MAX_FILE_BYTES + 2);
    expect(statSync(t.at("grew.txt")).size).toBe(MAX_FILE_BYTES + 1);
    expect(existsSync(t.at("new.bin"))).toBe(true);
  });

  it("leaves unreadable files, and those Git was told not to look at", async () => {
    const t = checkout();
    for (const name of ["assumed.txt", "skipped.txt", "locked.txt"]) commit(t.path, name, "then\n");
    const then = await t.snapshot();
    for (const name of ["assumed.txt", "skipped.txt"]) commit(t.path, name, "later\n");
    sh(t.path, "update-index", "--assume-unchanged", "assumed.txt");
    sh(t.path, "update-index", "--skip-worktree", "skipped.txt");
    for (const name of ["assumed.txt", "skipped.txt", "locked.txt"]) t.write(name, "the user's own\n");
    chmodSync(t.at("locked.txt"), 0);
    t.write("README.md", "later\n");
    const plan = await t.restore(then);
    expect(plan.left).toEqual(["assumed.txt", "locked.txt", "skipped.txt"]);
    expect(names(plan)).toEqual(["modified README.md"]);
    chmodSync(t.at("locked.txt"), 0o644);
    for (const name of ["assumed.txt", "skipped.txt", "locked.txt"]) expect(t.read(name)).toBe("the user's own\n");
  });

  it("keeps a .gitignore that still hides files, so that undoing works and secrets stay hidden", async () => {
    const t = checkout();
    const then = await t.snapshot();
    t.write(".gitignore", "node_modules/\n*.env\n");
    t.write("node_modules/a/index.js", "x\n");
    t.write("key.env", "secret\n");
    t.write("new.txt", "x\n");
    const plan = await t.restore(then);
    expect(plan.left).toEqual([".gitignore"]);
    expect(names(plan)).toEqual(["deleted new.txt"]);
    expect(t.status()).toBe("?? .gitignore");
    // One that hides nothing goes.
    rmSync(t.at("node_modules"), { recursive: true });
    rmSync(t.at("key.env"));
    expect(names(await t.restore(then))).toEqual(["deleted .gitignore"]);
  });

  it("leaves a file whose content a filter drops, and restores one that a filter gives back", async () => {
    const t = checkout();
    sh(t.path, "config", "filter.strip.clean", "grep -v OUTPUT || true");
    sh(t.path, "config", "filter.rot.clean", "tr a-z b-za");
    sh(t.path, "config", "filter.rot.smudge", "tr b-za a-z");
    commit(t.path, ".gitattributes", "*.nb filter=strip\n*.rot filter=rot\n*.crlf text eol=crlf\n*.auto text=auto\n");
    t.write("a.nb", "code1\n");
    t.write("a.rot", "one\n");
    t.write("a.crlf", "one\r\n");
    t.write("a.auto", "one\n");
    const then = await t.snapshot();
    t.write("a.nb", "code2\nOUTPUT expensive\n");
    t.write('new "quoted".nb', "OUTPUT too\n");
    t.write("a.rot", "two\n");
    t.write("a.crlf", "two\r\n");
    t.write("a.auto", "two\r\n");
    const plan = await t.restore(then);
    expect(plan.left).toEqual(["a.auto", "a.nb", 'new "quoted".nb']);
    expect(names(plan)).toEqual(["modified a.crlf", "modified a.rot"]);
    expect(t.read("a.nb")).toBe("code2\nOUTPUT expensive\n");
    expect([t.read("a.rot"), t.read("a.crlf"), t.read("a.auto")]).toEqual(["one\n", "one\r\n", "two\r\n"]);
    // As Undo does.
    await t.restore({ ...then, commit: await commitTree(then.repo, plan.before, [], "before") });
    expect([t.read("a.rot"), t.read("a.crlf"), t.read("a.nb")]).toEqual(["two\n", "two\r\n", "code2\nOUTPUT expensive\n"]);
  });

  it("leaves files outside a sparse checkout alone", async () => {
    const t = checkout();
    t.write("in/a", "then\n");
    t.write("out/tracked", "t\n");
    sh(t.path, "add", ".");
    sh(t.path, "commit", "-qm", "More");
    sh(t.path, "sparse-checkout", "set", "in");
    t.write("out/mine.txt", "mine\n");
    const then = await t.snapshot();
    t.write("in/a", "later\n");
    const plan = await t.restore(then);
    expect(names(plan)).toEqual(["modified in/a"]);
    expect(t.read("out/mine.txt")).toBe("mine\n");
    expect(existsSync(t.at("out/tracked"))).toBe(false);
    expect(t.status()).toBe("?? out/mine.txt");
    // One made since goes and comes back like any other.
    t.write("out/new.txt", "new\n");
    const gone = await t.restore(then);
    expect(names(gone)).toEqual(["deleted out/new.txt"]);
    await t.restore({ ...then, commit: await commitTree(then.repo, gone.before, [], "before") });
    expect(t.read("out/new.txt")).toBe("new\n");
  });

  it("leaves submodules and nested repositories alone, telling of a submodule that moved", async () => {
    const t = checkout();
    const inner = makeRepo(t.at("sub"));
    sh(t.path, "add", "sub");
    sh(t.path, "commit", "-qm", "Add a submodule");
    const then = await t.snapshot();
    commit(inner, "more.txt", "more\n");
    const moved = sh(inner, "rev-parse", "HEAD");
    makeRepo(t.at("nested"));
    t.write("README.md", "later\n");
    const plan = await t.restore(then);
    expect(plan.left).toEqual(["sub"]);
    expect(names(plan)).toEqual(["modified README.md"]);
    expect(sh(inner, "rev-parse", "HEAD")).toBe(moved);
    expect(existsSync(t.at("nested/README.md"))).toBe(true);
  });

  it("copes with files and folders that swapped places, and a name that changed only in case", async () => {
    const t = checkout();
    t.write("thing", "file\n");
    t.write("folder/a", "a\n");
    commit(t.path, "Name.txt", "x\n");
    const then = await t.snapshot();
    rmSync(t.at("thing"));
    t.write("thing/inside", "now a folder\n");
    rmSync(t.at("folder"), { recursive: true });
    t.write("folder", "now a file\n");
    sh(t.path, "mv", "-f", "Name.txt", "name.txt");
    const plan = await t.restore(then);
    expect(plan.left).toEqual([]);
    expect([t.read("thing"), t.read("folder/a"), t.read("Name.txt")]).toEqual(["file\n", "a\n", "x\n"]);
    expect((await writeTree(t.path)).tree).toBe(sh(t.path, "rev-parse", `${then.commit}^{tree}`));
  });
});

describe("refusing", { timeout: 60_000 }, () => {
  it("won't write over an edit made after the plan, and then changes nothing", async () => {
    const t = checkout();
    commit(t.path, "a.txt", "then\n");
    const then = await t.snapshot();
    t.write("a.txt", "later\n");
    t.write("README.md", "later\n");
    await t.plan(then, async (p, env) => {
      t.write("a.txt", "typed just now\n");
      await expect(apply(t.path, env, p)).rejects.toThrow(Refused);
    });
    expect([t.read("a.txt"), t.read("README.md")]).toEqual(["typed just now\n", "later\n"]);
  });

  it("fails if a file can't be deleted, which git only warns of", async () => {
    const t = checkout();
    const then = await t.snapshot();
    t.write("locked/new.txt", "new\n");
    t.write("README.md", "later\n");
    chmodSync(t.at("locked"), 0o555);
    await t.plan(then, async (p, env) => {
      await expect(apply(t.path, env, p)).rejects.toThrow("Git couldn't delete locked/new.txt.");
      expect(await putBack(t.path, env, p)).toBe(true);
    });
    chmodSync(t.at("locked"), 0o755);
    expect([t.read("locked/new.txt"), t.read("README.md")]).toEqual(["new\n", "later\n"]);
  });

  /** Puts the checkout back to `then` as a rollback does, and returns to how it was, as Undo does, with `meanwhile` between. */
  const thereAndBack = async (t: ReturnType<typeof checkout>, then: Snapshot, meanwhile = () => {}) => {
    const now = await t.snapshot();
    const { left, after } = await t.restore(then);
    const written = await commitTree(now.repo, after, [], "after");
    meanwhile();
    const back = (await t.restore({ ...now, written })).left;
    return { left, back };
  };

  it("can go back to rules that ignored less, if the files they show were recorded", async () => {
    const t = checkout();
    t.write(".gitignore", "*.log\nout/\nempty/\n");
    t.write("app.log", "a\n");
    t.write("out/deep/b.txt", "b\n");
    mkdirSync(t.at("empty"));
    const then = await t.snapshot();
    t.write(".gitignore", "tmp\n");
    expect(await thereAndBack(t, then)).toEqual({ left: ["app.log", "out/deep/b.txt"], back: [] });
    expect([t.read(".gitignore"), t.read("app.log")]).toEqual(["tmp\n", "a\n"]);
    // Not once there's one that wasn't.
    const now = await t.snapshot();
    await t.restore(then);
    t.write("out/secret.env", "x\n");
    expect((await t.restore(now)).left).toEqual([".gitignore"]);
  });

  it("names a file that can't come back since a folder there stays", async () => {
    const t = checkout();
    sh(t.path, "config", "filter.strip.clean", "grep -v OUTPUT || true");
    commit(t.path, ".gitattributes", "*.nb filter=strip\n");
    t.write("thing", "file\n");
    const then = await t.snapshot();
    rmSync(t.at("thing"));
    t.write("thing/a.nb", "code\nOUTPUT\n");
    expect((await t.restore(then)).left).toEqual(["thing", "thing/a.nb"]);
    expect(t.read("thing/a.nb")).toBe("code\nOUTPUT\n");
  });

  it("doesn't tell of files that are ignored again once a rollback is undone", async () => {
    const t = checkout();
    t.write("out/a.js", "x\n");
    const then = await t.snapshot();
    t.write(".gitignore", "out/\n");
    expect(await thereAndBack(t, then)).toEqual({ left: [], back: [] });
    expect([t.read(".gitignore"), t.read("out/a.js")]).toEqual(["out/\n", "x\n"]);
  });

  it("isn't held up by an empty folder that's ignored", async () => {
    const t = checkout();
    t.write(".gitignore", "tmp\n");
    const then = await t.snapshot();
    t.write(".gitignore", "tmp\ndist/\n");
    mkdirSync(t.at("dist"));
    expect((await t.restore(then)).left).toEqual([]);
    expect(t.read(".gitignore")).toBe("tmp\n");
  });

  it("undoes what it did to files that are ignored by then", async () => {
    const t = checkout();
    t.write(".gitignore", "dist\n");
    t.write("dist/app.js", "one\n");
    t.write("conf.json", "one\n");
    t.write("gone/a.txt", "one\n");
    symlinkSync("one", t.at("dist/link"));
    sh(t.path, "add", "-f", ".gitignore", "dist");
    const then = await t.snapshot();
    const later = () => {
      t.write("dist/app.js", "two\n");
      rmSync(t.at("dist/link"));
      symlinkSync("two", t.at("dist/link"));
      t.write("conf.json", "two\n");
      rmSync(t.at("gone"), { recursive: true, force: true });
      sh(t.path, "add", "-f", "dist", "conf.json");
      // Which hides a secret too, so it stays.
      t.write(".gitignore", "dist\nconf.json\ngone\nkeys\n");
      t.write("keys", "secret\n");
    };
    const files = () => [t.read("dist/app.js"), readlinkSync(t.at("dist/link")), t.read("conf.json"), existsSync(t.at("gone/a.txt"))];
    later();
    const between: unknown[] = [];
    expect(await thereAndBack(t, then, () => between.push(files()))).toEqual({ left: [".gitignore"], back: [] });
    expect(between).toEqual([["one\n", "one", "one\n", true]]);
    expect(files()).toEqual(["two\n", "two", "two\n", false]);
    // What was written to them since is the user's.
    later();
    expect(await thereAndBack(t, then, () => t.write("conf.json", "mine\n"))).toMatchObject({ back: ["conf.json"] });
    expect(files()).toEqual(["two\n", "two", "mine\n", false]);
  });

  it("keeps and names a file that a rollback brought back and the user edited, though it was ignored before", async () => {
    const t = checkout();
    t.write("conf.json", "one\n");
    const then = await t.snapshot();
    rmSync(t.at("conf.json"));
    t.write(".gitignore", "conf.json\n");
    expect(await thereAndBack(t, then, () => t.write("conf.json", "mine\n"))).toEqual({ left: [], back: ["conf.json"] });
    expect(t.read("conf.json")).toBe("mine\n");
  });

  it("restores a .gitignore though a folder has only ignored files, or a repository of its own was ignored", async () => {
    const t = checkout();
    t.write(".gitignore", "node_modules/\nvendor/\n");
    makeRepo(t.at("vendor/lib"));
    const then = await t.snapshot();
    t.write("server/index.js", "x\n");
    t.write("server/node_modules/a/index.js", "x\n");
    t.write(".gitignore", "node_modules/\ndist/\n");
    expect(await thereAndBack(t, then)).toEqual({ left: [], back: [] });
    expect([t.read(".gitignore"), t.read("server/index.js")]).toEqual(["node_modules/\ndist/\n", "x\n"]);
  });

  it("leaves files alone in a folder that has a repository of its own, though they're in this one too", async () => {
    const t = checkout();
    t.write("lib/deep/a.txt", "one\n");
    sh(t.path, "add", ".");
    sh(t.path, "commit", "-qm", "Add lib");
    makeRepo(t.at("lib"));
    const then = await t.snapshot();
    t.write("lib/deep/a.txt", "two\n");
    t.write("lib/deep/new.txt", "new\n");
    t.write("README.md", "later\n");
    const plan = await t.restore(then);
    expect([plan.left, names(plan)]).toEqual([["lib/deep/a.txt", "lib/deep/new.txt"], ["modified README.md"]]);
    expect([t.read("lib/deep/a.txt"), t.read("lib/deep/new.txt")]).toEqual(["two\n", "new\n"]);
  });

  it("won't in the middle of a merge, or while git is busy", async () => {
    const t = checkout();
    await checkSettled(t.path);
    writeFileSync(t.at(".git/index.lock"), "");
    await expect(checkSettled(t.path)).rejects.toThrow(/busy/);
    rmSync(t.at(".git/index.lock"));
    sh(t.path, "checkout", "-qb", "other");
    commit(t.path, "README.md", "theirs\n");
    sh(t.path, "checkout", "-q", "main");
    commit(t.path, "README.md", "ours\n");
    expect(() => sh(t.path, "merge", "other")).toThrow();
    await expect(checkSettled(t.path)).rejects.toThrow(/merge, rebase/);
    // As a stash that conflicted leaves it.
    rmSync(t.at(".git/MERGE_HEAD"));
    await expect(checkSettled(t.path)).rejects.toThrow(/merge, rebase/);
  });

  it.each(["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"])("won't while there's a %s", async (name) => {
    const t = checkout();
    t.write(`.git/${name}`, "");
    await expect(checkSettled(t.path)).rejects.toThrow(/merge, rebase or similar/);
  });

  it("won't undo work the branch took in from elsewhere, or once it was rewritten", async () => {
    const t = checkout();
    commit(t.path, "a.txt", "1\n");
    const then = await t.snapshot();
    const refused = (reason: RegExp) => expect(commitsSince(t.path, t.head(), then)).rejects.toThrow(reason);

    sh(t.path, "checkout", "-qb", "other", "HEAD~1");
    commit(t.path, "b.txt", "1\n");
    await refused(/switched, rebased or reset/);
    sh(t.path, "checkout", "-q", "main");
    sh(t.path, "merge", "-q", "--no-edit", "other");
    await refused(/merged in/);

    sh(t.path, "reset", "-q", "--hard", "HEAD~1");
    commit(t.path, "c.txt", "1\n");
    expect(await commitsSince(t.path, t.head(), then)).toHaveLength(1);
    const untitled = await t.snapshot();
    sh(t.path, "commit", "-q", "--allow-empty", "--allow-empty-message", "-m", "");
    expect(await commitsSince(t.path, t.head(), untitled)).toEqual(["(no title)"]);
    sh(t.path, "reset", "-q", "--hard", "HEAD~1");
    const origin = join(tempDir(), "origin.git");
    sh(t.path, "init", "-q", "--bare", "-b", "main", origin);
    sh(t.path, "remote", "add", "origin", origin);
    sh(t.path, "push", "-q", "origin", "main");
    sh(t.path, "remote", "set-head", "origin", "main");
    await refused(/are on origin\/main/);
    await expect(commitsSince(t.path, t.head(), { ...then, commit: "0".repeat(40) })).rejects.toThrow(/no longer kept/);
  });
});

describe("after writing the files failed partway", { timeout: 60_000 }, () => {
  /** Restores, but fails with only some of the files written, and puts them back. `also` happens meanwhile. */
  async function broken(also: (t: ReturnType<typeof checkout>) => void = () => {}) {
    const t = checkout();
    commit(t.path, "a.txt", "then\n");
    commit(t.path, "b.txt", "then\n");
    const then = await t.snapshot();
    t.write("a.txt", "later\n");
    t.write("b.txt", "later\n");
    t.write("staged.txt", "staged\n");
    sh(t.path, "add", "staged.txt");
    const whole = await t.plan(then, async (p, env) => {
      t.write("a.txt", "then\n");
      await setStaged(t.path, null);
      // Git was stopped.
      writeFileSync(`${env.GIT_INDEX_FILE}.lock`, "");
      also(t);
      return putBack(t.path, env, p);
    });
    return { ...t, whole };
  }

  it("puts back what was written and what was staged", async () => {
    const t = await broken();
    expect(t.whole).toBe(true);
    expect([t.read("a.txt"), t.read("b.txt"), t.read("staged.txt")]).toEqual(["later\n", "later\n", "staged\n"]);
    expect(sh(t.path, "diff", "--cached", "--name-only")).toBe("staged.txt");
  });

  it("also puts back a file it wrote that's ignored", async () => {
    const t = checkout();
    t.write("conf.json", "then\n");
    const then = await t.snapshot();
    rmSync(t.at("conf.json"));
    // Its rules stay, since they hide something new.
    t.write(".gitignore", "conf.json\nkeys\n");
    t.write("keys", "secret\n");
    await t.plan(then, async (p, env) => {
      expect(names(p)).toEqual(["added conf.json"]);
      // Git was stopped once it had written that, before its index.
      t.write("conf.json", "then\n");
      expect(await putBack(t.path, env, p)).toBe(true);
    });
    expect(existsSync(t.at("conf.json"))).toBe(false);
  });

  it("touches nothing if a file is neither as it was nor as it would become", async () => {
    const t = await broken((u) => u.write("b.txt", "half wri"));
    expect(t.whole).toBe(false);
    expect([t.read("a.txt"), t.read("b.txt")]).toEqual(["then\n", "half wri"]);
  });
});
