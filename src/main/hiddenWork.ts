// Work in a worktree that `git status` and `git worktree remove` don't notice, looked for before a
// worktree is deleted. Files the project's own .gitignore covers are not work here: they go with it.

import { lstatSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { mapLimit } from "@shared/mapLimit";
import { git, gitOutput, headCommit, listWorktrees, privateIndex, realPath, workAtRisk } from "./git";

/** Folders tools fill and can fill again, by name; others say so themselves (see isCache). */
const CACHES = new Set(["node_modules", ".venv", "venv", "__pycache__"]);
/** Past this many folders, a look through the ignored ones gives up. Installed packages and caches aren't counted. */
const MAX_FOLDERS = 100_000;
/** How many folders are read at once. */
const AT_ONCE = 32;
/** Settings with which only looking at a repository could run a command, or fetch. */
const RUNS_COMMANDS = /^(filter\.|include|core\.fsmonitor$|remote\..*\.promisor$)/i;

/**
 * Why deleting the worktree at `path` would lose work, or null if it wouldn't. Besides what workAtRisk
 * sees, that's:
 * - edits to files git was told not to look at (assume-unchanged, skip-worktree);
 * - files hidden only by a .gitignore that isn't in the project itself, less known caches;
 * - work in another worktree or repository inside it, where the project's .gitignore covers that.
 * What can't be checked counts as work, as do more than `maxFolders` ignored folders to look through.
 */
export async function removalRisk(path: string, maxFolders = MAX_FOLDERS): Promise<string | null> {
  const root = realPath(path);
  return (await workAtRisk(root)) ?? (await hiddenWork(root, maxFolders).catch(unchecked));
}

const unchecked = (err: unknown) => `Nimis couldn't check it for work (${err instanceof Error ? err.message.split("\n")[0] : err})`;

async function hiddenWork(root: string, maxFolders: number): Promise<string | null> {
  const entries = await ignoredEntries(root);
  const risk = (await markedEdit(root)) ?? (await hiddenFile(root, entries));
  if (risk) return risk;
  const within = (inner: string, why: string) => `there may be work in ${relative(root, inner)} inside it: ${why}`;

  const worktrees = (await listWorktrees(root)).map((w) => ({ ...w, path: realPath(w.path) })).filter((w) => w.path.startsWith(root + sep) && lstatSync(w.path, { throwIfNoEntry: false }));
  for (const w of worktrees) {
    const why = w.locked ? "it's a locked worktree" : await checkoutRisk(w.path).catch(unchecked);
    if (why) return within(w.path, why);
  }

  const known = new Set(worktrees.map((w) => w.path));
  const found = await repositoriesIn(root, entries.filter((entry) => entry.endsWith("/")), maxFolders);
  if (!found) return "it has too many ignored folders to check them for other repositories";
  for (const folder of found) {
    if (known.has(folder)) continue;
    const why = await repositoryRisk(root, folder).catch(unchecked);
    if (why) return within(folder, why);
  }
  return null;
}

/** What a checkout itself has, without what's in other ones inside it. */
async function checkoutRisk(path: string): Promise<string | null> {
  // Submodules are checked like other repositories.
  return (await workAtRisk(path, false)) ?? (await markedEdit(path)) ?? (await hiddenFile(path, await ignoredEntries(path)));
}

/** An edited file that git was told not to look at. */
async function markedEdit(path: string): Promise<string | null> {
  const files = (await gitOutput(path, ["ls-files", "-v", "-z"])).split("\0");
  const marked = files.filter((line) => /^[a-zS]/.test(line)).map((line) => line.slice(2));
  // A sparse checkout marks every file it leaves out.
  const there = await mapLimit(marked, AT_ONCE, (file) => lstat(join(path, file)).then(() => true, () => false));
  const present = marked.filter((_, i) => there[i]);
  if (!present.length) return null;
  const edited = await privateIndex(path, async (env) => {
    const input = present.map((file) => `${file}\0`).join("");
    for (const mark of ["--no-assume-unchanged", "--no-skip-worktree"]) await gitOutput(path, ["-c", "core.hooksPath=/dev/null", "update-index", mark, "-z", "--stdin"], { env, input });
    return (await gitOutput(path, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty"], { env })).split("\0")[0];
  });
  return edited ? `it has changes to ${edited.slice(3)}, which git was told not to look at` : null;
}

/**
 * What git leaves out for the .gitignore files in a checkout. A folder ends in "/". One that a rule covers whole stands
 * for all in it, and one whose own .gitignore hides everything in it is listed with what's in it (not with --no-empty-directory).
 */
async function ignoredEntries(path: string): Promise<string[]> {
  return (await gitOutput(path, ["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--directory", "-z"])).split("\0").filter(Boolean);
}

const isIgnoreFile = (path: string) => basename(path) === ".gitignore";

/** A file that only an untracked .gitignore hides, such as one containing "*" in a folder of notes. */
async function hiddenFile(path: string, ignored: string[]): Promise<string | null> {
  const entries = ignored.filter((entry) => !isIgnoreFile(entry));
  if (!entries.length) return null;
  const tracked = new Set((await gitOutput(path, ["ls-files", "-z", "--", ".gitignore", ":(glob)**/.gitignore"])).split("\0"));
  // For each path: the file with the rule, its line, the rule and the path.
  const rules = (await gitOutput(path, ["check-ignore", "-v", "-n", "-z", "--stdin"], { ok: [1], input: entries.map((entry) => `${entry}\0`).join("") })).split("\0");
  for (let i = 0; i + 3 < rules.length; i += 4) {
    const [source, , , entry] = rules.slice(i, i + 4) as [string, string, string, string];
    // A folder listed for its own rule has what's in it listed too.
    if (!isIgnoreFile(source) || tracked.has(source) || entry === `${dirname(source)}/`) continue;
    if (!inCache(path, entry)) return `it has files that only an untracked ${source} hides from git`;
  }
  return null;
}

/** Whether a folder says it's a cache (https://bford.info/cachedir/) or a Python environment, or is named as one. */
function isCache(folder: string, names?: ReadonlySet<string>): boolean {
  const has = (name: string) => names?.has(name) ?? !!lstatSync(join(folder, name), { throwIfNoEntry: false });
  return CACHES.has(basename(folder)) || has("CACHEDIR.TAG") || has("pyvenv.cfg");
}

function inCache(root: string, entry: string): boolean {
  for (let folder = entry.endsWith("/") ? entry.slice(0, -1) : dirname(entry); folder !== "."; folder = dirname(folder)) {
    if (isCache(join(root, folder))) return true;
  }
  return false;
}

/** The folders under `folders` with a repository or a worktree of their own, or null if there are too many to look through. */
async function repositoriesIn(root: string, folders: string[], left: number): Promise<string[] | null> {
  const found: string[] = [];
  let next = folders.filter((folder) => !inCache(root, folder)).map((folder) => join(root, folder));
  while (next.length) {
    left -= next.length;
    if (left < 0) return null;
    const inner = await mapLimit(next, AT_ONCE, async (folder) => {
      const entries = await readdir(folder, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      });
      const names = new Set(entries.map((e) => e.name));
      if (isCache(folder, names)) return [];
      if (names.has(".git")) found.push(folder);
      return entries.filter((e) => e.isDirectory() && e.name !== ".git" && !CACHES.has(e.name)).map((e) => join(folder, e.name));
    });
    next = inner.flat();
  }
  return found;
}

/** Why deleting the repository in `folder`, inside `root`, would lose work. */
async function repositoryRisk(root: string, folder: string): Promise<string | null> {
  const link = lstatSync(join(folder, ".git"));
  // Something else by that name, which git doesn't take for a repository either.
  if (link.isDirectory() && !lstatSync(join(folder, ".git", "HEAD"), { throwIfNoEntry: false })) return null;
  if (realPath(await git(folder, "rev-parse", "--show-toplevel")) !== folder) throw new Error("its .git leads elsewhere");
  // It may have come from anywhere, so nothing it configures may run.
  const settings = (await git(folder, "config", "--list", "--show-scope", "--name-only")).split("\n").map((line) => line.split("\t"));
  if (settings.some(([scope, name]) => (scope === "local" || scope === "worktree") && RUNS_COMMANDS.test(name ?? ""))) throw new Error("its configuration can run commands");
  const risk = await checkoutRisk(folder);
  if (risk) return risk;
  // The commits of a worktree of a repository elsewhere stay there.
  const common = realPath(await git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (!common.startsWith(root + sep)) return null;
  if (await git(folder, "for-each-ref", "refs/stash")) return "it has stashed changes";
  const head = (await headCommit(folder)) ? ["HEAD"] : [];
  if (await git(folder, "rev-list", "-1", ...head, "--branches", "--not", "--remotes")) return "it has commits that aren't pushed";
  return null;
}
