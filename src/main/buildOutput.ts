// Clearing what builds leave in threads' worktrees, while the worktree, its branch and changes stay.
//
// Only what Cargo and rustc made is deleted, going by names only they use at every level (see
// findProfiles and madeByBuild), never by git ignoring it: ignored folders also hold reports and design files.
//
// The folders are first moved aside, in one step with the last check that the thread is idle, and
// deleted from there. So a turn that starts midway finds a target folder that was never half deleted,
// and Cargo builds into it anew. If something turns out to be using them, they're moved back. They wait
// in the profile's own folder, so whatever hides that from git hides them too, and one left by a quit
// goes through the same steps the next time.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { existsSync, lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { promisify } from "node:util";
import type { BuildOutputThread, Thread, WorktreeSize } from "@shared/types";
import { runDu } from "./disk";
import { git, realPath } from "./git";
import { foldPath, insideFolder } from "./insideFolder";
import { type FileUser, fileUsers } from "./openFiles";
import { SizeCache, storageSize } from "./storage";

const run = promisify(execFile);

/** What a profile's folder holds that Cargo makes again on the next build. */
const WORK_FOLDERS = ["deps", "build", "incremental", ".fingerprint"];
/** Every cache folder's tag starts with this (https://bford.info/cachedir/), and Cargo's says who made it. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const CARGO_TAG = "created by cargo";
/** Folders Cargo makes for others to write in, or whose contents are worth keeping. */
const KEPT_FOLDERS = new Set(["tmp", "doc", "package"]);
const ASIDE = /^\.nimis-clearing-[0-9a-f]{12}$/;
/** How deep in a worktree target folders are looked for: app/src-tauri/target, say. */
const TARGET_DEPTH = 3;
/** How deep in a target folder profiles are: debug, or <triple>/debug. */
const PROFILE_DEPTH = 3;
const HOUR_MS = 3_600_000;
/** How long until automatic clearing tries a thread again. */
const RETRY_MS = HOUR_MS;

/** What clearing needs of the backend. */
export interface BuildOutputHost {
  /** The threads on this computer with a worktree that no other thread or project uses, private ones left out. */
  threads(): Thread[];
  /** Why the thread's worktree can't be touched now (it's working, say), or null. */
  blocked(thread: Thread): string | null;
  /** The processes of the thread's own session, which waits in the worktree between turns. */
  session(threadId: string): Promise<Set<number>>;
  clearAfterHours(): number | null;
  now(): number;
  /** The thread's build output was deleted. */
  cleared(thread: Thread): void;
}

/** A profile's folder in a target folder, such as target/debug. */
interface Profile {
  path: string;
  /** Its work folders, and what tells each from another that takes its place. */
  work: { name: string; id: string }[];
  /** Folders an earlier clearing moved work folders to, and didn't get to delete. */
  leftovers: string[];
  /** Its own files, such as finished programs. They're kept, and share disk space with `work` through hard links. */
  kept: string[];
}

/** One of Cargo's target folders with something to delete. */
export interface CargoTarget {
  path: string;
  profiles: Profile[];
  /** When something was last built in it, or 0 if there are only leftovers. */
  builtAt: number;
}

/** Clearing was refused, for a reason to show the user. Nothing was deleted. */
class Refused extends Error {}

/** When the thread last did anything, or was changed. */
const idleSince = (thread: Thread) => Math.max(thread.activityAt ?? 0, thread.updatedAt, thread.createdAt);

export class BuildOutput {
  private sizes: SizeCache;
  /** The latest clearing asked for: they run one at a time. */
  private last: Promise<unknown> = Promise.resolve();
  private active: { threadId: string; done: Promise<unknown> } | null = null;
  private tried = new Map<string, number>();

  constructor(
    private host: BuildOutputHost,
    private users: () => Promise<FileUser[]> = () => fileUsers(),
  ) {
    this.sizes = new SizeCache(() => host.now());
  }

  /** Each thread's build output, as far as it's been measured. Asking measures what's missing, in the background. */
  report(refresh = false): BuildOutputThread[] {
    const threads = this.host.threads();
    this.sizes.retain(new Set(threads.map((t) => t.worktreePath!)));
    return threads.map((t) => ({
      threadId: t.id,
      size: storageSize(this.sizes.get(t.worktreePath!, () => measure(t.worktreePath!), { refresh })),
      blocked: this.host.blocked(t),
      idleSince: idleSince(t),
    }));
  }

  /** Deletes the thread's build output. Rejects, saying why, if it can't be now. `automatic`: only if it's been idle for as long as the setting says. */
  clear(threadId: string, automatic = false): Promise<{ freedBytes: number }> {
    const job = this.last.then(() => {
      const done = this.clearNow(threadId, automatic);
      this.active = { threadId, done: done.catch(() => {}) };
      return done.finally(() => (this.active = null));
    });
    this.last = job.catch(() => {});
    return job;
  }

  /** Clears the threads that have been idle long enough, one after another. Never rejects. */
  async sweep(): Promise<void> {
    for (const thread of this.host.threads()) {
      const { id } = thread;
      const tried = this.tried.get(id);
      if ((tried !== undefined && this.host.now() - tried < RETRY_MS) || !this.due(thread) || this.host.blocked(thread)) continue;
      this.tried.set(id, this.host.now());
      try {
        const { freedBytes } = await this.clear(id, true);
        if (freedBytes) console.log(`[nimis] Cleared ${Math.round(freedBytes / 1024 ** 2)} MB of build output from idle thread ${id}.`);
      } catch (err) {
        if (!(err instanceof Refused)) console.warn(`[nimis] Couldn't clear build output from thread ${id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Resolves once nothing in the thread's worktree is being deleted. */
  async settled(threadId: string): Promise<void> {
    if (this.active?.threadId === threadId) await this.active.done;
  }

  private due(thread: Thread, builtAt = 0): boolean {
    const hours = this.host.clearAfterHours();
    return hours !== null && this.host.now() - Math.max(idleSince(thread), builtAt) >= hours * HOUR_MS;
  }

  /** The thread and its worktree's folder, if that may be cleared at this moment. `builtAt`: when its newest build was, for automatic clearing. */
  private ready(threadId: string, automatic: boolean, builtAt = 0): { thread: Thread; root: string } {
    const thread = this.host.threads().find((t) => t.id === threadId);
    if (!thread) throw new Refused("This thread has no worktree of its own on this computer.");
    const blocked = this.host.blocked(thread);
    if (blocked) throw new Refused(blocked);
    if (automatic && !this.due(thread, builtAt)) throw new Refused("It was used too recently.");
    const root = realPath(thread.worktreePath!);
    // A linked worktree's .git is a file. A project's own checkout is never touched.
    if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile()) throw new Refused("Its worktree's folder is missing.");
    return { thread, root };
  }

  private async clearNow(threadId: string, automatic: boolean): Promise<{ freedBytes: number }> {
    const { thread, root } = this.ready(threadId, automatic);
    const targets = await findTargets(root);
    if (!targets.length) return { freedBytes: 0 };
    const profiles = targets.flatMap((t) => t.profiles);
    const paths = targets.map((t) => t.path);
    await refuseIfTracked(root, paths);
    const refuseIfUsed = async () => {
      const [users, session] = await Promise.all([this.users(), this.host.session(threadId)]);
      const user = users.find((u) => uses(u, root, paths, session));
      if (user) throw new Refused(`${user.command} is using its folder.`);
    };
    await refuseIfUsed();

    // From here until everything is moved nothing awaits, so no turn can start in between.
    const current = this.ready(threadId, automatic, Math.max(...targets.map((t) => t.builtAt)));
    if (current.root !== root || profiles.some((p) => p.work.some(({ name, id }) => identity(join(p.path, name)) !== id))) {
      throw new Refused("Its build output changed while it was being checked. Try again.");
    }
    const aside = moveAside(profiles);
    try {
      // Something may have started since the check.
      await refuseIfUsed();
    } catch (err) {
      putBack(aside);
      throw err;
    }
    const folders = [...aside, ...profiles.flatMap((p) => p.leftovers.map((folder) => ({ profile: p.path, folder })))];
    let freedBytes = 0;
    try {
      const doomed: string[] = [];
      for (const { profile, folder } of folders) doomed.push(...(await keepOthers(profile, folder)));
      freedBytes = await sizeOf(doomed, profiles.flatMap((p) => p.kept)).catch(() => 0);
      // `rm` doesn't follow symlinks, and with these flags it doesn't enter another disk mounted inside either.
      for (const path of doomed) await run("/bin/rm", process.platform === "darwin" ? ["-rfx", path] : ["-rf", "--one-file-system", path], { maxBuffer: 64 * 1024 * 1024 });
      for (const { folder } of folders) if (!(await readdir(folder)).length) rmdirSync(folder);
    } catch (err) {
      console.warn(`[nimis] Couldn't delete all build output of thread ${threadId}: ${err instanceof Error ? err.message : err}`);
      throw new Error("Some build output couldn't be deleted. Clearing it again tries the rest.");
    } finally {
      this.sizes.forget(thread.worktreePath!);
      this.host.cleared(thread);
    }
    return { freedBytes };
  }
}

const isFolder = (path: string) => identity(path) !== "";

/** What tells a folder from another that takes its place, or "" if it isn't a real folder. */
function identity(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : "";
}

/** The real folders in one: symlinks aren't, and neither are other checkouts, such as a worktree made inside this one. */
async function foldersIn(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && e.name !== ".git" && !existsSync(join(path, e.name, ".git"))).map((e) => join(path, e.name));
}

async function taggedByCargo(target: string): Promise<boolean> {
  const tag = join(target, "CACHEDIR.TAG");
  if (!lstatSync(tag, { throwIfNoEntry: false })?.isFile()) return false;
  const text = await readFile(tag, "utf8");
  return text.startsWith(CACHE_TAG) && text.includes(CARGO_TAG);
}

/** Cargo's target folders in a worktree that have something to delete. `root` has its symlinks resolved. */
export async function findTargets(root: string): Promise<CargoTarget[]> {
  const { dev } = lstatSync(root);
  const found: CargoTarget[] = [];
  const look = async (folder: string, depth: number): Promise<void> => {
    for (const path of await foldersIn(folder)) {
      if (basename(path) === "target") {
        // Not one on another disk that's mounted there.
        if (lstatSync(path).dev !== dev || !(await taggedByCargo(path))) continue;
        const target: CargoTarget = { path, profiles: [], builtAt: 0 };
        await findProfiles(path, target, 1);
        if (target.profiles.length) found.push(target);
      } else if (depth < TARGET_DEPTH && basename(path) !== "node_modules") await look(path, depth + 1);
    }
  };
  await look(root, 1);
  return found;
}

/** Adds the profiles under `folder` to `target`. `.fingerprint` and `deps` together mark one. */
async function findProfiles(folder: string, target: CargoTarget, depth: number): Promise<void> {
  for (const path of await foldersIn(folder)) {
    const name = basename(path);
    if ((depth === 1 && KEPT_FOLDERS.has(name)) || (name === "target" && !(await taggedByCargo(path)))) continue;
    const inside = await foldersIn(path);
    const leftovers = inside.filter((p) => ASIDE.test(basename(p)));
    const isProfile = isFolder(join(path, ".fingerprint")) && isFolder(join(path, "deps"));
    if (isProfile || leftovers.length) {
      const work = isProfile ? WORK_FOLDERS.map((name) => ({ name, id: identity(join(path, name)) })).filter((w) => w.id) : [];
      const kept = (await readdir(path, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(path, e.name));
      target.profiles.push({ path, work, leftovers, kept });
      if (isProfile) target.builtAt = Math.max(target.builtAt, ...[path, ...work.map((w) => join(path, w.name))].map((p) => lstatSync(p).mtimeMs));
    } else if (depth < PROFILE_DEPTH) await findProfiles(path, target, depth + 1);
  }
}

/**
 * Whether Cargo or rustc made an entry of a work folder, by the hash in its name. Tests write next to
 * their own program, which is in `deps`, so anything else there is someone's file. That includes
 * libraries without a hash, which a finished program may load.
 */
async function madeByBuild(folder: string, entry: Dirent): Promise<boolean> {
  const { name } = entry;
  const hashed = /-[0-9a-f]{16}(\.|$)/.test(name);
  switch (basename(folder)) {
    case "deps":
      if (entry.isDirectory()) return (hashed && name.endsWith(".dSYM")) || /^(rustc|rmeta)[A-Za-z0-9]{6}$/.test(name);
      return hashed || /\.rcgu\.(o|dwo)$/.test(name);
    case "incremental":
      // Its sessions: s-<time>-<random>-<hash>, and their lock files.
      return entry.isDirectory() && (await readdir(join(folder, name))).every((n) => n.startsWith("s-"));
    default:
      return entry.isDirectory() && hashed;
  }
}

/** Refuses if git tracks anything in the target folders, however its case or accents are written in the index. */
async function refuseIfTracked(root: string, targets: string[]): Promise<void> {
  const tracked = (await git(root, { maxBuffer: 512 * 1024 * 1024 }, "ls-files", "-z", "--cached")).split("\0").map(foldPath);
  for (const target of targets) {
    const rel = relative(root, target);
    if (tracked.some((path) => path.startsWith(`${foldPath(rel)}/`))) throw new Refused(`Git tracks files in ${rel}, so it was left alone.`);
  }
}

/**
 * Whether a process is a reason to leave the worktree alone: it has something open, runs from or works
 * in a target folder, or anywhere in the worktree unless it's the thread's own waiting session.
 */
function uses(user: FileUser, root: string, targets: string[], session: Set<number>): boolean {
  // What Nimis itself runs to measure folders and count changes only reads, and copes with files going.
  if (user.pid === process.pid || (user.ppid === process.pid && ["du", "git"].includes(user.command))) return false;
  return user.paths.some((path) => (session.has(user.pid) ? targets : [root]).some((folder) => insideFolder(path, folder)));
}

/** Work folders moved out of a profile's folder, to `folder` in it. */
interface Aside {
  profile: string;
  folder: string;
}

function moveAside(profiles: Profile[]): Aside[] {
  const aside: Aside[] = [];
  try {
    for (const { path, work } of profiles) {
      if (!work.length) continue;
      const folder = join(path, `.nimis-clearing-${randomBytes(6).toString("hex")}`);
      mkdirSync(folder);
      aside.push({ profile: path, folder });
      for (const { name } of work) renameSync(join(path, name), join(folder, name));
    }
  } catch (err) {
    putBack(aside);
    throw err;
  }
  return aside;
}

/** Undoes moveAside. A profile that a new build has already started on stays aside, for the next clearing. */
function putBack(aside: Aside[]): void {
  for (const { profile, folder } of aside) {
    const moved = WORK_FOLDERS.filter((name) => isFolder(join(folder, name)));
    if (moved.some((name) => existsSync(join(profile, name)))) continue;
    try {
      for (const name of moved) renameSync(join(folder, name), join(profile, name));
      rmdirSync(folder);
    } catch (err) {
      console.warn(`[nimis] Couldn't move build output back from ${folder}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/** Moves what the build didn't make back to where it was, and returns the folders that can then be deleted. */
async function keepOthers(profile: string, folder: string): Promise<string[]> {
  const rest: string[] = [];
  for (const name of WORK_FOLDERS) {
    const from = join(folder, name);
    if (!isFolder(from)) continue;
    let left = false;
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (await madeByBuild(from, entry)) continue;
      const to = join(profile, name, entry.name);
      mkdirSync(join(profile, name), { recursive: true });
      // A new build, or someone, has put another there: keep both.
      if (lstatSync(to, { throwIfNoEntry: false })) left = true;
      else renameSync(join(from, entry.name), to);
    }
    if (!left) rest.push(from);
  }
  return rest;
}

/** How much deleting `folders` frees. `du` counts a file with several hard links once, so `kept` goes first. */
async function sizeOf(folders: string[], kept: string[]): Promise<number> {
  if (!folders.length) return 0;
  const wanted = new Set(folders);
  const lines = (await runDu(["-sk", ...kept, ...folders])).split("\n").map((line) => line.split("\t"));
  return lines.reduce((n, [kib, path]) => n + (wanted.has(path!) ? Number(kib) * 1024 : 0), 0);
}

/** How much there is to clear in a worktree. */
async function measure(worktree: string): Promise<WorktreeSize> {
  let bytes = 0;
  if (existsSync(join(worktree, ".git"))) {
    for (const { profiles } of await findTargets(realPath(worktree))) {
      bytes += await sizeOf(profiles.flatMap((p) => [...p.work.map((w) => join(p.path, w.name)), ...p.leftovers]), profiles.flatMap((p) => p.kept));
    }
  }
  return { bytes, buildBytes: bytes };
}
