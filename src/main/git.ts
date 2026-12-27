import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ChangeSection, ChangeTotals, FileChange, FileChangeStatus } from "@shared/types";
import { command, forgetCommand, gitForReading } from "./commands";
import { firstLocalFile } from "./generatedFiles";
import { readPreview } from "./localLink";
import { reviewContent, reviewPair, REVIEW_LIMIT, type ReviewSide } from "./reviewContent";
import { foldPath } from "./insideFolder";

const execFileAsync = promisify(execFile);

type GitOptions = { env?: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal; timeout?: number };

/** Runs git by its absolute path (see `command`): spawning it by name blocks the main thread for far longer. */
function run(args: string[], options: GitOptions & { cwd?: string } = {}, input?: string, git = command("git")) {
  const running = execFileAsync(git, args, options);
  if (input !== undefined) {
    running.child.stdin?.on("error", () => {}); // It exited without reading it all; its exit code says why.
    running.child.stdin?.end(input);
  }
  return running.catch((err: unknown) => {
    forgetCommand("git", err);
    throw err;
  });
}

/** Signals a detached process and everything it started, which share its process group. */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // The whole group has exited.
  }
}

/** Stops a detached process and everything it started. Anything that ignores SIGTERM gets SIGKILL, even after the process itself exits. */
export function stopGroup(child: ChildProcess): void {
  signalGroup(child, "SIGTERM");
  setTimeout(() => signalGroup(child, "SIGKILL"), 3000).unref();
}

/** Runs git in `cwd`. Pass `{ signal }` as the first argument to make it cancellable. */
export async function git(cwd: string, ...args: [GitOptions, ...string[]] | string[]): Promise<string> {
  const [options, rest] = typeof args[0] === "object" ? [args[0], args.slice(1) as string[]] : [{}, args as string[]];
  const { stdout } = await run(rest, { cwd, maxBuffer: 16 * 1024 * 1024, ...options });
  return stdout.trim();
}

/** A remote's fetch URL (with `insteadOf` rewrites applied), and gh's mark if `gh repo set-default` chose it. */
export interface Remote {
  name: string;
  url: string;
  /** `remote.<name>.gh-resolved`: "base", or the "owner/repo" gh was set to. */
  ghResolved?: string;
}

/** The repository's remotes, or none if it has none or isn't a repository. */
export async function listRemotes(repo: string): Promise<Remote[]> {
  const remotes = new Map<string, Remote>();
  try {
    // `remote -v` applies the user's url.<base>.insteadOf rewrites, as git and gh do.
    for (const line of (await git(repo, "remote", "-v")).split("\n")) {
      const m = /^(\S+)\t(\S+) \(fetch\)$/.exec(line);
      if (m) remotes.set(m[1], { name: m[1], url: m[2] });
    }
  } catch {
    return [];
  }
  const marks = await git(repo, "config", "--get-regexp", String.raw`^remote\..*\.gh-resolved$`).catch(() => ""); // Exits 1 when there are none.
  for (const line of marks.split("\n")) {
    const m = /^remote\.(.+)\.gh-resolved (.*)$/.exec(line);
    const remote = m && remotes.get(m[1]);
    if (remote) remote.ghResolved = m[2];
  }
  return [...remotes.values()];
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    return (await git(path, "rev-parse", "--is-inside-work-tree")) === "true";
  } catch {
    return false;
  }
}

/** Whether `prefix` followed by a slug makes a valid branch name. */
export async function isValidBranchPrefix(prefix: string): Promise<boolean> {
  try {
    await run(["check-ref-format", "--branch", `${prefix}thread`]);
    return true;
  } catch {
    return false;
  }
}

export async function defaultRemote(repo: string): Promise<string | null> {
  try {
    const remotes = (await git(repo, "remote")).split("\n").filter(Boolean);
    return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
  } catch {
    return null;
  }
}

/** The remote's default branch as a ref (e.g. "origin/main"), from what was last fetched. */
export async function remoteDefaultRef(repo: string, remote: string): Promise<string | null> {
  try {
    return await git(repo, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`);
  } catch {
    for (const name of ["main", "master"]) {
      try {
        await git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}`);
        return `${remote}/${name}`;
      } catch {
        // try next
      }
    }
  }
  return null;
}

/** Fetches from `remote` until `signal` aborts, which stops the ssh git started too: on a dead connection that would wait on without it. */
async function fetchRemote(repo: string, remote: string, signal: AbortSignal): Promise<void> {
  // Git's errors go to a file: they're all there when it exits, and an ssh connection kept open for later can't hold it up as it would a pipe.
  const dir = await mkdtemp(join(tmpdir(), "nimis-fetch-"));
  const errors = await open(join(dir, "stderr"), "w+").finally(() => rm(dir, { recursive: true, force: true }));
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(command("git"), ["fetch", "--quiet", remote], { cwd: repo, stdio: ["ignore", "ignore", errors.fd], detached: true });
      const stop = () => stopGroup(child);
      signal.addEventListener("abort", stop, { once: true });
      child.on("error", (err) => {
        signal.removeEventListener("abort", stop);
        forgetCommand("git", err);
        reject(err);
      });
      child.on("exit", (code) => {
        signal.removeEventListener("abort", stop);
        resolve(code);
      });
    });
    if (code === 0) return;
    if (signal.aborted) throw signal.reason;
    const { buffer, bytesRead } = await errors.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    throw Object.assign(new Error(`git fetch exited with ${code}`), { stderr: buffer.toString("utf8", 0, bytesRead) });
  } finally {
    await errors.close();
  }
}

/** How long a new thread waits for its fetch. Long enough for a big one; git itself can wait forever on a connection that died. */
const BASE_FETCH_MS = 5 * 60_000;

/**
 * The ref new worktrees should branch from: the remote default branch when there is
 * a remote (fetched first, so it is current), otherwise the local HEAD's branch.
 * `stalled` hears of a fetch given up on and the ref used without it, which can be out of date.
 */
export async function resolveBaseRef(repo: string, signal?: AbortSignal, stalled?: (remote: string, ref: string) => void, timeoutMs = BASE_FETCH_MS): Promise<string> {
  const local = () => git(repo, "rev-parse", "--abbrev-ref", "HEAD");
  const remote = await defaultRemote(repo);
  if (!remote) return local();
  const limit = AbortSignal.timeout(timeoutMs);
  let gaveUp = false;
  try {
    const either = signal ? AbortSignal.any([signal, limit]) : limit;
    await readingWorktrees(() => fetchRemote(repo, remote, either), FETCH_REPEATS);
  } catch (err) {
    if (signal?.aborted) throw err;
    gaveUp = limit.aborted;
    // Offline or no access: fall through and use whatever was fetched before.
  }
  const ref = (await remoteDefaultRef(repo, remote)) ?? (await local());
  if (gaveUp) stalled?.(remote, ref);
  return ref;
}

// Changes

/** Options every diff here passes, so the user's git config (colour, external diff tools, relative paths) can't change the output. */
const DIFF = ["diff", "--no-ext-diff", "--no-color", "--no-relative", "-M"];
/** How many untracked files a listing reads and counts, at most. */
export const MAX_UNTRACKED = 300;
/** Untracked files larger than this aren't read to count their lines. */
const MAX_COUNTED_BYTES = 1024 * 1024;
/** Diffs longer than this are cut short. */
const MAX_DIFF_CHARS = 1024 * 1024;
const TOO_LONG = "\n… (the rest of this diff is too long to show)\n";

interface OutputOptions {
  /** Nonzero exit codes that still mean success. */
  ok?: number[];
  /** Environment for git on top of nimis's own (see privateIndex). */
  env?: Record<string, string>;
  /** What to give git on stdin. */
  input?: string;
  /** Most output to keep: past it, what was read so far comes back, with `cut` set. Rejects past 64MB otherwise. */
  maxChars?: number;
}

/** Runs git and returns its output untrimmed (file names can end in spaces). Rejects on a nonzero exit unless it's in `ok`. */
export async function gitOutput(cwd: string, args: string[], options: OutputOptions = {}): Promise<string> {
  const env = options.env ? { ...process.env, ...options.env } : undefined;
  try {
    return (await run(args, { cwd, env, maxBuffer: options.maxChars ?? 64 * 1024 * 1024 }, options.input, await gitForReading())).stdout;
  } catch (err) {
    const e = err as { code?: unknown; stdout?: string };
    if (typeof e.stdout === "string" && options.maxChars && e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return e.stdout + TOO_LONG;
    if (typeof e.code === "number" && options.ok?.includes(e.code) && typeof e.stdout === "string") return e.stdout;
    throw err;
  }
}

/** What gitBounded returns: git's output and exit code, and whether a limit stopped it. */
export interface BoundedOutput {
  /** Null when git was stopped. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The output passed `maxChars` and git was stopped there; `stdout` holds what was read until then. */
  cut: boolean;
  /** Git ran past `timeoutMs` and was stopped. */
  timedOut: boolean;
}

/**
 * Runs git with a time limit and an output cap, stopping it (SIGTERM, so it cleans up its lock files)
 * at either, and resolves with whatever exit code it gave rather than rejecting. Rejects if `signal`
 * aborts it or git can't be started.
 */
export async function gitBounded(cwd: string, args: string[], options: { timeoutMs: number; maxChars: number; env?: Record<string, string>; signal?: AbortSignal; input?: string }): Promise<BoundedOutput> {
  try {
    const { stdout, stderr } = await run(args, { cwd, env: options.env && { ...process.env, ...options.env }, maxBuffer: options.maxChars, signal: options.signal, timeout: options.timeoutMs }, options.input);
    return { code: 0, stdout, stderr, cut: false, timedOut: false };
  } catch (err) {
    if (options.signal?.aborted) throw options.signal.reason;
    const e = err as { code?: unknown; killed?: boolean; stdout?: unknown; stderr?: unknown };
    if (typeof e.stdout !== "string") throw err;
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { code: null, stdout: e.stdout, stderr, cut: true, timedOut: false };
    if (e.killed) return { code: null, stdout: e.stdout, stderr, cut: false, timedOut: true };
    return { code: typeof e.code === "number" ? e.code : null, stdout: e.stdout, stderr, cut: false, timedOut: false };
  }
}

/**
 * A linked worktree's own folder in its repository's, from its .git file, which saves asking git. Null for
 * anything else, and for a link git would have to work out (a relative one, which symlinks can redirect).
 */
async function worktreeGitDir(cwd: string): Promise<string | null> {
  const link = await readFile(join(cwd, ".git"), "utf8").catch(() => "");
  const gitDir = /^gitdir: (\/[^\r\n]+)\n$/.exec(link)?.[1];
  return gitDir && !gitDir.split("/").includes("..") ? gitDir : null;
}

/** Where a linked worktree's index is; null if it isn't where it usually is. */
async function worktreeIndex(cwd: string): Promise<string | null> {
  const gitDir = await worktreeGitDir(cwd);
  return gitDir && existsSync(join(gitDir, "index")) ? join(gitDir, "index") : null;
}

/**
 * The ref of origin's default branch, as a file in `repo` names it. Null if none does, or unless `repo` is the
 * main checkout of this worktree's repository: git has to find any other kind's.
 */
async function originHead(repo: string, worktree: string): Promise<string | null> {
  const gitDir = await worktreeGitDir(worktree);
  if (!gitDir) return null;
  try {
    const common = resolve(await realpath(gitDir), (await readFile(join(gitDir, "commondir"), "utf8")).trimEnd());
    if ((await realpath(join(repo, ".git"))) !== common) return null;
    return /^ref: (refs\/[^\s~^:]+)\n$/.exec(await readFile(join(common, "refs/remotes/origin/HEAD"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Runs `use` with an environment pointing git at a copy of the checkout's index. Comparing the files on
 * disk with the index (`git diff HEAD`) refreshes the index's stat cache, writing it under index.lock, even
 * with --no-optional-locks; on the copy, the user's (and Claude's) own `git add` or `commit` can't collide.
 * `index` is where the checkout's index is, for a caller that knows.
 */
export async function privateIndex<T>(cwd: string, use: (env: Record<string, string>) => Promise<T>, index?: string): Promise<T> {
  index ??= (await worktreeIndex(cwd)) ?? (await git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  const dir = await mkdtemp(join(tmpdir(), "nimis-index-"));
  try {
    const copy = join(dir, "index");
    // git replaces the index by renaming a new one over it, so the copy is never half written. A
    // checkout with no index yet (nothing ever staged) has nothing to copy, and git takes a missing
    // index as an empty one. Any other failure mustn't pass for that.
    try {
      // The copy keeps the index's time, which git compares files' with to know which it must read again:
      // one rewritten at the same length just after it was staged looks unchanged otherwise.
      const { mtimeMs } = await stat(index);
      await copyFile(index, copy);
      await utimes(copy, Math.floor(mtimeMs) / 1000, Math.floor(mtimeMs) / 1000);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return await use({ GIT_INDEX_FILE: copy });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * What a worktree's committed changes are compared with: where its HEAD forked from the remote's
 * default branch (as last fetched; nothing is fetched here), or from the main checkout's branch when
 * the repository has no remote. Null if there's no such branch or no common commit.
 */
export async function changesBase(repo: string, worktree: string): Promise<{ ref: string; commit: string } | null> {
  // A clone's origin has this, which saves listing the remotes.
  let ref = await git(repo, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD").catch(() => null);
  if (!ref) {
    const remote = await defaultRemote(repo);
    ref = (remote && (await remoteDefaultRef(repo, remote))) || (await git(repo, "symbolic-ref", "-q", "--short", "HEAD").catch(() => null));
  }
  if (!ref) return null;
  try {
    return { ref, commit: await git(worktree, "merge-base", "HEAD", ref) };
  } catch {
    return null;
  }
}

function changeStatus(letter: string): FileChangeStatus {
  if (letter === "A" || letter === "C") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R") return "renamed";
  return "modified";
}

/** The files `git diff <range>` changes, with their line counts. A range against the files on disk needs `env` from privateIndex. */
export async function diffFiles(cwd: string, range: string[], env?: Record<string, string>): Promise<FileChange[]> {
  // One run lists each file twice: every --raw entry, then every --numstat one.
  const fields = (await gitOutput(cwd, [...DIFF, "--raw", "--no-abbrev", "--numstat", "-z", ...range, "--"], { env })).split("\0");
  const files: FileChange[] = [];
  let i = 0;
  // --raw: ":<modes and hashes> <status>", then the path, or the old and new ones for a rename or copy.
  while (fields[i]?.startsWith(":")) {
    const letter = fields[i][fields[i].lastIndexOf(" ") + 1];
    const moved = letter === "R" || letter === "C";
    files.push({ path: fields[i + (moved ? 2 : 1)], oldPath: letter === "R" ? fields[i + 1] : null, status: changeStatus(letter), added: null, removed: null });
    i += moved ? 3 : 2;
  }
  // --numstat: "added\tremoved\tpath", or for a rename or copy "added\tremoved\t" followed by the
  // old and new paths. Matched by path, in case the two lists differ.
  const byPath = new Map(files.map((f) => [f.path, f]));
  while (i < fields.length) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(fields[i]);
    if (!m) break;
    const path = m[3] === "" ? fields[i + 2] : m[3];
    i += m[3] === "" ? 3 : 1;
    const file = byPath.get(path);
    if (!file) continue;
    file.added = m[1] === "-" ? null : Number(m[1]);
    file.removed = m[2] === "-" ? null : Number(m[2]);
  }
  return files;
}

/** Lines in an untracked file, or null if it's binary or too large to read. A symlink counts as its target's path. */
async function countLines(path: string): Promise<number | null> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return (await readlink(path)) ? 1 : 0;
  if (info.size > MAX_COUNTED_BYTES) return null;
  const handle = await open(path, "r");
  try {
    const buffer = await handle.readFile();
    if (buffer.subarray(0, 8000).includes(0)) return null;
    let lines = 0;
    for (const byte of buffer) if (byte === 10) lines++;
    return buffer.length && buffer[buffer.length - 1] !== 10 ? lines + 1 : lines;
  } finally {
    await handle.close();
  }
}

/** Untracked files the repository doesn't ignore, as `git status` lists them (less nested repositories, listed as folders). */
async function untrackedPaths(cwd: string): Promise<string[]> {
  const paths = (await gitOutput(cwd, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"])).split("\0");
  return paths.filter((path) => path && !path.endsWith("/"));
}

/** The first `MAX_UNTRACKED` untracked files, with their line counts. */
async function untrackedFiles(cwd: string): Promise<{ files: FileChange[]; omitted: number }> {
  const paths = await untrackedPaths(cwd);
  const files: FileChange[] = [];
  for (const path of paths.slice(0, MAX_UNTRACKED)) {
    const lines = await countLines(join(cwd, path)).catch(() => null);
    files.push({ path, oldPath: null, status: "added", added: lines, removed: lines === null ? null : 0, untracked: true });
  }
  return { files, omitted: Math.max(paths.length - MAX_UNTRACKED, 0) };
}

/** Adds up line counts (binary files count as none), and how many distinct files changed. */
export function sumChanges(...lists: FileChange[][]): ChangeTotals {
  const paths = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const file of lists.flat()) {
    paths.add(file.path);
    added += file.added ?? 0;
    removed += file.removed ?? 0;
  }
  return { added, removed, files: paths.size };
}

/** The top folder of the checkout `path` is in; the functions below take it, since git lists paths from there. */
export function checkoutRoot(path: string): Promise<string> {
  return git(path, "rev-parse", "--show-toplevel");
}

/**
 * What a checkout (its top folder) has changed: commits since `base` (none without one), and what isn't committed:
 * tracked files that differ from HEAD (staged or not) and untracked files that aren't ignored.
 * `totals` is the net change from `base` (or from HEAD) to the files as they are now.
 */
export async function listChanges(cwd: string, base: string | null) {
  const head = base ? await git(cwd, "rev-parse", "--verify", "HEAD^{commit}") : null;
  const [committed, tracked, untracked, net] = await privateIndex(cwd, (env) =>
    Promise.all([
      base && head ? diffFiles(cwd, [base, head]) : Promise.resolve([]),
      diffFiles(cwd, [head ?? "HEAD"], env),
      untrackedFiles(cwd),
      base ? diffFiles(cwd, [base], env) : null,
    ]),
  );
  const replacements = new Set(untracked.files.map(f => f.path));
  for (const file of tracked) if (file.status === "deleted" && replacements.has(file.path)) file.separateDeletion = true;
  const uncommitted = [...tracked, ...untracked.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { head, committed, uncommitted, untrackedOmitted: untracked.omitted, totals: sumChanges(net ?? tracked, untracked.files) };
}

/**
 * Just the totals `listChanges` has for a worktree of `repo` with its `changesBase`. This runs after nearly
 * every tool call, so usually git finds the base while it diffs. Where it can't (origin's default branch
 * isn't recorded, nothing in common, or several equally good bases), `changesBase` does.
 */
export async function countChanges(repo: string, worktree: string): Promise<ChangeTotals> {
  const [net, untracked] = await privateIndex(worktree, async (env) => {
    const ref = await originHead(repo, worktree);
    const fromBase = async () => diffFiles(worktree, [(await changesBase(repo, worktree))?.commit ?? "HEAD"], env);
    return Promise.all([ref ? diffFiles(worktree, ["--merge-base", ref], env).catch(fromBase) : fromBase(), untrackedFiles(worktree)]);
  });
  return sumChanges(net, untracked.files);
}

/**
 * The file `listChanges` would list in `section` at `path` (an untracked one, or a change to a tracked
 * one), or null if it has none. Reads only that section, and doesn't count an untracked file's lines.
 */
export async function findChange(cwd: string, base: string | null, section: ChangeSection, path: string, untracked: boolean): Promise<FileChange | null> {
  if (section === "committed") return base ? ((await diffFiles(cwd, [base, "HEAD"])).find((f) => f.path === path) ?? null) : null;
  if (untracked) return (await untrackedPaths(cwd)).includes(path) ? { path, oldPath: null, status: "added", added: null, removed: null, untracked: true } : null;
  return (await privateIndex(cwd, (env) => diffFiles(cwd, ["HEAD"], env))).find((f) => f.path === path) ?? null;
}

/**
 * The unified diff of one file `listChanges` listed: in `section` "committed", from `base` to HEAD;
 * in "uncommitted", from HEAD to the file as it is now (for an untracked file, the whole file as added).
 * `to` is another commit to compare "committed" with than HEAD.
 */
export async function fileDiff(cwd: string, base: string | null, section: ChangeSection, file: FileChange, to = "HEAD"): Promise<string> {
  const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
  const maxChars = MAX_DIFF_CHARS;
  if (section === "committed") return base ? gitOutput(cwd, [...DIFF, base, to, "--", ...paths], { maxChars }) : "";
  // Exits 1 when the files differ, which they always do here.
  if (file.untracked) return gitOutput(cwd, ["diff", "--no-ext-diff", "--no-color", "--no-index", "--", "/dev/null", file.path], { ok: [1], maxChars });
  return privateIndex(cwd, (env) => gitOutput(cwd, [...DIFF, "HEAD", "--", ...paths], { env, maxChars }));
}

/** The commit a checkout is on, or null if it has none (no commits yet, or it isn't a checkout). */
export async function headCommit(cwd: string): Promise<string | null> {
  try {
    return await git(cwd, "rev-parse", "--verify", "--quiet", "HEAD^{commit}");
  } catch {
    return null;
  }
}

/** Whether the repository has this commit. */
export async function hasCommit(repo: string, commit: string): Promise<boolean> {
  try {
    await git(repo, "cat-file", "-e", `${commit}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * The path in git's error at a worktree's record that was only half there, or that was gone (or the
 * folder of them all, with the last one) by the time git had read part of it. Only the path is looked
 * for, from its first slash: git translates the words around it.
 */
const RECORD_PATH = /(?:\/.*)?(?<![\w.-])worktrees\/[^/\n]+\/(?:commondir|locked)(?![\w./-])/;
/**
 * The others, which git doesn't translate except for "fatal". The second is a fetch's, at the `HEAD` of all
 * zeros that git before 2.44 writes first.
 */
const RECORD_ERROR = /Invalid path '(.*\/)?worktrees(\/[^/]+)?':|bad object worktrees\/[^/\n]+\/HEAD$/m;

function isHalfARecord(stderr: string): boolean {
  if (RECORD_ERROR.test(stderr)) return true;
  const path = RECORD_PATH.exec(stderr)?.[0];
  // Nimis's own worktrees are in a folder called "worktrees" too, but those are folders, and records are files.
  return path !== undefined && !existsSync(`${path}/.`);
}

/** How often a fetch is repeated, at most, for a worktree's record: each contacts the remote. */
export const FETCH_REPEATS = 2;

/**
 * Runs a git command that reads every worktree's record, again if one was only half there. Git writes
 * and deletes them without a lock, so it can die at one that another git is adding or removing right
 * then, for another thread or in a session. Only for what's safe to repeat, which rejects with git's `stderr`.
 */
export async function readingWorktrees<T>(run: (again: boolean) => Promise<T>, repeats = 20): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await run(tries > 0);
    } catch (err) {
      if (tries === repeats || !isHalfARecord(String((err as { stderr?: unknown }).stderr))) throw err;
      await delay(50);
    }
  }
}

export async function addWorktree(repo: string, path: string, branch: string, baseRef: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await readingWorktrees(async (again) => {
    // Git makes the branch before the worktree, so a try that died may have left it.
    const made = again && (await git(repo, "for-each-ref", `refs/heads/${branch}`)) !== "";
    await git(repo, "worktree", "add", ...(made ? [path, branch] : ["--no-track", "-b", branch, path, baseRef]));
  });
}

/**
 * Why removing a worktree would lose work that git shows in it, or null if it wouldn't. Before removing
 * one, use removalRisk (hiddenWork.ts), which also looks for what git doesn't show. This looks for:
 * - changes to tracked files;
 * - untracked files, except those the project's own .gitignore files exclude. Files hidden only by
 *   the user's personal ignores (core.excludesFile, .git/info/exclude) or by
 *   `status.showUntrackedFiles=no` count, since `git worktree remove` would delete them;
 * - commits on a detached HEAD that no branch or tag contains (removing the worktree drops its
 *   HEAD and reflog, leaving them unreachable);
 * - a rebase, merge, cherry-pick or bisect in progress.
 * `inSubmodules`: whether to look for changes inside submodules too, which goes by their configuration.
 */
export async function workAtRisk(path: string, { inSubmodules = true } = {}): Promise<string | null> {
  // No optional locks: a refresh of the index could collide with a session's own `git add` or commit.
  if ((await git(path, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no", ...(inSubmodules ? [] : ["--ignore-submodules=dirty"]))) !== "") return "it has uncommitted changes";
  // ls-files with only the project's .gitignore files, so personal ignore rules can't hide anything.
  if (await gitOutput(path, [...OTHER_FILES, "--exclude-per-directory=.gitignore"])) {
    return "it has uncommitted changes (untracked files the project's .gitignore doesn't cover)";
  }
  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "BISECT_LOG"]) {
    if (existsSync(await git(path, "rev-parse", "--path-format=absolute", "--git-path", marker))) return "a rebase, merge or bisect is in progress in it";
  }
  const onBranch = await git(path, "symbolic-ref", "-q", "HEAD").then(
    () => true,
    () => false,
  );
  // Not just any ref: Nimis's own snapshots of turns (see turnSnapshots.ts) have HEAD as a parent, and go with the thread.
  if (!onBranch && (await git(path, "for-each-ref", "--contains", "HEAD", "--count=1", "refs/heads", "refs/tags", "refs/remotes")) === "") {
    return "it has commits on a detached HEAD that no branch contains";
  }
  return null;
}

/** Whether git still lists `path` as one of `repo`'s worktrees. */
export async function isRegisteredWorktree(repo: string, path: string): Promise<boolean> {
  const list = await readingWorktrees(() => git(repo, "worktree", "list", "--porcelain"));
  return list.split("\n").some((line) => line.startsWith("worktree ") && realPath(line.slice("worktree ".length)) === realPath(path));
}

/** `path` with symlinks resolved (git lists worktrees that way), or as given if it doesn't exist. */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * A path to compare worktrees by: its folder with symlinks resolved, as git lists worktrees, even once
 * the worktree itself, or folders it's in, are gone (when realPath can't resolve them).
 */
export function diskPathKey(path: string): string {
  const folder = dirname(path);
  return join(existsSync(folder) || folder === path ? realPath(folder) : diskPathKey(folder), basename(path));
}

/** Whether nothing is at `path`, not even a symlink to somewhere that's missing. */
function nothingAt(path: string): boolean {
  try {
    return !lstatSync(path, { throwIfNoEntry: false });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOTDIR"; // One of its folders is a file now.
  }
}

/** Whether a missing worktree may only be on a disk that isn't there right now: the folder it was in is missing too, or a symlink is in its place. */
export function maybeAway(path: string): boolean {
  return !existsSync(path) && (!existsSync(dirname(path)) || !nothingAt(path));
}

const OTHER_FILES = ["ls-files", "--others", "--directory", "--no-empty-directory", "-z"];

/** After checking for files outside project ignores, inspect everything Git would silently remove. */
export async function untrackedRemovalRisk(path: string, maxChars = 1024 * 1024): Promise<string | null> {
  // Git skips gitlinks even when there's no submodule checkout, just local files in
  // its place. An empty directory is normal after checkout without --recurse-submodules.
  const index = await gitOutput(path, ["ls-files", "--stage", "-z"]);
  for (const entry of index.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (name.includes("\uFFFD")) return "Nimis couldn't read a submodule path";
    const folder = join(path, name);
    const info = lstatSync(folder, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || (await readdir(folder)).length)) return `the submodule folder ${JSON.stringify(name)} may contain local files. Inspect it before retrying`;
  }
  const inspect = "Check git status --ignored -uall in the worktree";
  // Git can warn about a directory it couldn't read and still exit successfully.
  const result = await gitBounded(path, OTHER_FILES, { timeoutMs: 30_000, maxChars });
  if (result.cut) return "the file listing was too long to check. " + inspect;
  if (result.stderr || result.code !== 0) return "Git couldn't check every folder for untracked files";
  if (!result.stdout) return null;
  const file = await firstLocalFile(path, result.stdout.split("\0").filter(Boolean));
  if (!file) return null;
  const name = JSON.stringify(file.length > 160 ? file.slice(0, 159) + "…" : file);
  return `it has ignored or untracked files. Inspect ${name}. ${inspect}`;
}

/**
 * Removes a worktree (refusing if it has uncommitted changes) and then its branch, unless the
 * branch has commits that aren't merged anywhere or is checked out elsewhere. Resolves with whether the branch was kept.
 */
export async function removeWorktree(repo: string, path: string, branch: string | null, startedAt?: BranchStart): Promise<{ branchKept: boolean }> {
  await removeCheckout(repo, path);
  return deleteBranch(repo, branch, startedAt);
}

async function removeCheckout(repo: string, path: string): Promise<void> {
  // `git worktree remove` checks for untracked files the way `git status` lists them, so with
  // status.showUntrackedFiles=no in the user's config it would delete them. Override it.
  await readingWorktrees(async () => {
    // Check again on every attempt. Git itself silently deletes ignored files.
    if (!nothingAt(path)) {
      // Even generated-looking files must be covered by the project's own rules.
      const other = await gitBounded(path, [...OTHER_FILES, "--exclude-per-directory=.gitignore"], { timeoutMs: 30_000, maxChars: 4096 });
      if (other.stdout || other.stderr || other.code !== 0) throw new Error("The worktree wasn't removed. Check for ignored or untracked files.");
      const risk = await untrackedRemovalRisk(path);
      if (risk) throw new Error(`The worktree wasn't removed because ${risk}.`);
    }
    await git(repo, "-c", "status.showUntrackedFiles=normal", "worktree", "remove", path);
  });
}

/** For a worktree whose folder is already gone: forgets it and deletes its branch as `removeWorktree` would. */
export async function forgetMissingWorktree(repo: string, path: string, branch: string | null, startedAt?: BranchStart): Promise<{ branchKept: boolean }> {
  const key = diskPathKey(path);
  await forgetWorktrees(repo, (await listWorktrees(repo)).flatMap((w) => (diskPathKey(w.path) === key ? [w.path] : [])));
  return deleteBranch(repo, branch, startedAt);
}

/** One of a repository's worktrees, as `git worktree list` gives it. */
export interface WorktreeEntry {
  path: string;
  /** The branch it has checked out, or null when detached. */
  branch: string | null;
  /** Its folder is gone: `git worktree prune` would forget it. */
  prunable: boolean;
  /** Locked with `git worktree lock`: git won't remove or prune it. */
  locked: boolean;
}

/** `repo`'s worktrees, the main checkout first. */
export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const list = await readingWorktrees(() => git(repo, "worktree", "list", "--porcelain"));
  const worktrees: WorktreeEntry[] = [];
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) {
      worktrees.push({ path: line.slice("worktree ".length), branch: null, prunable: false, locked: false });
      continue;
    }
    const last = worktrees.at(-1);
    if (!last) continue;
    if (line.startsWith("branch refs/heads/")) last.branch = line.slice("branch refs/heads/".length);
    else if (line === "prunable" || line.startsWith("prunable ")) last.prunable = true;
    else if (line === "locked" || line.startsWith("locked ")) last.locked = true;
  }
  return worktrees;
}

/**
 * Forgets these worktrees (by their paths as git lists them), if their folders are gone and they aren't
 * locked. Touches no branch or file. Others whose folders are missing are left: those may only be on a
 * disk that isn't there right now, and couldn't be used again once forgotten.
 */
export async function forgetWorktrees(repo: string, paths: string[]): Promise<void> {
  const missing = async () => (await listWorktrees(repo)).filter((w) => !w.locked && (w.prunable || !existsSync(w.path)));
  const asked = (await missing()).filter((w) => paths.includes(w.path));
  // Git takes one missing worktree at a time, unless something is in its place. Then only a prune forgets it.
  for (const { path } of asked) if (nothingAt(path)) await removeCheckout(repo, path);
  if (asked.every((w) => nothingAt(w.path))) return;
  if ((await missing()).every((w) => paths.includes(w.path))) await git(repo, "worktree", "prune");
}

/**
 * How many commits a checkout's HEAD has that no remote-tracking branch contains, or null when the
 * repository has no remote, or none of its branches have been fetched.
 */
export async function unpushedCommits(path: string): Promise<number | null> {
  // Without any remote branch fetched, every commit would count: there's nothing to compare with.
  if (!(await defaultRemote(path)) || !(await git(path, "for-each-ref", "--count=1", "refs/remotes/"))) return null;
  return Number(await git(path, "rev-list", "--count", "HEAD", "--not", "--remotes"));
}

/** `repo`'s local branches. */
export async function listBranches(repo: string): Promise<string[]> {
  // The full name, since :short can come out as "heads/<name>" when a tag has the same name.
  const refs = (await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads/")).split("\n");
  return refs.filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice("refs/heads/".length));
}

/** `repo`'s remote-tracking branches, less the remote's name: "nimis/x" for refs/remotes/origin/nimis/x. */
export async function listRemoteBranches(repo: string): Promise<string[]> {
  const refs = (await git(repo, "for-each-ref", "--format=%(refname)", "refs/remotes/")).split("\n");
  return refs.flatMap((ref) => {
    const name = ref.slice("refs/remotes/".length);
    const slash = name.indexOf("/");
    return ref.startsWith("refs/remotes/") && slash > 0 && name !== `${name.slice(0, slash)}/HEAD` ? [name.slice(slash + 1)] : [];
  });
}

/**
 * Where a branch was created, when that isn't from the default branch (a fork's starts where its
 * original was). A branch still at `commit` has nothing of its own. One made just now (by a setup cut
 * short) is deleted then; any other only if another branch has that commit too, since it may be the
 * last one holding it (the original's branch was deleted, say).
 */
export interface BranchStart {
  commit: string;
  justMade?: boolean;
}

/**
 * Where a branch's commits count as merged: the branch the main checkout is on and the remote's default
 * branch, null without one. Not a detached HEAD, which holds commits only until the next checkout.
 */
async function mergeTargets(repo: string): Promise<{ main: string | null; remote: string | null }> {
  const main = await git(repo, "symbolic-ref", "-q", "HEAD").catch(() => null);
  const remote = await defaultRemote(repo);
  return { main, remote: remote && (await remoteDefaultRef(repo, remote)) };
}

/** A previous prune can leave only a last-known name. Check for unmerged work without deleting anything. */
export async function hasUnmergedBranch(repo: string, branch: string): Promise<boolean> {
  const { main, remote } = await mergeTargets(repo);
  try {
    return !!(await git(repo, "rev-list", "-1", `refs/heads/${branch}`, "--not", ...[main, remote].filter((ref) => ref !== null)));
  } catch {
    return false; // The branch may already be gone.
  }
}

/**
 * Whether a worktree has the branch checked out, in any case: on a case-insensitive filesystem "Foo" and
 * "foo" are one branch, but git only compares the names as written. True if git can't tell.
 */
async function checkedOutSomewhere(repo: string, branch: string): Promise<boolean> {
  const worktrees = await listWorktrees(repo).catch(() => null);
  return !worktrees || worktrees.some((w) => w.branch !== null && foldPath(w.branch) === foldPath(branch));
}

/**
 * Deletes a worktree's branch unless it has commits that aren't merged anywhere (see BranchStart for
 * `startedAt`), or a worktree has it checked out.
 */
export async function deleteBranch(repo: string, branch: string | null, startedAt?: BranchStart): Promise<{ branchKept: boolean }> {
  if (!branch) return { branchKept: false };
  if (await checkedOutSomewhere(repo, branch)) return { branchKept: true };
  const remove = (flag: "-d" | "-D") => readingWorktrees(() => git(repo, "branch", flag, branch));
  const { main, remote } = await mergeTargets(repo);
  // A switched branch may track its own pushed tip. Git's -d alone would then delete it even if it hasn't
  // been merged. Worktree branches have no upstream, so -d compares with the main checkout, whose branch is
  // often behind the remote's: a branch that's all on that one is just as safe to delete.
  for (const [ref, flag] of [[main, "-d"], [remote, "-D"]] as const) {
    if (!ref) continue;
    try {
      await git(repo, "merge-base", "--is-ancestor", `refs/heads/${branch}`, ref);
      await remove(flag);
      return { branchKept: false };
    } catch {
      // Has commits that aren't there, or git won't delete it.
    }
  }
  if (startedAt && (await unused(repo, branch, startedAt)) && (await remove("-D").then(() => true, () => false))) return { branchKept: false };
  try {
    await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return { branchKept: true };
  } catch {
    return { branchKept: false }; // Already gone.
  }
}

/** Whether `branch` is still where it started, and so can go (see BranchStart). */
async function unused(repo: string, branch: string, { commit, justMade }: BranchStart): Promise<boolean> {
  try {
    if ((await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`)) !== commit) return false;
    if (justMade) return true;
    const holders = await git(repo, "for-each-ref", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/remotes");
    // On a case-insensitive filesystem git can list the branch itself in another case.
    return holders.split("\n").some((ref) => ref && foldPath(ref) !== foldPath(`refs/heads/${branch}`));
  } catch {
    return false;
  }
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "thread";
}

/** Words a branch name can do without: "fix the flaky test" names a branch as well as "fix-flaky-test". */
const FILLER_WORDS = new Set(
  "a an the to and or of for in on at by with from into it its is are be this that these those please can could would you i im ive id we me my our us let lets want need should".split(" "),
);

/**
 * A slug of whole words, for branch and worktree names: at most `maxWords` words and `maxChars`
 * characters, never cutting a word in half (unless the first word alone is too long). With
 * `dropFiller`, words like "the" and "to" are left out, unless nothing else is left.
 */
export function wordSlug(text: string, { maxWords = Infinity, maxChars = 30, dropFiller = false } = {}): string {
  // "Let's" is one word, "lets", not "let" and "s".
  const all = slugify(text.replace(/['’]/g, ""), Infinity).split("-");
  const kept = dropFiller ? all.filter((w) => !FILLER_WORDS.has(w)) : all;
  const words = kept.length ? kept : all;
  let slug = words[0].slice(0, maxChars);
  for (const word of words.slice(1, maxWords)) {
    if (slug.length + 1 + word.length > maxChars) break;
    slug += `-${word}`;
  }
  return slug || "thread";
}

/** How long to wait for a command's output after it exits, before giving up on the pipes. */
export const OUTPUT_GRACE_MS = 1000;

/**
 * Runs a project's setup script in a new worktree, streaming its output. Resolves with the exit
 * code once the script exits, even if it left a background process (a dev server, a watcher)
 * holding its output open.
 */
export function runSetupScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
  onOutput: (stream: "stdout" | "stderr" | "info", text: string) => void,
  signal?: AbortSignal,
  /** Kills the script and everything it started at once (SIGKILL), even mid-cancel; for quitting. */
  killSignal?: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || "/bin/sh";
    // detached: the script gets its own process group, so cancelling kills what it started too.
    const child = spawn(shell, ["-lc", script], { cwd, env: { ...process.env, ...env }, detached: true });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      killSignal?.removeEventListener("abort", killNow);
      finish();
    };
    // Cancelling settles once the script has exited, so the caller can then remove its worktree.
    const cancel = () => stopGroup(child);
    signal?.addEventListener("abort", cancel, { once: true });
    const killNow = () => signalGroup(child, "SIGKILL");
    killSignal?.addEventListener("abort", killNow, { once: true });
    child.stdout.on("data", (d: Buffer) => onOutput("stdout", d.toString()));
    child.stderr.on("data", (d: Buffer) => onOutput("stderr", d.toString()));
    child.on("error", (err) => settle(() => reject(err)));
    child.on("exit", (code) => {
      if (signal?.aborted || killSignal?.aborted) {
        settle(() => reject(new Error("Setup was cancelled.")));
        return;
      }
      // Output usually finishes within moments of exit; if a background process still holds the
      // pipes after the grace period, stop reading them rather than wait for it.
      const grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(() => {
          onOutput("info", "The setup script left processes running in the background.");
          resolve(code ?? 1);
        });
      }, OUTPUT_GRACE_MS);
      grace.unref();
      child.once("close", () => {
        clearTimeout(grace);
        settle(() => resolve(code ?? 1));
      });
    });
  });
}

/** A disposable, unpublished worktree. Only accept an exact default tip and a single
 * unambiguous origin. Unlike cleanup, missing refs and offline checks must fail closed. */
export async function unchangedWorker(repo: string, path: string, branch: string, commit: string): Promise<boolean> {
  if (!await isRegisteredWorktree(repo, path) || realPath(await checkoutRoot(path)) !== realPath(path)) return false;
  const ref = `refs/heads/${branch}`;
  const remotes = await git(repo, "remote");
  if (!remotes) {
    if (await git(repo, "symbolic-ref", "HEAD") !== "refs/heads/main" || await headCommit(repo) !== commit) return false;
  } else {
    if (remotes !== "origin") return false;
    const url = await git(repo, "remote", "get-url", "--all", "origin");
    if (!url || url.includes("\n") || url !== await git(repo, "remote", "get-url", "--push", "--all", "origin")) return false;
    const refs = await git(repo, { signal: AbortSignal.timeout(10000) }, "-c", "credential.interactive=false", "ls-remote", "origin", "HEAD", ref);
    if (refs !== `${commit}\tHEAD`) return false;
  }
  if (await workAtRisk(path)) return false;
  // Ordinary status can hide assume-unchanged and skip-worktree entries.
  // Require normal cached entries and no ignored files, even build products.
  if ((await git(path, "ls-files", "-v")).split("\n").some(line => !line.startsWith("H "))) return false;
  const status = await git(path, "--no-optional-locks", "status", "--porcelain=v2", "--branch",
    "--ignore-submodules=none", "--untracked-files=normal", "--ignored");
  return status === `# branch.oid ${commit}\n# branch.head ${branch}`;
}

// Pin both ends before reading blobs. A later checkout can't mix revisions within a file.
export async function reviewHistory(cwd: string, base: string) {
  const log = await gitOutput(cwd, ["log", "--no-show-signature", "--format=%H %s", base + "..HEAD", "--"]);
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ sha: line.split(" ")[0], title: line.slice(line.indexOf(" ") + 1) }));
}

export async function commitChanges(cwd: string, sha: string) {
  return diffFiles(cwd, [sha + "^", sha]);
}

interface ReviewEntry {
  path: string;
  untracked: boolean;
  oldMode: string;
  mode: string;
  oldId: string;
  id: string;
}

/** Validate a batch of paths against one comparison. Raw records carry modes
 * alongside blob IDs, including gitlinks, which aren't blobs. */
export async function reviewEntries(cwd: string, from: string, to?: string): Promise<ReviewEntry[]> {
  const args = [...DIFF, "--raw", "--no-abbrev", "-z", from, ...(to ? [to] : []), "--"];
  const raw = to ? await gitOutput(cwd, args) : await privateIndex(cwd, (env) => gitOutput(cwd, args, { env }));
  const fields = raw.split("\0");
  const entries: ReviewEntry[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const [oldMode, mode, oldId, id, status] = fields[i++].slice(1).split(" ");
    if (!status) throw Error("Cannot read Git change metadata.");
    if (/^[RC]/.test(status)) i++;
    entries.push({ path: fields[i++], oldMode, mode, oldId, id, untracked: false });
  }
  if (!to)
    for (const path of (await untrackedPaths(cwd)).slice(0, MAX_UNTRACKED)) {
      entries.push({ path, untracked: true, oldMode: "000000", mode: "100644", oldId: "", id: "" });
    }
  return entries;
}

export async function readReview(cwd: string, file: ReviewEntry) {
  const blob = async (mode: string, id: string): Promise<ReviewSide> => {
    if (mode === "000000") return { mode, text: "" };
    if (mode === "160000") return { mode, text: "Subproject commit " + id + "\n" };
    try {
      const { stdout } = await execFileAsync(await gitForReading(), ["cat-file", "blob", id], {
        cwd, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
      });
      return reviewContent(mode, stdout);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw REVIEW_LIMIT;
      throw error;
    }
  };
  return reviewPair(blob(file.oldMode, file.oldId), readAfter());

  async function readAfter(): Promise<ReviewSide> {
    let mode = file.mode;
    if (mode === "000000" || (file.id && !/^0+$/.test(file.id))) return blob(mode, file.id);

    // A zero object ID means Git compared the working copy, not the staged blob.
    const full = join(realpathSync(cwd), file.path);
    if (realpathSync(dirname(full)) !== dirname(full)) throw Error("The file's folder changed.");
    const info = await lstat(full);
    if (info.isSymbolicLink()) return { mode: "120000", text: await readlink(full) };
    if (mode === "160000" && info.isDirectory()) {
      const head = await headCommit(full);
      if (!head || realpathSync(await checkoutRoot(full)) !== full) throw Error("Submodule not checked out.");
      return blob(mode, head);
    }
    if (!info.isFile()) throw Error("Not a regular file.");
    if (info.size > 64 * 1024 * 1024) throw REVIEW_LIMIT;
    if (file.untracked && info.mode & 0o100) mode = "100755";
    const bytes = await readPreview(full, () => info.size, (opened) => {
      if (!opened.isFile() || opened.size !== info.size || opened.dev !== info.dev || opened.ino !== info.ino || realpathSync(full) !== full)
        throw Error("The file changed while opening it.");
    });
    if (bytes.length !== info.size) throw Error("The file changed while reading it.");
    const after = reviewContent(mode, bytes);
    // Compare in repository line endings for text checkouts converted by Git.
    if (after.text.includes("\r\n")) {
      const eol = await gitOutput(cwd, ["--literal-pathspecs", "ls-files", "--eol", "--cached", "--others", "--exclude-standard", "--", file.path]);
      const attr = eol.split("\t")[0].split("attr/")[1]?.trim();
      if (
        attr?.startsWith("text") ||
        (!attr && /^(true|input)$/.test((await gitOutput(cwd, ["config", "--get", "core.autocrlf"], { ok: [1] })).trim()))
      )
        after.text = after.text.replace(/\r\n/g, "\n");
    }
    return after;
  }
}
