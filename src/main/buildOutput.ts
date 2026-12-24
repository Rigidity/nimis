// Clearing what builds leave in threads' worktrees, while the worktree, its branch and changes stay.
//
// Only Cargo's work folders are ever deleted, and only when both the folder and what's in it say Cargo
// made them (see findTargets): a real `target` folder with the CACHEDIR.TAG Cargo writes, and in it the
// `.fingerprint`, `deps`, `build` and `incremental` of each profile. Being ignored by git says nothing,
// since ignored folders also hold reports and design files. Everything else in `target` is kept: the
// finished programs (so a build can still be launched), docs, packages, `tmp` (tests write what they
// like there), and any screenshots or logs.
//
// The folders are first moved aside inside `target`, in one step with the last check that the thread is
// idle, and deleted from there. So a turn that starts midway finds a target folder that was never half
// deleted, and Cargo builds into it anew. If something turns out to be using them, they're moved back.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { BuildOutputThread, Thread, WorktreeSize } from "@shared/types";
import { git, realPath } from "./git";
import { insideFolder } from "./insideFolder";
import { type FileUser, fileUsers } from "./openFiles";
import { SizeCache, storageSize } from "./storage";

const run = promisify(execFile);

/** What a profile's folder holds that Cargo makes again on the next build. `.fingerprint` and `deps` also mark it as one. */
const WORK_FOLDERS = ["deps", "build", "incremental", ".fingerprint"];
/** Every cache folder's tag starts with this (https://bford.info/cachedir/), and Cargo's says who made it. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const CARGO_TAG = "created by cargo";
/** What's being deleted waits here, in its target folder. One left by a quit is deleted the next time. */
const ASIDE = /^\.nimis-clearing-[0-9a-f]{12}$/;
/** How deep in a worktree target folders are looked for: app/src-tauri/target, say. */
const TARGET_DEPTH = 3;
/** How deep in a target folder profiles are: <triple>/debug, or package/<name>/target/debug. */
const PROFILE_DEPTH = 4;
/** What Nimis runs to measure folders and count changes. It only reads, and copes with files going. */
const READERS = new Set(["du", "git"]);
/** How long until automatic clearing tries a thread again. */
const RETRY_MS = 60 * 60_000;
const HOUR_MS = 3_600_000;

/** What clearing needs of the backend. */
export interface BuildOutputHost {
  /** The threads on this computer with a worktree that no other thread or project uses, private ones left out. */
  threads(): Thread[];
  /** Why the thread's worktree can't be touched now (it's working, say), or null. */
  blocked(thread: Thread): string | null;
  /** Settings.clearBuildAfterHours. */
  clearAfterHours(): number | null;
  now(): number;
  /** The thread's build output was deleted. */
  cleared(thread: Thread): void;
}

/** One of Cargo's target folders. */
export interface CargoTarget {
  path: string;
  /** What can be deleted: absolute paths of real folders in it. */
  parts: string[];
  /** The profiles' own files, such as finished programs. They're kept, and share disk space with `parts` through hard links. */
  kept: string[];
  /** When something was last built in it, or 0 if only leftovers of an earlier clearing are there. */
  builtAt: number;
}

/** Clearing was refused, for a reason to show the user. Nothing was deleted. */
class Refused extends Error {}

/** When the thread last did anything, or was changed. */
const idleSince = (thread: Thread) => Math.max(thread.activityAt ?? 0, thread.updatedAt, thread.createdAt);

export class BuildOutput {
  private sizes: SizeCache;
  /** Clearings the user asked for that haven't finished, by thread. */
  private wanted = new Map<string, Promise<{ freedBytes: number }>>();
  /** The latest clearing asked for: they run one at a time. */
  private last: Promise<unknown> = Promise.resolve();
  /** The clearing that's running. */
  private active: { threadId: string; done: Promise<unknown> } | null = null;
  private tried = new Map<string, number>();
  private sweeping: Promise<void> | null = null;

  constructor(
    private host: BuildOutputHost,
    private users: () => Promise<FileUser[]> = fileUsers,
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

  /** Deletes the thread's build output. Rejects, saying why, if it can't be now. */
  clear(threadId: string): Promise<{ freedBytes: number }> {
    const wanted = this.wanted.get(threadId) ?? this.enqueue(threadId, false).finally(() => this.wanted.delete(threadId));
    this.wanted.set(threadId, wanted);
    return wanted;
  }

  /** Clears the threads that have been idle for as long as the setting says, one after another. Never rejects. */
  sweep(): Promise<void> {
    return (this.sweeping ??= this.sweepNow().finally(() => (this.sweeping = null)));
  }

  /** Resolves once nothing in the thread's worktree is being deleted. */
  async settled(threadId: string): Promise<void> {
    if (this.active?.threadId === threadId) await this.active.done;
  }

  private async sweepNow(): Promise<void> {
    for (const listed of this.host.threads()) {
      const { id } = listed;
      const tried = this.tried.get(id);
      if (!this.due(listed) || (tried !== undefined && this.host.now() - tried < RETRY_MS)) continue;
      // Read again: the ones before it took a while.
      const thread = this.host.threads().find((t) => t.id === id);
      if (!thread || !this.due(thread) || this.host.blocked(thread)) continue;
      this.tried.set(id, this.host.now());
      try {
        const { freedBytes } = await this.enqueue(id, true);
        if (freedBytes) console.log(`[nimis] Cleared ${Math.round(freedBytes / 1024 ** 2)} MB of build output from idle thread ${id}.`);
      } catch (err) {
        if (!(err instanceof Refused)) console.warn(`[nimis] Couldn't clear build output from thread ${id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  private due(thread: Thread, builtAt = 0): boolean {
    const hours = this.host.clearAfterHours();
    return hours !== null && this.host.now() - Math.max(idleSince(thread), builtAt) >= hours * HOUR_MS;
  }

  private enqueue(threadId: string, automatic: boolean): Promise<{ freedBytes: number }> {
    const job = this.last.then(() => {
      const done = this.clearNow(threadId, automatic);
      this.active = { threadId, done: done.catch(() => {}) };
      return done.finally(() => (this.active = null));
    });
    this.last = job.catch(() => {});
    return job;
  }

  /** The thread, if its worktree may be cleared at this moment. `builtAt`: when its newest build was, for automatic clearing. */
  private ready(threadId: string, automatic: boolean, builtAt = 0): Thread {
    const thread = this.host.threads().find((t) => t.id === threadId);
    if (!thread) throw new Refused("This thread has no worktree of its own on this computer.");
    const blocked = this.host.blocked(thread);
    if (blocked) throw new Refused(blocked);
    if (automatic && !this.due(thread, builtAt)) throw new Refused("It was used too recently.");
    return thread;
  }

  private async clearNow(threadId: string, automatic: boolean): Promise<{ freedBytes: number }> {
    const thread = this.ready(threadId, automatic);
    const root = worktreeRoot(thread.worktreePath!);
    const targets = await findTargets(root);
    if (!targets.length) return { freedBytes: 0 };
    for (const target of targets) await refuseIfTracked(root, target.path);
    const parts = targets.flatMap((t) => t.parts);
    const before = parts.map(identity);
    refuseIfUsed(await this.users(), root, targets.map((t) => t.path));

    // From here until everything is moved nothing awaits, so no turn can start in between.
    const current = this.ready(threadId, automatic, Math.max(...targets.map((t) => t.builtAt)));
    if (current.worktreePath !== thread.worktreePath || worktreeRoot(current.worktreePath!) !== root || parts.some((p, i) => identity(p) !== before[i])) {
      throw new Refused("Its build output changed while it was being checked. Try again.");
    }
    const aside = moveAside(targets);
    try {
      // Something may have opened them since the check. What it opened moved along, so it's found there.
      refuseIfUsed(await this.users(), null, aside.map((a) => a.folder));
    } catch (err) {
      putBack(aside);
      throw err;
    }
    const sizes = await Promise.all(aside.map((a, i) => sizeOf([a.folder], targets[i]!.kept).catch(() => 0)));
    try {
      for (const { folder } of aside) await remove(folder);
    } finally {
      void this.sizes.measure(thread.worktreePath!, () => measure(thread.worktreePath!), true).catch(() => {});
      this.host.cleared(thread);
    }
    return { freedBytes: sizes.reduce((n, size) => n + size, 0) };
  }
}

/** The worktree's folder with symlinks resolved. Refuses anything but the top of a linked worktree, whose `.git` is a file. */
function worktreeRoot(path: string): string {
  const root = realPath(path);
  if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile()) throw new Refused("Its worktree's folder is missing.");
  return root;
}

const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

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

async function madeByCargo(target: string): Promise<boolean> {
  const tag = join(target, "CACHEDIR.TAG");
  if (!lstatSync(tag, { throwIfNoEntry: false })?.isFile()) return false;
  const file = await open(tag);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(512), 0, 512, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    return text.startsWith(CACHE_TAG) && text.includes(CARGO_TAG);
  } finally {
    await file.close();
  }
}

/** Cargo's target folders in a worktree that have something to delete. `root` has its symlinks resolved. */
export async function findTargets(root: string): Promise<CargoTarget[]> {
  const { dev } = lstatSync(root);
  const found: CargoTarget[] = [];
  const look = async (folder: string, depth: number): Promise<void> => {
    for (const path of await foldersIn(folder)) {
      if (basename(path) === "target") {
        // Not one on another disk that's mounted there.
        if (lstatSync(path).dev !== dev || !(await madeByCargo(path))) continue;
        const target: CargoTarget = { path, parts: [], kept: [], builtAt: 0 };
        await findProfiles(path, target, 1);
        target.parts.push(...(await foldersIn(path)).filter((p) => ASIDE.test(basename(p))));
        if (target.parts.length) found.push(target);
      } else if (depth < TARGET_DEPTH && basename(path) !== "node_modules") await look(path, depth + 1);
    }
  };
  await look(root, 1);
  return found;
}

/** Adds the profiles under `folder` (target/debug, target/<triple>/release) to `target`. */
async function findProfiles(folder: string, target: CargoTarget, depth: number): Promise<void> {
  for (const path of await foldersIn(folder)) {
    if (ASIDE.test(basename(path))) continue;
    const work = WORK_FOLDERS.map((name) => join(path, name)).filter(isFolder);
    if (isFolder(join(path, ".fingerprint")) && isFolder(join(path, "deps"))) {
      target.parts.push(...work);
      target.kept.push(...(await readdir(path, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(path, e.name)));
      target.builtAt = Math.max(target.builtAt, ...[path, ...work].map((p) => lstatSync(p).mtimeMs));
    } else if (depth < PROFILE_DEPTH) await findProfiles(path, target, depth + 1);
  }
}

async function refuseIfTracked(root: string, target: string): Promise<void> {
  const rel = relative(root, target);
  // Whatever its case in the index, since most Macs' disks don't tell cases apart.
  if ((await git(root, "ls-files", "--cached", "--", `:(top,literal,icase)${rel}`)) !== "") throw new Refused(`Git tracks files in ${rel}, so it was left alone.`);
}

/**
 * Refuses if a process has a file open, or is running or working, in one of `targets`, or anywhere in
 * the worktree (`root`) unless Nimis started it: an idle thread's session waits in its worktree.
 */
function refuseIfUsed(users: FileUser[], root: string | null, targets: string[]): void {
  const inside = (user: FileUser, folder: string) => user.paths.some((p) => insideFolder(p, folder));
  const user = users.filter((u) => !(u.own && READERS.has(u.command))).find((u) => targets.some((t) => inside(u, t)) || (root !== null && !u.own && inside(u, root)));
  if (user) throw new Refused(`${user.command} is using its folder.`);
}

interface Aside {
  folder: string;
  moved: { from: string; to: string }[];
}

function moveAside(targets: CargoTarget[]): Aside[] {
  const aside: Aside[] = [];
  try {
    for (const target of targets) {
      const folder = join(target.path, `.nimis-clearing-${randomBytes(6).toString("hex")}`);
      mkdirSync(folder);
      const entry: Aside = { folder, moved: [] };
      aside.push(entry);
      for (const [i, from] of target.parts.entries()) {
        const to = join(folder, `${i}-${basename(from)}`);
        renameSync(from, to);
        entry.moved.push({ from, to });
      }
    }
  } catch (err) {
    putBack(aside);
    throw err;
  }
  return aside;
}

/** Undoes moveAside. A profile that a new build has already started on stays aside, for the next clearing. */
function putBack(aside: Aside[]): void {
  for (const { folder, moved } of aside) {
    const rebuilt = new Set(moved.filter(({ from }) => existsSync(from)).map(({ from }) => dirname(from)));
    for (const { from, to } of moved) if (!rebuilt.has(dirname(from))) renameSync(to, from);
    try {
      rmdirSync(folder);
    } catch {
      // Not empty.
    }
  }
}

/** `rm` doesn't follow symlinks, and with these flags it doesn't enter another disk mounted inside either. */
async function remove(folder: string): Promise<void> {
  await run("/bin/rm", process.platform === "darwin" ? ["-rfx", folder] : ["-rf", "--one-file-system", folder], { maxBuffer: 64 * 1024 * 1024 });
}

/** How much deleting `folders` frees. `du` counts a file with several hard links once, so `kept` goes first. */
async function sizeOf(folders: string[], kept: string[]): Promise<number> {
  if (!folders.length) return 0;
  const { stdout } = await run("du", ["-sk", ...kept, ...folders], { maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 });
  return stdout.trim().split("\n").slice(-folders.length).reduce((n, line) => n + Number.parseInt(line, 10) * 1024, 0);
}

/** How much there is to clear in a worktree. */
async function measure(worktree: string): Promise<WorktreeSize> {
  let bytes = 0;
  if (existsSync(join(worktree, ".git"))) for (const { parts, kept } of await findTargets(realPath(worktree))) bytes += await sizeOf(parts, kept);
  return { bytes, buildBytes: bytes };
}
