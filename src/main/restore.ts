// Puts a checkout's files back to a snapshot of them (see turnSnapshots.ts). Only files that a
// snapshot holds are ever written or deleted, so everything changed here can be put back again.
// Whatever a snapshot can't hold in full stays as it is, even where the earlier one had something else:
// ignored files, large ones, submodules, and files whose content a Git filter drops. Undoing a rollback
// also changes ignored files, but only those that are just as the rollback left them.

import { existsSync } from "node:fs";
import { access, constants, lstat, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FileChange } from "@shared/types";
import { defaultRemote, diffFiles, gitBounded, hasCommit, privateIndex, remoteDefaultRef } from "./git";
import { foldPath } from "./insideFolder";
import { compareSkipped, fillIndex, LIMITS, MAX_FILE_BYTES, run, type SkippedFile } from "./turnSnapshots";

/** Writing the files can include a filter fetching them (Git LFS), and stopping it partway is worse than waiting. */
const APPLY_MS = 10 * 60_000;
const SUBMODULE = "160000";
/** For privateIndex to start from an empty index. */
const NO_INDEX = "/nonexistent/index";

/** Why files can't be put back, in words for the user. Nothing was changed. */
export class Refused extends Error {}

/** What to put a checkout back to. */
export interface Snapshot {
  /** The repository's git folder. */
  repo: string;
  /** The commit holding the files. */
  commit: string;
  /** The commit the checkout was on then, if it had one. */
  head: string | null;
  /** What the snapshot left out. */
  skipped: SkippedFile[];
  /** To undo a rollback, whose start this is: the commit of what the files were set to then. */
  written?: string;
}

/** What putting a checkout back would do. */
export interface RestorePlan {
  /** Trees of the snapshot's kind: the files as they are, and as they'd become. */
  before: string;
  after: string;
  files: FileChange[];
  /** Files that aren't how they were, but would stay as they are. */
  left: string[];
  /** What the files now leave out, as the snapshot's `skipped`. */
  skipped: SkippedFile[];
  /** What's staged, as a tree, or null if nothing is. */
  staged: string | null;
}

interface Difference {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
  /** The entry in the first tree; zeros if it has none. */
  oldId: string;
  newId: string;
}

async function differences(cwd: string, from: string, to: string): Promise<Difference[]> {
  const fields = (await run(cwd, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--no-relative", from, to])).split("\0");
  const out: Difference[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldId, newId, status] = fields[i]!.slice(1).split(" ") as [string, string, string, string, string];
    out.push({ path: fields[i + 1]!, status: status[0]!, oldMode, newMode, oldId, newId });
  }
  return out;
}

/** The paths that differ between two trees. */
export async function changedPaths(cwd: string, from: string, to: string): Promise<string[]> {
  return from === to ? [] : (await differences(cwd, from, to)).map((d) => d.path);
}

/** Throws if the checkout is in a state its files can't be put back from. */
export async function checkSettled(cwd: string): Promise<void> {
  const names = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "index.lock"];
  const paths = (await run(cwd, ["rev-parse", "--path-format=absolute", ...names.flatMap((name) => ["--git-path", name])])).split("\n");
  const found = names.find((_, i) => existsSync(paths[i]!));
  if (found === "index.lock") throw new Refused("Git is busy in this folder. Try again once it's done.");
  if (found || (await run(cwd, ["ls-files", "--unmerged"]))) throw new Refused("A merge, rebase or similar is in progress in this folder. Finish or cancel it first.");
}

/**
 * The titles of the commits made since the snapshot. Throws if going back would undo more than those:
 * the branch was rewritten or switched, or took in work from elsewhere.
 */
export async function commitsSince(cwd: string, head: string | null, snapshot: Snapshot): Promise<string[]> {
  if (!(await hasCommit(snapshot.repo, snapshot.commit))) throw new Refused("What the files were then is no longer kept.");
  if (head === snapshot.head) return [];
  const then = snapshot.head;
  const count = async (...args: string[]) => Number(await run(cwd, ["rev-list", "--count", ...args]));
  if (!head || (then && (await count(then, `^${head}`)) > 0)) {
    throw new Refused("The branch was switched, rebased or reset since then, so this would undo other work too.");
  }
  const since = [head, ...(then ? [`^${then}`] : [])];
  const titles = (await run(cwd, ["log", "--no-show-signature", "--format=%s", ...since])).split("\n").slice(0, -1);
  const remote = await defaultRemote(cwd);
  const main = remote && (await remoteDefaultRef(cwd, remote));
  if ((await count("--merges", ...since)) > 0) throw new Refused("Other work was merged in since then, and this would undo it too.");
  if (main && (await count(...since, `^${main}`)) < titles.length) throw new Refused(`Some of the commits made since then are on ${main}, so this would undo work that's already there.`);
  return titles.map((title) => title || "(no title)");
}

const isIgnoreFile = (path: string) => path === ".gitignore" || path.endsWith("/.gitignore");

/** Which of `paths` (a folder's ends in "/") the ignore rules in the snapshot cover. */
async function ignoredThen(cwd: string, commit: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  // A checkout of only its .gitignore files, so git reads those and not the ones there now.
  return privateIndex(cwd, async (env) => {
    const folder = join(env.GIT_INDEX_FILE!, "..", "ignores");
    await run(cwd, ["read-tree", commit], env);
    const rules = (await run(cwd, ["ls-files", "-z"], env)).split("\0").filter(isIgnoreFile);
    await run(cwd, ["checkout-index", "-z", "--stdin", `--prefix=${folder}/`], env, rules.map((p) => `${p}\0`).join(""));
    // A rule for folders matches only what is one.
    for (const path of ["", ...paths.filter((p) => p.endsWith("/"))]) await mkdir(join(folder, path), { recursive: true });
    const gitDir = (await run(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
    const found = await gitBounded(folder, ["--git-dir", gitDir, "--work-tree", folder, "check-ignore", "--no-index", "-z", "--stdin"],
      { timeoutMs: 30_000, maxChars: 64 * 1024 * 1024, env, input: paths.map((p) => `${p}\0`).join("") });
    // 1 means none are.
    if (found.code !== 0 && found.code !== 1) throw new Error(found.stderr.trim() || "git check-ignore failed");
    return new Set(found.stdout.split("\0").filter(Boolean));
  }, NO_INDEX);
}

/**
 * The `.gitignore` files that must stay as they are, since files they ignore now would no longer be
 * ignored: a `.env` could then be committed, or installed packages be too much to snapshot, so that the
 * rollback couldn't be undone.
 */
async function ignoresToKeep(cwd: string, env: Record<string, string>, { commit, skipped }: Snapshot, differs: Difference[]): Promise<string[]> {
  const rules = differs.map((d) => d.path).filter(isIgnoreFile);
  if (!rules.length) return [];
  // Folders first, since there can be very many files in one. What's in one can be ignored though it isn't itself.
  const entries = await ignoredNow(cwd, env, "--directory", "--no-empty-directory");
  const then = await ignoredThen(cwd, commit, entries);
  const shown = entries.filter((path) => !then.has(path));
  if (!shown.length) return [];
  // Those the snapshot has weren't ignored then either, so it shows nothing it didn't. Files of a nested repository never show.
  const held = new Set([...(await run(cwd, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit])).split("\0"), ...skipped.map((f) => f.path)]);
  const files = (await ignoredNow(cwd, env)).filter((path) => !path.endsWith("/") && !held.has(path) && shown.some((s) => path === s || (s.endsWith("/") && path.startsWith(s))));
  return (await ignoredThen(cwd, commit, files)).size < files.length ? rules : [];
}

/** The untracked files that are ignored, with a nested repository as a folder. */
const ignoredNow = async (cwd: string, env: Record<string, string>, ...args: string[]) =>
  (await run(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", ...args, "-z"], env)).split("\0").filter(Boolean);

/**
 * Adds to the index those of `written`, how Nimis left the files, that are still just so but ignored. Git would
 * keep them out of sight otherwise, and they couldn't be put back to what they were.
 */
async function showWritten(cwd: string, env: Record<string, string>, written: ReadonlyMap<string, Difference>): Promise<void> {
  if (!written.size) return;
  const hidden: string[] = [];
  for (const path of await ignoredNow(cwd, env)) {
    if (!written.has(path)) continue;
    const info = await lstat(join(cwd, path)).catch(() => null);
    if (info?.isSymbolicLink() || (info?.isFile() && info.size <= MAX_FILE_BYTES && (await access(join(cwd, path), constants.R_OK).then(() => true, () => false)))) hidden.push(path);
  }
  if (!hidden.length) return;
  const update = (option: string, paths: string[]) => run(cwd, ["update-index", option, "-z", "--stdin"], env, paths.map((p) => `${p}\0`).join(""));
  await update("--add", hidden);
  const added = new Set((await run(cwd, ["ls-files", "--stage", "-z"], env)).split("\0"));
  const edited = hidden.filter((path) => !added.has(`${written.get(path)!.newMode} ${written.get(path)!.newId} 0\t${path}`));
  if (edited.length) await update("--force-remove", edited);
}

/** Everything in a tree, by path. */
const entriesOf = async (cwd: string, tree: string) => new Map((await differences(cwd, await headTree(cwd, null), tree)).map((d) => [d.path, d]));

/** Which of `paths` are in a repository of its own inside the checkout, though the checkout's has files there too. */
function inNested(cwd: string, paths: string[]): string[] {
  const known = new Map<string, boolean>();
  const nested = (folder: string): boolean => {
    if (folder === ".") return false;
    let is = known.get(folder);
    if (is === undefined) known.set(folder, (is = nested(dirname(folder)) || existsSync(join(cwd, folder, ".git"))));
    return is;
  };
  return paths.filter((path) => nested(dirname(path)));
}

const FILE_MODES = new Set(["100644", "100755"]);

/** The tree of `head`, or the empty one without a commit. */
const headTree = async (cwd: string, head: string | null) =>
  (await run(cwd, head ? ["rev-parse", `${head}^{tree}`] : ["hash-object", "-t", "tree", "/dev/null"])).trim();

/** The size of each of these blobs, by id. */
async function sizes(cwd: string, ids: string[]): Promise<Map<string, number>> {
  const out = ids.length ? await run(cwd, ["cat-file", "--batch-check=%(objectsize)"], undefined, ids.map((id) => `${id}\n`).join("")) : "";
  const lines = out.split("\n");
  return new Map(ids.map((id, i) => [id, Number(lines[i])]));
}

/**
 * Throws if the files, once they're `tree`, would be too much to snapshot, so that it couldn't be undone.
 * Files committed since `tree` count too then, since they'd be uncommitted changes.
 */
export async function checkRecordable(cwd: string, head: string | null, tree: string): Promise<void> {
  const changed = (await differences(cwd, await headTree(cwd, head), tree)).filter((d) => d.status !== "D");
  const ids = changed.flatMap((d) => (FILE_MODES.has(d.newMode) ? [d.newId] : []));
  const size = await sizes(cwd, ids);
  const bytes = ids.map((id) => size.get(id)!).reduce((sum, n) => sum + (n <= MAX_FILE_BYTES ? n : 0), 0);
  if (changed.length > LIMITS.files || bytes > LIMITS.totalBytes) throw new Refused("Too much has been committed since then. Going back would leave more uncommitted changes than Nimis can record, so it couldn't be undone.");
}

/** For `--stdin-paths`, which reads a path a line, quoted if need be. */
const pathLines = (paths: string[]) => paths.map((p) => `${/^"|[\r\n\\]/.test(p) ? JSON.stringify(p) : p}\n`).join("");

/**
 * The files among `differs` that `before`, the snapshot of the files as they are, can't give back just so:
 * a Git filter dropped some of their content (a notebook's output, say) or changed their line endings.
 */
async function lossy(cwd: string, env: Record<string, string>, differs: Difference[]): Promise<string[]> {
  const files = differs.filter((d) => FILE_MODES.has(d.oldMode));
  const raw = async (paths: string[]) => (paths.length ? (await run(cwd, ["hash-object", "--no-filters", "--stdin-paths"], undefined, pathLines(paths))).split("\n") : []);
  const ids = await raw(files.map((d) => d.path));
  const filtered = files.flatMap((d, i) => (ids[i] === d.oldId ? [] : [{ path: d.path, id: ids[i] }]));
  if (!filtered.length) return [];
  const folder = join(env.GIT_INDEX_FILE!, "..", "filtered");
  // A filter that fails (Git LFS without the file, say) leaves files out, which then can't be given back either.
  await gitBounded(cwd, ["checkout-index", "-z", "--stdin", `--prefix=${folder}/`], { timeoutMs: APPLY_MS, maxChars: 16 * 1024 * 1024, env, input: filtered.map((f) => `${f.path}\0`).join("") });
  const made = filtered.filter((f) => existsSync(join(folder, f.path)));
  const back = await raw(made.map((f) => join(folder, f.path)));
  const same = new Set(made.flatMap((f, i) => (back[i] === f.id ? [f.path] : [])));
  return filtered.flatMap((f) => (same.has(f.path) ? [] : [f.path]));
}

/**
 * What's on disk where a file would be written, though the snapshot of the files as they are doesn't
 * have it: null for nothing, or something that's going anyway, "other" for something ignored or large,
 * or "same" if that's already just what would be written.
 */
async function inTheWay(cwd: string, { path, newId, newMode }: Difference, replaced: ReadonlyMap<string, string>, env: Record<string, string>): Promise<"same" | "other" | null> {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join("/");
    const info = await lstat(join(cwd, at)).catch(() => null);
    if (!info) return null;
    if (info.isDirectory()) {
      if (i < parts.length) continue;
      return (await run(cwd, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", path], env)) === "" ? null : "other";
    }
    const going = replaced.get(at) ?? replaced.get(foldPath(at));
    // The disk may not tell the case of names apart, so that can be the same file under its later name.
    if (going === at || (going && (await lstat(join(cwd, going)).then((g) => g.ino === info.ino && g.dev === info.dev, () => false)))) return null;
    if (at === path && info.isFile() && info.size <= MAX_FILE_BYTES && newMode !== "120000") {
      const id = await run(cwd, ["hash-object", "--", path]).catch(() => "");
      if (id.trim() === newId) return "same";
    }
    return "other";
  }
  return null;
}

/**
 * Works out what putting the checkout (its top folder `cwd`) back to `snapshot` would do, touching
 * nothing in it. `env` is a private index (see privateIndex), left holding the files as they are, for `apply`.
 */
export async function planRestore(cwd: string, env: Record<string, string>, snapshot: Snapshot, head: string | null): Promise<RestorePlan> {
  const index = (await run(cwd, ["write-tree"], env)).trim();
  const staged = index !== (await headTree(cwd, head));
  const written = snapshot.written ? await entriesOf(cwd, snapshot.written) : new Map<string, Difference>();
  await showWritten(cwd, env, written);
  const { tree: before, skipped } = await fillIndex(cwd, env);
  const differs = await differences(cwd, before, snapshot.commit);
  /** Entries to leave as they are, and whether that's worth telling. */
  const keep = new Map<string, boolean>();
  for (const { path, changed } of await compareSkipped(cwd, snapshot.skipped, skipped)) keep.set(path, changed);
  // A committed file is in the snapshots whatever its size. Going back would make it an uncommitted change, too large for Undo.
  const size = await sizes(cwd, differs.flatMap((d) => [...(FILE_MODES.has(d.oldMode) ? [d.oldId] : []), ...(FILE_MODES.has(d.newMode) ? [d.newId] : [])]));
  for (const d of differs) if (!keep.has(d.path) && [d.oldId, d.newId].some((id) => (size.get(id) ?? 0) > MAX_FILE_BYTES)) keep.set(d.path, true);
  for (const d of differs) if (d.oldMode === SUBMODULE || d.newMode === SUBMODULE) keep.set(d.path, true);
  // Undoing a rollback, neither these nor files that are simply ignored again are worth telling: it left them alone too.
  const tell = !snapshot.written;
  for (const path of inNested(cwd, differs.map((d) => d.path))) keep.set(path, tell);
  // Files Git was told not to look at (assume-unchanged, skip-worktree) could have any content.
  const unseen = new Set((await run(cwd, ["ls-files", "-v", "-z"], env)).split("\0").flatMap((l) => (/^[a-zS]/.test(l) ? [l.slice(2)] : [])));
  for (const d of differs) if (unseen.has(d.path)) keep.set(d.path, true);
  for (const path of await ignoresToKeep(cwd, env, snapshot, differs)) keep.set(path, true);
  for (const path of await lossy(cwd, env, differs.filter((d) => d.status !== "A" && !keep.has(d.path)))) keep.set(path, true);
  // A file that was ignored then may have been there already, so it isn't deleted, unless it's the rollback that made it.
  const going = differs.filter((d) => d.status === "D" && !keep.has(d.path));
  const unsure = going.filter((d) => written.get(d.path)?.newId !== d.oldId);
  for (const path of await ignoredThen(cwd, snapshot.commit, unsure.map((d) => d.path))) keep.set(path, tell || written.has(path));
  const deleted = going.map((d) => d.path).filter((path) => !keep.has(path));
  const replaced = new Map([...deleted.map((path) => [foldPath(path), path] as const), ...deleted.map((path) => [path, path] as const)]);
  for (const d of differs) {
    if (d.status !== "A" || keep.has(d.path)) continue;
    const found = await inTheWay(cwd, d, replaced, env);
    if (found) keep.set(d.path, found === "other");
  }

  const kept = differs.filter((d) => keep.has(d.path));
  const left = new Set([...keep].flatMap(([path, named]) => (named ? [path] : [])));
  let after = (await run(cwd, ["rev-parse", `${snapshot.commit}^{tree}`])).trim();
  if (kept.length) {
    const entries = kept.sort((a, b) => Number(b.status === "A") - Number(a.status === "A"))
      .map((d) => (d.status === "A" ? `0 ${"0".repeat(d.newId.length)}\t${d.path}\0` : `${d.oldMode} ${d.oldId}\t${d.path}\0`));
    after = await privateIndex(cwd, async (other) => {
      await run(cwd, ["read-tree", snapshot.commit], other);
      await run(cwd, ["update-index", "-z", "--index-info"], other, entries.join(""));
      return (await run(cwd, ["write-tree"], other)).trim();
    }, NO_INDEX);
    // A folder kept where the snapshot had a file, say, leaves that out too.
    for (const path of await changedPaths(cwd, after, snapshot.commit)) if (!keep.has(path)) left.add(path);
  }
  return { before, after, files: before === after ? [] : await diffFiles(cwd, [before, after]), left: [...left].sort(), skipped, staged: staged ? index : null };
}

export const CHANGED_MEANWHILE = "Something in the folder changed since you opened this, so nothing was changed. Check what would change and try again.";

/** Git's words for finding, before it writes anything, that a file isn't as the plan has it. */
const CHANGED = /not uptodate|would be overwritten|would be removed|Cannot merge|would lose/;

/**
 * Carries the plan out, on the index it was made with. Throws Refused if a file changed since, with
 * nothing touched. Any other error can leave some files written (see putBack).
 */
export async function apply(cwd: string, env: Record<string, string>, { before, after }: Pick<RestorePlan, "before" | "after">): Promise<void> {
  // In a sparse checkout, git would also delete files outside of it that aren't part of the plan.
  const out = await gitBounded(cwd, ["-c", "core.hooksPath=/dev/null", "read-tree", "-m", "-u", "--no-sparse-checkout", before, after],
    { timeoutMs: APPLY_MS, maxChars: 16 * 1024 * 1024, env: { ...env, LC_ALL: "C" } });
  if (out.code !== 0) {
    if (CHANGED.test(out.stderr)) throw new Refused(CHANGED_MEANWHILE);
    throw new Error(out.timedOut ? "Writing the files took too long." : out.stderr.trim() || "Git couldn't write the files.");
  }
  // Git only warns of a file it couldn't delete.
  const changes = await differences(cwd, before, after);
  const names = new Set(changes.flatMap((d) => (d.status === "D" ? [] : [foldPath(d.path)])));
  for (const { path, status } of changes) {
    if (status !== "D" || names.has(foldPath(path))) continue;
    const info = await lstat(join(cwd, path)).catch(() => null);
    if (info && !info.isDirectory()) throw new Error(`Git couldn't delete ${path}.`);
  }
}

/** Sets what's staged to `tree`, or to nothing. The files stay as they are. */
export async function setStaged(cwd: string, tree: string | null): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await run(cwd, ["reset", "-q", ...(tree ? [tree] : []), "--", "."]);
      return;
    } catch (err) {
      // Something else (an editor's git) has the index for a moment.
      if (attempt >= 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** After `apply` failed partway, with the same `env`: puts back the files it wrote. Returns whether everything is as it was. */
export async function putBack(cwd: string, env: Record<string, string>, { before, after, staged }: Pick<RestorePlan, "before" | "after" | "staged">): Promise<boolean> {
  try {
    // Left behind if git was stopped.
    await rm(`${env.GIT_INDEX_FILE}.lock`, { force: true });
    await showWritten(cwd, env, await entriesOf(cwd, after));
    const { tree } = await fillIndex(cwd, env);
    // Only what `apply` itself changed. Anything else is somebody's edit, or a file half written.
    const wrote = new Set((await differences(cwd, before, after)).map((d) => `${d.path}\0${d.newMode}\0${d.newId}`));
    if ((await differences(cwd, before, tree)).some((d) => !wrote.has(`${d.path}\0${d.newMode}\0${d.newId}`))) return false;
    await apply(cwd, env, { before: tree, after: before });
    await setStaged(cwd, staged);
    return (await fillIndex(cwd, env)).tree === before;
  } catch (err) {
    console.warn(`[nimis] Couldn't put ${cwd} back after a failed rollback: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}
