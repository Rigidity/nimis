// Clearing what builds leave in threads' worktrees, while the worktree, its branch and changes stay.
//
// Only what Cargo and rustc made is deleted, going by the names they give things (see findPieces),
// never by git ignoring it: ignored folders also hold reports, screenshots and design files, and tests
// write next to their own program. Anything else is never even moved.
//
// What's to be deleted is first moved aside, in one step with the last check that the thread is idle,
// and deleted from there. So a turn that starts midway never finds a half-deleted build, and Cargo
// builds anew. If something turns out to be using it, it's moved back.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { BuildOutputThread, Thread, WorktreeSize } from "@shared/types";
import { runDu } from "./disk";
import { git, realPath } from "./git";
import { foldPath, insideFolder } from "./insideFolder";
import { type FileUser, fileUsers } from "./openFiles";
import { SizeCache, storageSize } from "./storage";

const run = promisify(execFile);

/** Every cache folder's tag starts with this (https://bford.info/cachedir/), and Cargo's says who made it. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const CARGO_TAG = "created by cargo";
/** Folders Cargo makes for others to write in, or whose contents are worth keeping. */
const KEPT_FOLDERS = new Set(["tmp", "doc", "package"]);
const ASIDE = /^\.nimis-clearing-[0-9a-f]{12}$/;
/** How deep in a worktree target folders are looked for: app/src-tauri/target, say. */
const TARGET_DEPTH = 3;
/** How deep in a target folder profiles are: debug, or <triple>/debug. */
const PROFILE_DEPTH = 2;
/** How many paths `du` is given at once, to stay well below the system's limit. */
const DU_PATHS = 1000;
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

/** A profile's folder in one of Cargo's target folders, such as target/debug, with something to delete. */
export interface Profile {
  path: string;
  target: string;
  /** What the build made that goes, as few paths as possible: a folder holding nothing else is one. */
  pieces: string[];
  /** The folders looked through for that, with their identity then: a change means looking again. */
  seen: Map<string, string>;
  /** Folders an earlier clearing moved pieces to, and didn't get to delete. */
  leftovers: string[];
  /** Its own files, such as finished programs. They're kept, and share disk space with the pieces through hard links. */
  kept: string[];
  /** When something was last built in it. */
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
    const profiles = await findProfiles(root);
    if (!profiles.length) return { freedBytes: 0 };
    const refuseIfUsed = async () => {
      for (let tries = 3; ; tries--) {
        const [users, session] = await Promise.all([this.users(), this.host.session(threadId)]);
        const user = users.find((u) => uses(u, root, profiles, session));
        if (!user) return;
        // A child of Nimis can be one that's only just starting, such as a git that isn't called that yet.
        if (user.ppid !== process.pid || !tries) throw new Refused(`${user.command} is using its folder.`);
        await sleep(200);
      }
    };
    await refuseIfUsed();

    // From here until everything is moved nothing awaits, so no turn can start in between.
    const current = this.ready(threadId, automatic, Math.max(...profiles.map((p) => p.builtAt)));
    if (current.root !== root || profiles.some((p) => [...p.seen].some(([path, id]) => identity(path) !== id))) {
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
    const doomed = [...aside.map((a) => a.folder), ...profiles.flatMap((p) => p.leftovers)];
    const freedBytes = await sizeOf(doomed, profiles.flatMap((p) => p.kept)).catch(() => 0);
    try {
      // `rm` doesn't follow symlinks, and with these flags it doesn't enter another disk mounted inside either.
      await run("/bin/rm", [...(process.platform === "darwin" ? ["-rfx"] : ["-rf", "--one-file-system"]), ...doomed], { maxBuffer: 64 * 1024 * 1024 });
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

/** What tells a folder from another that takes its place, or from itself with entries added or removed. "" if it isn't a real folder. */
function identity(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.mtimeMs}` : "";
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

/**
 * The profiles in a worktree that have something to delete. Target folders with files git tracks are
 * left out, however their case or accents are written in the index. `root` has its symlinks resolved.
 */
export async function findProfiles(root: string): Promise<Profile[]> {
  const { dev } = lstatSync(root);
  const targets: string[] = [];
  const look = async (folder: string, depth: number): Promise<void> => {
    for (const path of await foldersIn(folder)) {
      if (basename(path) === "target") {
        // Not one on another disk that's mounted there.
        if (lstatSync(path).dev === dev && (await taggedByCargo(path))) targets.push(path);
      } else if (depth < TARGET_DEPTH && basename(path) !== "node_modules") await look(path, depth + 1);
    }
  };
  await look(root, 1);
  if (!targets.length) return [];
  const tracked = (await git(root, { maxBuffer: 512 * 1024 * 1024 }, "ls-files", "-z", "--cached")).split("\0").map(foldPath);
  const found: Profile[] = [];
  for (const target of targets) {
    const inside = `${foldPath(relative(root, target))}/`;
    if (!tracked.some((path) => path.startsWith(inside))) found.push(...(await profilesIn(target, target, 1)));
  }
  return found;
}

/** The profiles under a folder of a target folder. The lock file Cargo keeps in each marks one. */
async function profilesIn(folder: string, target: string, depth: number): Promise<Profile[]> {
  const found: Profile[] = [];
  for (const path of await foldersIn(folder)) {
    if (depth === 1 && KEPT_FOLDERS.has(basename(path))) continue;
    if (!lstatSync(join(path, ".cargo-lock"), { throwIfNoEntry: false })?.isFile()) {
      if (depth < PROFILE_DEPTH) found.push(...(await profilesIn(path, target, depth + 1)));
      continue;
    }
    const seen = new Map<string, string>();
    const pieces = await findPieces(path, seen);
    const entries = await readdir(path, { withFileTypes: true });
    const leftovers = entries.filter((e) => e.isDirectory() && ASIDE.test(e.name)).map((e) => join(path, e.name));
    if (!pieces.length && !leftovers.length) continue;
    const kept = entries.filter((e) => e.isFile()).map((e) => join(path, e.name));
    const builtAt = Math.max(lstatSync(path).mtimeMs, ...[...seen.values()].map((id) => Number(id.split(":")[2])));
    found.push({ path, target, pieces, seen, leftovers, kept, builtAt });
  }
  return found;
}

const HASHED = /.-[0-9a-f]{16}$/;
/** What a build script's folder holds, before Cargo 1.100. The rest is named after the script. */
const SCRIPT_FILES = new Set(["out", "output", "root-output", "stderr", "invoked.timestamp"]);
/** A session of incremental compilation, or its lock file: s-<time>-<random>-<hash>, s-<time>-<random>.lock. */
const SESSION = /^s-[0-9a-z]{8,13}-[0-9a-z]{4,8}(-[0-9a-z]+|\.lock)$/;
/** A file named with the hash of what was compiled, that has no ending or one of a compiler's. */
const COMPILED = /-[0-9a-f]{16}(\.(d|o|rlib|rmeta|so|dylib|dll|a|lib|exp|exe|pdb|ilk|wasm|dwp|dwo))?$/;

/** Whether an entry of a folder is the build's: all of it, or only these paths in it. */
type Judge = (entry: Dirent, path: string, names: Set<string>) => boolean | Promise<string[]>;

/** What the build made in a profile's folder that Cargo makes again on the next build. */
async function findPieces(profile: string, seen: Map<string, string>): Promise<string[]> {
  /** The folder itself if all of it is the build's, or else what in it is. */
  const pick = async (folder: string, judge: Judge): Promise<string[]> => {
    const id = identity(folder);
    if (!id) return [];
    seen.set(folder, id);
    const entries = await readdir(folder, { withFileTypes: true });
    const names = new Set(entries.map((e) => e.name));
    const pieces: string[] = [];
    let whole = true;
    for (const entry of entries) {
      const path = join(folder, entry.name);
      const made = await judge(entry, path, names);
      if (made === true) pieces.push(path);
      else if (made) pieces.push(...made);
      whole &&= made === true || (made !== false && made[0] === path);
    }
    return whole ? [folder] : pieces;
  };
  // Tests write next to their own program, which is here, and finished programs may load a library
  // from here that has no hash. Since Cargo 1.100 the programs here can have none, but have a .d file.
  const compiled: Judge = (entry, _path, names) => {
    const { name } = entry;
    if (entry.isDirectory()) return false;
    return COMPILED.test(name) || /\.rcgu\.(o|dwo)$/.test(name) || (name.endsWith(".d") ? names.has(name.slice(0, -2)) : !name.includes(".") && names.has(`${name}.d`));
  };
  /** build/<package>/<hash>, since Cargo 1.100: `out` is a build script's if there's a `run`, and else the compiler's. */
  const unit: Judge = (entry, path, names) => {
    if (!entry.isDirectory()) return false;
    if (entry.name === "out") return names.has("run") || pick(path, compiled);
    return entry.name === "fingerprint" || entry.name === "run";
  };
  // Without its fingerprints Cargo builds everything again, so they go first.
  return [
    ...(await pick(join(profile, ".fingerprint"), (entry) => entry.isDirectory() && HASHED.test(entry.name))),
    ...(await pick(join(profile, "build"), (entry, path) => {
      if (!entry.isDirectory()) return false;
      if (HASHED.test(entry.name)) return pick(path, ({ name }) => SCRIPT_FILES.has(name) || /^build[-_]script[-_]/.test(name));
      return pick(path, (e, hash) => e.isDirectory() && /^[0-9a-f]{16}$/.test(e.name) && pick(hash, unit));
    })),
    ...(await pick(join(profile, "deps"), compiled)),
    ...(await pick(join(profile, "incremental"), (entry, path) => entry.isDirectory() && /.-[0-9a-z]{10,13}$/.test(entry.name) && pick(path, (e) => SESSION.test(e.name)))),
  ];
}

/**
 * Whether a process is a reason to leave the worktree alone: it has something open, runs from or works
 * in a target folder, or anywhere in the worktree unless it's the thread's own waiting session.
 */
function uses(user: FileUser, root: string, profiles: Profile[], session: Set<number>): boolean {
  // What Nimis itself runs to measure folders and count changes only reads, and copes with files going.
  if (user.pid === process.pid || (user.ppid === process.pid && ["du", "git"].includes(user.command))) return false;
  return user.paths.some((path) => (session.has(user.pid) ? profiles.some((p) => insideFolder(path, p.target)) : insideFolder(path, root)));
}

/** Pieces moved to `folder`, each under its number in the list. */
interface Aside {
  folder: string;
  pieces: string[];
}

function moveAside(profiles: Profile[]): Aside[] {
  const aside: Aside[] = [];
  try {
    for (const { path, pieces } of profiles) {
      if (!pieces.length) continue;
      const folder = join(path, `.nimis-clearing-${randomBytes(6).toString("hex")}`);
      mkdirSync(folder);
      const moved: string[] = [];
      aside.push({ folder, pieces: moved });
      // For a repository that only ignores some of the profile's folders.
      writeFileSync(join(folder, ".gitignore"), "*\n");
      for (const piece of pieces) {
        renameSync(piece, join(folder, String(moved.length)));
        moved.push(piece);
      }
    }
  } catch (err) {
    putBack(aside);
    throw err;
  }
  return aside;
}

/** Undoes moveAside. If a new build has already started on a profile, what it had stays aside, for the next clearing. */
function putBack(aside: Aside[]): void {
  for (const { folder, pieces } of aside) {
    if (pieces.some((piece) => existsSync(piece))) continue;
    try {
      pieces.forEach((piece, i) => renameSync(join(folder, String(i)), piece));
      rmSync(folder, { recursive: true });
    } catch (err) {
      console.warn(`[nimis] Couldn't move build output back from ${folder}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/** How much deleting `paths` frees. `du` counts a file with several hard links once, so `kept` goes first. */
async function sizeOf(paths: string[], kept: string[]): Promise<number> {
  let bytes = 0;
  for (let i = 0; i < paths.length; i += DU_PATHS) {
    const some = new Set(paths.slice(i, i + DU_PATHS));
    const lines = (await runDu(["-sk", ...kept, ...some])).split("\n").map((line) => line.split("\t"));
    for (const [kib, path] of lines) if (some.has(path!)) bytes += Number(kib) * 1024;
  }
  return bytes;
}

/** How much there is to clear in a worktree. */
async function measure(worktree: string): Promise<WorktreeSize> {
  const profiles = existsSync(join(worktree, ".git")) ? await findProfiles(realPath(worktree)) : [];
  const bytes = await sizeOf(profiles.flatMap((p) => [...p.pieces, ...p.leftovers]), profiles.flatMap((p) => p.kept));
  return { bytes, buildBytes: bytes };
}
