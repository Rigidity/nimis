// Work in a worktree that `git status` and `git worktree remove` don't notice, looked for before a
// worktree is deleted.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { mapLimit } from "@shared/mapLimit";
import { errorMessage } from "./errorMessage";
import { git, gitOutput, listWorktrees, privateIndex, realPath, untrackedRemovalRisk, workAtRisk } from "./git";

/** Folders tools fill and can fill again, by name. Others say so themselves (see isCache). */
const CACHES = new Set(["node_modules", "__pycache__", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]);
/** Past this many folders, a look through the ignored ones gives up. Installed packages and caches aren't counted. */
const MAX_FOLDERS = 100_000;
/** How many folders are read at once. */
const AT_ONCE = 32;
/** Settings with which only looking at a repository could run a command, or fetch. */
const RUNS_COMMANDS = /^(filter\.|hook\.|lfs\.extension\.|core\.fsmonitor$|extensions\.partialclone$|remote\.[^]*\.(promisor|partialclonefilter)$)/;

/**
 * Why deleting the worktree at `path` would lose work, or null if it wouldn't. Besides what workAtRisk
 * sees, that's:
 * - edits to files git was told not to look at (assume-unchanged, skip-worktree);
 * - ignored files, including those in caches and installed packages;
 * - work in another worktree or repository inside it, where the project's .gitignore covers that, or
 *   the project has files of its own in the same folder.
 * What can't be checked counts as work, as do more than `maxFolders` ignored folders to look through.
 */
export async function removalRisk(path: string, maxFolders = MAX_FOLDERS): Promise<string | null> {
  const root = realPath(path);
  try {
    return (await workAtRisk(root)) ?? (await hiddenWork(root, maxFolders));
  } catch (err) {
    return unchecked(err);
  }
}

/** With git's own explanation, if it gave one. */
function unchecked(err: unknown): string {
  const lines = errorMessage(err).trim().split("\n");
  return `Nimis couldn't check it for work (${lines.find((line) => line.startsWith("fatal: ")) ?? lines.at(-1)})`;
}

async function hiddenWork(root: string, maxFolders: number): Promise<string | null> {
  const [entries, files] = await Promise.all([ignoredEntries(root), indexed(root)]);
  const risk = (await markedEdit(root, files)) ?? hiddenFile(root, entries);
  if (risk) return risk;
  const within = (inner: string, why: string) => `there may be work in ${relative(root, inner)} inside it: ${why}`;

  const worktrees = (await listWorktrees(root)).map((w) => ({ ...w, path: realPath(w.path) })).filter((w) => w.path.startsWith(root + sep) && existsSync(w.path));
  const locked = worktrees.find((w) => w.locked);
  if (locked) return within(locked.path, "it's a locked worktree");
  const repositories = await repositoriesIn(root, entries.filter((entry) => entry.endsWith("/")), maxFolders);
  if (!repositories) return "it has too many ignored folders to check them for other repositories";
  const own = await commonDir(root);
  for (const folder of new Set([...worktrees.map((w) => w.path), ...repositories, ...(await repositoriesAmong(root, files))])) {
    const why = await repositoryRisk(root, own, folder).catch(unchecked);
    if (why) return within(folder, why);
  }
  // Prefer the specific warnings above, but even a clean nested checkout or cache may
  // contain files we'd lose. Don't rely on a folder name or ignore rule to say it's disposable.
  return untrackedRemovalRisk(root);
}

/** The files a checkout tracks, each after a letter for its marks and a space. */
async function indexed(path: string): Promise<string[]> {
  return (await gitOutput(path, ["ls-files", "-v", "-z"])).split("\0").filter(Boolean);
}

/** An edited file, of those `indexed` gave, that git was told not to look at. */
async function markedEdit(path: string, files: string[]): Promise<string | null> {
  const marked = files.filter((line) => /^[a-zS]/.test(line)).map((line) => line.slice(2));
  if (!marked.length) return null;
  const changes = await privateIndex(path, async (env) => {
    const input = marked.map((file) => `${file}\0`).join("");
    for (const mark of ["--no-assume-unchanged", "--no-skip-worktree"]) await gitOutput(path, ["-c", "core.hooksPath=/dev/null", "update-index", mark, "-z", "--stdin"], { env, input });
    return (await gitOutput(path, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty"], { env })).split("\0");
  });
  // A sparse checkout marks every file it leaves out, and those look deleted. So does one with a folder in its place.
  const edited = changes.find((line) => line && (line[1] !== "D" || existsSync(join(path, line.slice(3)))));
  return edited ? `it has changes to ${edited.slice(3)}, which git was told not to look at` : null;
}

/**
 * What a checkout's .gitignore files hide. A folder ends in "/". One that a rule covers whole stands for all
 * in it, but one whose own .gitignore hides everything in it is listed along with what's in it.
 */
async function ignoredEntries(path: string): Promise<string[]> {
  // With --no-empty-directory, git would leave out what's in the latter.
  return (await gitOutput(path, ["ls-files", "--others", "--ignored", "--exclude-per-directory=.gitignore", "--directory", "-z"])).split("\0").filter(Boolean);
}

/** Files that may be hidden only by an untracked .gitignore, such as one with "*" in a folder of notes. It hides itself too, or it would show as a new file. */
function hiddenFile(path: string, ignored: string[]): string | null {
  const isIgnoreFile = (entry: string) => basename(entry) === ".gitignore";
  for (const own of ignored.filter(isIgnoreFile)) {
    const folder = own.slice(0, -".gitignore".length);
    if (ignored.some((entry) => entry.startsWith(folder) && entry !== folder && !isIgnoreFile(entry) && !inCache(path, entry))) {
      return `it has files that may be hidden only by an untracked ${own}`;
    }
  }
  return null;
}

/** Whether a folder is a cache by its name, or says it's one (https://bford.info/cachedir/) or a Python environment. */
function isCache(folder: string): boolean {
  const has = (name: string) => existsSync(join(folder, name));
  return isCacheName(folder) || has("CACHEDIR.TAG") || has("pyvenv.cfg");
}

const isCacheName = (folder: string) => CACHES.has(basename(folder)) || /(^|\/)\.husky\/_\/?$/.test(folder);

/** Whether `path` in `root` is a cache or in one. */
function inCache(root: string, path: string): boolean {
  for (; path !== "."; path = dirname(path)) {
    if (isCache(join(root, path))) return true;
  }
  return false;
}

/** The folders under `folders` with a repository or a worktree of their own, or null if there are too many to look through. */
async function repositoriesIn(root: string, folders: string[], left: number): Promise<string[] | null> {
  const found: string[] = [];
  let next = folders.filter((folder) => !isCacheName(folder) && !inCache(root, dirname(folder))).map((folder) => resolve(root, folder));
  while (next.length) {
    left -= next.length;
    if (left < 0) return null;
    const inner = await mapLimit(next, AT_ONCE, async (folder) => {
      const entries = await readdir(folder, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      });
      const names = new Set(entries.map((e) => e.name));
      // Before looking for a cache: a repository can have an environment at its top.
      if (names.has(".git")) found.push(folder);
      if (names.has("CACHEDIR.TAG")) return [];
      // Where pip puts repositories to work on (pip install -e git+…). The rest of an environment can be made again.
      if (names.has("pyvenv.cfg")) return names.has("src") ? [join(folder, "src")] : [];
      return entries.filter((e) => e.isDirectory() && e.name !== ".git").map((e) => join(folder, e.name)).filter((f) => !isCacheName(f));
    });
    next = inner.flat();
  }
  return found;
}

/** The folders with files the project tracks, of those `indexed` gave, that have a repository of their own too. */
async function repositoriesAmong(root: string, files: string[]): Promise<string[]> {
  const folders = new Set<string>();
  for (const file of files) {
    for (let folder = dirname(file.slice(2)); folder !== "." && !folders.has(folder); folder = dirname(folder)) folders.add(folder);
  }
  const has = await mapLimit([...folders], AT_ONCE, (folder) => lstat(join(root, folder, ".git")).then(() => [join(root, folder)], () => []));
  return has.flat();
}

/** Where a checkout's repository keeps its commits and branches. */
const commonDir = async (path: string) => realPath(await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));

/** Why deleting the repository or worktree in `folder`, inside `root`, would lose work. `own` is root's repository. */
async function repositoryRisk(root: string, own: string, folder: string): Promise<string | null> {
  // Something else called .git, with no commits in it.
  if (lstatSync(join(folder, ".git")).isDirectory() && !existsSync(join(folder, ".git/objects"))) return null;
  if (realPath(await git(folder, "rev-parse", "--show-toplevel")) !== folder) throw new Error("its .git leads elsewhere");
  const common = await commonDir(folder);
  if (await canRunCommands(folder, common === own)) throw new Error("its configuration can run commands or fetch");
  // Its submodules are checked like other repositories.
  const risk = (await workAtRisk(folder, { inSubmodules: false })) ?? (await markedEdit(folder, await indexed(folder))) ?? hiddenFile(folder, await ignoredEntries(folder));
  // The commits of a worktree stay with its repository, unless that's in root too. A submodule's go with the worktree it's in.
  const linked = realPath(await git(folder, "rev-parse", "--absolute-git-dir")) !== common;
  if (risk || (linked && !common.startsWith(root + sep))) return risk;
  // Where a shallow clone starts was fetched, though maybe on no branch. Tags don't say whether they were.
  const shallow = join(common, "shallow");
  const fetched = existsSync(shallow) ? readFileSync(shallow, "utf8").split("\n").filter(Boolean) : [];
  const unpushed = await gitOutput(folder, ["rev-list", "-1", "--stdin", "--exclude=refs/tags/*", "--all", "--not", "--remotes"], { input: fetched.map((sha) => `^${sha}\n`).join("") });
  return unpushed ? "it has stashed changes, or commits on no branch of a remote" : null;
}

/**
 * Whether a repository's own configuration has git run something, or fetch, when it's only looked at. It may have
 * come from anywhere. The project's (`own`) is trusted, but not what's set for one worktree: its .git may be made up.
 */
async function canRunCommands(folder: string, own: boolean): Promise<boolean> {
  // For each setting: where it's from, then its name and value on lines of their own.
  const settings = (await gitOutput(folder, ["config", "--list", "--show-scope", "-z"])).split("\0");
  return settings.some((setting, i) => {
    if (i % 2 === 0 || !(settings[i - 1] === "worktree" || (settings[i - 1] === "local" && !own))) return false;
    // Swift's package manager turns fsmonitor off in what it checks out.
    return RUNS_COMMANDS.test(setting.split("\n")[0]!) && setting !== "core.fsmonitor\nfalse";
  });
}
