// Clearing what builds leave in threads' worktrees, while the worktree, its branch and changes stay.
//
// Only what Cargo and rustc made is deleted, going by the names they give things (see findPieces),
// never by git ignoring it: ignored folders also hold reports, screenshots and design files, and tests
// write next to their own program. Anything else is never even moved. Finished programs stay and must
// still start, so what they may load while running does too: dynamic libraries, and all that build
// scripts wrote.
//
// What's to be deleted is first moved aside, right after the last check that the thread is idle, and
// deleted from there once nothing is found to have used or changed it meanwhile. Otherwise it's moved
// back. So a turn that starts midway never finds a half-deleted build.
//
// Besides clearing idle threads, two limits keep threads in use from filling the disk. A worktree over
// its own loses older builds of what was built again since: Cargo keeps one for every version, set of
// features and compiler it has seen, and never deletes any. All worktrees together over theirs lose
// whole builds, the longest idle first.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { existsSync, lstatSync, mkdirSync, renameSync, utimesSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { setImmediate as othersTurn, setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { BuildOutputThread, Thread, WorktreeSize } from "@shared/types";
import { duSizes, runDu } from "./disk";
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
/** Folders in a profile that pieces are moved to, at the same relative paths: `clearing` until they're checked again, then `cleared`, which is deleted whole. */
const ASIDE = /^\.nimis-clearing-[0-9a-f]{12}$/;
const CLEARED = /^\.nimis-cleared-[0-9a-f]{12}$/;
/** How many pieces are moved before letting other work run in between. */
const MOVE_AT_ONCE = 100;
/** How many paths `du` is given at once, to stay well below the system's limit. */
const DU_PATHS = 1000;
/** How deep in a worktree target folders are looked for: app/src-tauri/target, say. */
const TARGET_DEPTH = 3;
/** How deep in a target folder profiles are: debug, or <triple>/debug. */
const PROFILE_DEPTH = 2;
const HOUR_MS = 3_600_000;
/** How long until automatic clearing tries a thread again. */
const RETRY_MS = HOUR_MS;
const GB = 1024 ** 3;
/**
 * How much build output one worktree may hold (`worktree`), what's left once it's over, so that the
 * next build isn't over again (`left`), and how much all of them may hold (`total`).
 */
export const LIMITS = { worktree: 25 * GB, left: 20 * GB, total: 150 * GB };
/** How long a thread is idle at least before its output is cleared for the total. */
const TOTAL_IDLE_MS = HOUR_MS;
/** How many builds of the same thing stay when a worktree is over its limit: checking, building and testing a crate can each need their own. */
const KEEP_BUILDS = 3;
/** How long a measurement is good for if the thread was used since, and if it wasn't: someone may build there by hand. */
const MEASURE_USED_MS = HOUR_MS / 2;
const MEASURE_IDLE_MS = 6 * HOUR_MS;

/** How long the thread and its build must have been idle for this clearing, or null if it's turned off. */
type MinIdle = () => number | null;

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

/** A profile's folder in one of Cargo's target folders, such as target/debug, or what an interrupted clearing moved out of one. */
interface Profile {
  path: string;
  target: string;
  /** What the build made that goes, as few paths as possible: a folder holding nothing else is one. */
  pieces: string[];
  /** What else was found in the folders with the pieces. */
  others: string[];
  /** The profile's folder and the ones looked through for that, with their identity then: a change means looking again. */
  seen: Map<string, string>;
  /** Its own files, such as finished programs. They're kept, and can share disk space with the pieces through hard links. */
  kept: string[];
  /** When something was last built in it. */
  builtAt: number;
}

/** Clearing was refused, for a reason to show the user. Nothing was deleted. */
class Refused extends Error {}
const CHANGED = "Its build output changed while it was being checked. Try again.";

/** When the thread last did anything, or was changed. */
const idleSince = (thread: Thread) => Math.max(thread.activityAt ?? 0, thread.updatedAt, thread.createdAt);

export class BuildOutput {
  private sizes: SizeCache;
  /** The latest clearing asked for: they run one at a time. */
  private last: Promise<unknown> = Promise.resolve();
  private active: { threadId: string; done: Promise<unknown> } | null = null;
  /** When clearing each thread automatically was last tried, and trimming it. */
  private tried = new Map<string, number>();
  private trimmed = new Map<string, number>();
  private limiting = false;

  constructor(
    private host: BuildOutputHost,
    private users: () => Promise<FileUser[]> = () => fileUsers(),
    private limits = LIMITS,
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
      blocked: this.active?.threadId === t.id ? "Its build output is being cleared." : this.host.blocked(t),
      idleSince: idleSince(t),
    }));
  }

  /** Deletes the thread's build output. Rejects, saying why, if it can't be now. */
  clear(threadId: string): Promise<{ freedBytes: number }> {
    return this.queue(threadId, null);
  }

  /** `minIdle`: only if it's been idle for as long, for automatic clearing. `leave`: only older builds go, until this many bytes are left. */
  private queue(threadId: string, minIdle: MinIdle | null, leave?: number): Promise<{ freedBytes: number }> {
    const job = this.last.then(() => {
      const done = this.clearNow(threadId, minIdle, leave);
      this.active = { threadId, done: done.catch(() => {}) };
      return done.finally(() => (this.active = null));
    });
    this.last = job.catch(() => {});
    return job;
  }

  /** Clears the threads that have been idle long enough, one after another. */
  async sweep(): Promise<void> {
    for (const thread of this.host.threads()) await this.attempt(thread, "from idle thread", () => this.clearAfterMs());
    await this.keepWithinLimits();
  }

  /** Whether clearing the thread automatically is worth trying now. `tries`: when each was last tried. */
  private worthTrying(thread: Thread, minIdle: MinIdle, tries: Map<string, number>): boolean {
    return this.host.now() - (tries.get(thread.id) ?? -Infinity) >= RETRY_MS && this.due(thread, minIdle()) && !this.host.blocked(thread);
  }

  /** Clears the thread, or with `leave` trims it, if that's worth trying now. */
  private async attempt(thread: Thread, what: string, minIdle: MinIdle, leave?: number): Promise<void> {
    const { id } = thread;
    const tries = leave === undefined ? this.tried : this.trimmed;
    if (!this.worthTrying(thread, minIdle, tries)) return;
    tries.set(id, this.host.now());
    try {
      const { freedBytes } = await this.queue(id, minIdle, leave);
      if (freedBytes) console.log(`[nimis] Cleared ${Math.round(freedBytes / 1024 ** 2)} MB of build output ${what} ${id}.`);
    } catch (err) {
      if (!(err instanceof Refused)) console.warn(`[nimis] Couldn't clear build output from thread ${id}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Trims each worktree that's over its limit between turns, then clears idle ones while all of them together are over theirs. */
  private async keepWithinLimits(): Promise<void> {
    // Measuring can take longer than it is until the next sweep.
    if (this.limiting || this.clearAfterMs() === null) return;
    this.limiting = true;
    try {
      const unlessOff = (ms: number): MinIdle => () => (this.clearAfterMs() === null ? null : ms);
      for (const thread of this.host.threads()) {
        if ((await this.bytesOf(thread)) > this.limits.worktree) await this.attempt(thread, "over a worktree's limit from thread", unlessOff(0), this.limits.left);
      }
      const minIdle = unlessOff(TOTAL_IDLE_MS);
      /** The threads to clear for the total, the longest idle first. None once all of them are within it. */
      const toClear = async (maxAge?: number): Promise<Thread[]> => {
        const sizes = new Map<string, number>();
        for (const thread of this.host.threads()) sizes.set(thread.id, await this.bytesOf(thread, maxAge));
        if ([...sizes.values()].reduce((sum, bytes) => sum + bytes, 0) <= this.limits.total) return [];
        return this.host.threads().filter((t) => sizes.get(t.id) && this.worthTrying(t, minIdle, this.tried)).sort((a, b) => idleSince(a) - idleSince(b));
      };
      if (!(await toClear()).length) return;
      // Some were measured hours ago, and may have been cleaned by hand since. What's cleared is measured again too.
      for (;;) {
        const [next] = await toClear(MEASURE_USED_MS);
        if (!next) return;
        await this.attempt(next, "over the total limit from thread", minIdle);
      }
    } finally {
      this.limiting = false;
    }
  }

  /** How much build output the thread's worktree holds, measured again if it may have changed or that's `maxAge` ago. The last known if that fails, or 0: better to clear too little. */
  private async bytesOf(thread: Thread, maxAge = MEASURE_IDLE_MS): Promise<number> {
    const path = thread.worktreePath!;
    const read = () => measure(path);
    const { value, measuredAt, failed } = this.sizes.get(path, read, { want: false });
    if (value && measuredAt !== null) {
      const age = this.host.now() - measuredAt;
      if (age < MEASURE_USED_MS || (age < maxAge && idleSince(thread) <= measuredAt)) return value.bytes;
    }
    // One that failed isn't tried again at once.
    return this.sizes.measure(path, read, !failed).then(({ bytes }) => bytes, () => value?.bytes ?? 0);
  }

  /** Resolves once nothing in the thread's worktree is being deleted. */
  async settled(threadId: string): Promise<void> {
    if (this.active?.threadId === threadId) await this.active.done;
  }

  private clearAfterMs(): number | null {
    const hours = this.host.clearAfterHours();
    return hours === null ? null : hours * HOUR_MS;
  }

  private due(thread: Thread, minIdle: number | null, builtAt = 0): boolean {
    // With no wait asked for, a clock that's behind the files' times doesn't matter either.
    return minIdle === 0 || (minIdle !== null && this.host.now() - Math.max(idleSince(thread), builtAt) >= minIdle);
  }

  /** The thread and its worktree's folder, if that may be cleared at this moment. `builtAt`: when its newest build was, for automatic clearing. */
  private ready(threadId: string, minIdle: MinIdle | null, builtAt = 0): { thread: Thread; root: string } {
    const thread = this.host.threads().find((t) => t.id === threadId);
    if (!thread) throw new Refused("This thread has no worktree of its own on this computer.");
    const blocked = this.host.blocked(thread);
    if (blocked) throw new Refused(blocked);
    if (minIdle && !this.due(thread, minIdle(), builtAt)) throw new Refused("It was used too recently.");
    const root = realPath(thread.worktreePath!);
    // A linked worktree's .git is a file. A project's own checkout is never touched.
    if (!lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile()) throw new Refused("Its worktree's folder is missing.");
    return { thread, root };
  }

  private async clearNow(threadId: string, minIdle: MinIdle | null, leave?: number): Promise<{ freedBytes: number }> {
    const { thread, root } = this.ready(threadId, minIdle);
    const profiles = await findProfiles(root);
    if (leave !== undefined) await keepNewest(profiles, leave);
    if (!profiles.some((p) => p.pieces.length || ASIDE.test(basename(p.path)))) return { freedBytes: 0 };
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

    // Nothing awaits between this check and the first pieces moving, and it's repeated between the rest.
    const ready = (builtAt?: number) => {
      // A symlink could also have taken the place of a folder further up.
      if (this.ready(threadId, minIdle, builtAt).root !== root || profiles.some((p) => realPath(p.path) !== p.path)) throw new Refused(CHANGED);
    };
    ready(Math.max(...profiles.map((p) => p.builtAt)));
    if (profiles.some((p) => [...p.seen].some(([path, id]) => identity(path) !== id))) throw new Refused(CHANGED);
    const aside = await moveAside(profiles, ready);
    try {
      // Something may have started since, or have had a folder open while it moved.
      await refuseIfUsed();
      if ((await trackedIn(root, profiles.map((p) => p.target))).length || aside.some(changed)) throw new Refused(CHANGED);
    } catch (err) {
      await putBack(aside);
      throw err;
    }
    /** The folders in a profile as they are now: a build that starts meanwhile changes one. */
    const inside = ({ path: top, seen }: Profile) => [...seen.keys()].filter((path) => path !== top).map(identity).join();
    const moved = profiles.map(inside);
    let freedBytes = 0;
    try {
      const doomed = aside.map(({ folder }) => {
        const cleared = join(dirname(folder), basename(folder).replace("clearing", "cleared"));
        renameSync(folder, cleared);
        return cleared;
      });
      for (const profile of profiles) returnOthers(profile);
      freedBytes = await sizeOf(doomed, profiles.flatMap((p) => p.kept)).catch(() => 0);
      // `rm` doesn't follow symlinks, and with these flags it doesn't enter another disk mounted inside either.
      await run("/bin/rm", [...(process.platform === "darwin" ? ["-rfx"] : ["-rf", "--one-file-system"]), ...doomed], { maxBuffer: 64 * 1024 * 1024 });
      // Inner ones first: one can be in another after two interruptions.
      for (const { path } of profiles.toReversed()) if (ASIDE.test(basename(path))) await removeEmpty(path);
      if (leave !== undefined) profiles.filter((p, i) => inside(p) === moved[i]).forEach(keepTimes);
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

/** When a folder last had entries added or removed, by its identity. */
const modifiedAt = (id: string) => Number(id.split(":")[2]);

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

/** The profiles in a worktree that have something to delete, not in target folders with files git tracks. `root` has its symlinks resolved. */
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
  const tracked = await trackedIn(root, targets);
  const found: Profile[] = [];
  for (const target of targets) if (!tracked.includes(target)) found.push(...(await profilesIn(target, target, 1)));
  return found;
}

/** The target folders git tracks files in, however their case or accents are written in the index. */
async function trackedIn(root: string, targets: string[]): Promise<string[]> {
  if (!targets.length) return [];
  const tracked = (await git(root, { maxBuffer: 512 * 1024 * 1024 }, "ls-files", "-z", "--cached")).split("\0").map(foldPath);
  return targets.filter((target) => {
    const inside = `${foldPath(relative(root, target))}/`;
    return tracked.some((path) => path.startsWith(inside));
  });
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
    found.push(...(await profileAt(path, target)));
  }
  return found;
}

/** The profile at `path` if it has something to delete, and what clearings of it that were interrupted left in it. */
async function profileAt(path: string, target: string, keptOutside: string[] = []): Promise<Profile[]> {
  const entries = await readdir(path, { withFileTypes: true });
  const named = (name: RegExp) => entries.filter((e) => e.isDirectory() && name.test(e.name)).map((e) => join(path, e.name));
  const kept = [...keptOutside, ...entries.filter((e) => e.isFile()).map((e) => join(path, e.name))];
  const { pieces, others, seen } = await findPieces(path);
  pieces.push(...named(CLEARED));
  const builtAt = Math.max(...[...seen.values()].map(modifiedAt));
  const found: Profile[] = pieces.length || ASIDE.test(basename(path)) ? [{ path, target, pieces, others, seen, kept, builtAt }] : [];
  for (const left of named(ASIDE)) found.push(...(await profileAt(left, target, kept)));
  return found;
}

const HASHED = /.-[0-9a-f]{16}$/;
/** A session of incremental compilation, or its lock file: s-<time>-<random>-<hash>, s-<time>-<random>.lock. */
const SESSION = /^s-[0-9a-z]{8,13}-[0-9a-z]{4,8}(-[0-9a-z]+|\.lock)$/;
/** A file named with the hash of what was compiled, and with an ending the compiler only uses next to a program. */
const BESIDE_PROGRAM = /.-[0-9a-f]{16}\.(d|dwp)$/;
/** The other endings of files named with that hash. */
const ENDINGS = ["o", "rlib", "rmeta", "so", "dylib", "dll", "a", "lib", "exp", "exe", "pdb", "ilk", "wasm", "dwo"];
const COMPILED = new RegExp(`^(.+-[0-9a-f]{16})\\.(${ENDINGS.join("|")})$`);
const LIBRARY = /\.(so|dylib|dll)$/;
/** What a procedural macro's library exports for the compiler. No other library has one. */
const MACRO_SYMBOL = "__rustc_proc_macro_decls_";
/** Macros are a few MB. Anything much larger isn't worth reading to find out. */
const MACRO_BYTES = 64 * 1024 * 1024;

/** Whether only the compiler loads this library, as far as can be told. */
async function isMacro(library: string): Promise<boolean> {
  if ((await stat(library)).size > MACRO_BYTES) return false;
  const bytes = await readFile(library);
  for (let at = bytes.indexOf(MACRO_SYMBOL); at >= 0; at = bytes.indexOf(MACRO_SYMBOL, at + 1)) {
    if (/^[0-9a-f]+__/.test(bytes.toString("latin1", at + MACRO_SYMBOL.length, at + MACRO_SYMBOL.length + 40))) return true;
  }
  return false;
}

/** Whether an entry of a folder is the build's and can go: all of it, or only these paths in it. */
type Judge = (entry: Dirent, path: string, names: Set<string>) => boolean | Promise<boolean | string[]>;

/** What the build made in a profile's folder that Cargo makes again on the next build. */
async function findPieces(profile: string): Promise<Pick<Profile, "pieces" | "others" | "seen">> {
  const seen = new Map([[profile, identity(profile)]]);
  const others: string[] = [];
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
      else others.push(path);
      whole &&= made === true || (made !== false && made[0] === path);
    }
    return whole ? [folder] : pieces;
  };
  // Programs here have a .d file, and tests write next to their own. A file with a program's name is
  // one a test saved, and the program stays with it, to tell it from the compiler's the next time too.
  const compiled: Judge = (entry, path, names) => {
    const { name } = entry;
    if (entry.isDirectory()) return false;
    if (BESIDE_PROGRAM.test(name) || /\.rcgu\.(o|dwo)$/.test(name)) return true;
    const [, stem] = COMPILED.exec(name) ?? [];
    if (stem) return !names.has(stem) && (!LIBRARY.test(name) || (entry.isFile() && isMacro(path).catch(() => false)));
    if (name.endsWith(".d")) return names.has(name.slice(0, -2));
    return !name.includes(".") && names.has(`${name}.d`) && !ENDINGS.some((ending) => names.has(`${name}.${ending}`));
  };
  /** build/<package>/<hash>, since Cargo 1.100: what was compiled, or a build script's run, which stays as it is. */
  const unit = async (folder: string): Promise<boolean | string[]> => {
    if ((await readdir(join(folder, "fingerprint")).catch(() => [])).some((name) => name.startsWith("run-build-script-"))) return false;
    return pick(folder, (entry, path) => entry.isDirectory() && (entry.name === "fingerprint" || (entry.name === "out" && pick(path, compiled))));
  };
  // Without its fingerprints Cargo builds everything again, so they go first.
  const pieces = [
    ...(await pick(join(profile, ".fingerprint"), (entry) => entry.isDirectory() && HASHED.test(entry.name))),
    ...(await pick(join(profile, "build"), (entry, path) => {
      if (!entry.isDirectory()) return false;
      // Before Cargo 1.100, a build script and its run had a folder each.
      if (HASHED.test(entry.name)) return pick(path, ({ name }) => /^build[-_]script[-_]/.test(name));
      return pick(path, (e, hash) => e.isDirectory() && /^[0-9a-f]{16}$/.test(e.name) && unit(hash));
    })),
    ...(await pick(join(profile, "deps"), compiled)),
    ...(await pick(join(profile, "incremental"), (entry, path) => entry.isDirectory() && /.-[0-9a-z]{10,13}$/.test(entry.name) && pick(path, (e) => SESSION.test(e.name)))),
  ];
  return { pieces, others, seen };
}

/** One build of something: a crate for one version, set of features and compiler, say. */
interface Build {
  profile: Profile;
  /** What it's a build of. "" if it can't be told, or it's what a build script wrote, which stays. */
  of: string;
  /** When it was made. */
  at: number;
  pieces: string[];
  /** Cargo's fingerprints of this build, and of the ones it was made from. */
  prints: string[];
  from: string[];
}

/**
 * Leaves in `profiles` only the pieces to delete for about `leave` bytes to stay: older builds, the
 * oldest first. Never one of the newest KEEP_BUILDS of the same thing, or one those were made from,
 * however old: a crate that's used in five versions needs a build of each. What interrupted clearings
 * left goes too. All pieces of a build go together, as Cargo looks for the rest once it finds one.
 */
async function keepNewest(profiles: Profile[], leave: number): Promise<void> {
  const builds: Build[] = [];
  let bytes = 0;
  const sizes = new Map<string, number>();
  for (const profile of profiles) {
    if (ASIDE.test(basename(profile.path))) continue;
    const cleared = profile.pieces.filter((path) => CLEARED.test(basename(path)));
    profile.pieces = (await Promise.all(profile.pieces.filter((path) => !cleared.includes(path)).map((path) => apart(profile.path, path)))).flat();
    for (const [path, size] of await sizesOf(profile.pieces, profile.kept)) {
      sizes.set(path, size);
      bytes += size;
    }
    builds.push(...(await buildsIn(profile)));
    profile.pieces = cleared;
  }

  // Across profiles, as one for another platform uses macros built for this one.
  const printed = new Map<string, Build[]>();
  for (const build of builds) for (const print of build.prints) printed.set(print, [...(printed.get(print) ?? []), build]);
  const same = new Map<string, Build[]>();
  for (const build of builds) {
    const key = `${build.profile.path}\0${build.of}`;
    if (build.of) same.set(key, [...(same.get(key) ?? []), build]);
  }
  // A set can grow while it's gone through.
  const kept = new Set([...same.values()].flatMap((all) => all.sort((a, b) => b.at - a.at).slice(0, KEEP_BUILDS)));
  for (const { from } of kept) for (const print of from) for (const build of printed.get(print) ?? []) kept.add(build);

  const older = builds.filter((build) => build.of && !kept.has(build)).sort((a, b) => a.at - b.at);
  for (const { profile, pieces } of older) {
    if (bytes <= leave) break;
    profile.pieces.push(...pieces);
    for (const path of pieces) bytes -= sizes.get(path) ?? 0;
  }
}

/** A piece as one for each build in it, if it's a whole folder that several share: .fingerprint, deps, incremental, build or, since Cargo 1.100, build/<package>. */
async function apart(profile: string, piece: string): Promise<string[]> {
  const [area, name, unit] = relative(profile, piece).split("/");
  if (unit || (name && (area !== "build" || HASHED.test(name)))) return [piece];
  return (await Promise.all((await readdir(piece)).map((entry) => apart(profile, join(piece, entry))))).flat();
}

/** The builds a profile's pieces belong to, by the hash in their names. A piece without one belongs to none. */
async function buildsIn(profile: Profile): Promise<Build[]> {
  const builds = new Map<string, Build>();
  const add = (id: string, piece: string): Build => {
    const build = builds.get(id) ?? { profile, of: "", at: 0, pieces: [], prints: [], from: [] };
    builds.set(id, build);
    build.pieces.push(piece);
    return build;
  };
  /** Each build's folder of fingerprints, and its package. */
  const fingerprints = new Map<Build, { folder: string; name: string }>();
  for (const piece of profile.pieces) {
    const [area, name = "", unit] = relative(profile.path, piece).split("/");
    if (area === "incremental") {
      const build = add(name, piece);
      build.of = `incremental ${name.replace(/-[^-]*$/, "")}`;
      build.at = modifiedAt(profile.seen.get(join(profile.path, area, name))!);
      continue;
    }
    // Since Cargo 1.100 a build has one folder, named by its hash.
    const own = area === "build" && !HASHED.test(name);
    const hash = own ? unit : /-([0-9a-f]{16})(?=\.|$)/.exec(name)?.[1];
    if (!hash) continue;
    const build = add(hash, piece);
    if (own) fingerprints.set(build, { folder: join(profile.path, area, name, hash, "fingerprint"), name });
    else if (area === ".fingerprint") fingerprints.set(build, { folder: piece, name: name.slice(0, -17) });
  }
  // There, what a build script wrote is no piece, but it leads to what that was made from.
  for (const other of profile.others) {
    const [area, name, unit, more] = relative(profile.path, other).split("/");
    if (area === "build" && name && !HASHED.test(name) && unit && !more) fingerprints.set({ profile, of: "", at: 0, pieces: [], prints: [], from: [] }, { folder: join(other, "fingerprint"), name });
  }
  for (const [build, { folder, name }] of fingerprints) {
    const files = await readdir(folder).catch(() => []);
    // Named after the target and what it was built for: lib-serde.json, test-lib-app.json.
    const targets = files.filter((file) => file.endsWith(".json")).sort();
    // What a build script wrote stays, so its fingerprint does too.
    if (!files.some((file) => file.startsWith("run-build-script-"))) build.of = [name, ...targets].join(" ");
    for (const file of files) build.at = Math.max(build.at, (await stat(join(folder, file)).catch(() => null))?.mtimeMs ?? 0);
    for (const file of targets) {
      const read = (path: string) => readFile(join(folder, path), "utf8").catch(() => "");
      build.prints.push((await read(file.slice(0, -5))).trim());
      build.from.push(...madeFrom(await read(file)));
    }
  }
  return [...new Set([...builds.values(), ...fingerprints.keys()])];
}

/**
 * The fingerprints of what a build was made from, as in the files Cargo keeps them in. A build's own
 * JSON lists them as [package, name, public, fingerprint], with that as a number of the same bytes in
 * reverse, too large for JSON.parse.
 */
function madeFrom(json: string): string[] {
  const [, deps = ""] = /"deps":\[((?:\[[^\]]*\],?)*)\]/.exec(json) ?? [];
  return [...deps.matchAll(/,(\d{1,20})\]/g)].map(([, print]) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(print!)));
    return bytes.toString("hex");
  });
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

/** A profile's pieces that were moved to `folder`, each at the same path in it as in the profile. */
interface Aside {
  profile: Profile;
  folder: string;
  moved: string[];
}

const inAside = ({ profile, folder }: Aside, path: string) => join(folder, relative(profile.path, path));

/** Moves the profiles' pieces aside. Lets other work run now and then, after which `check` throws if moving can't go on. */
async function moveAside(profiles: Profile[], check: () => void): Promise<Aside[]> {
  const all: Aside[] = [];
  let count = 0;
  try {
    for (const profile of profiles) {
      if (!profile.pieces.length) continue;
      const aside: Aside = { profile, folder: join(profile.path, `.nimis-clearing-${randomBytes(6).toString("hex")}`), moved: [] };
      mkdirSync(aside.folder);
      all.push(aside);
      let parent = "";
      for (const piece of profile.pieces) {
        const to = inAside(aside, piece);
        if (dirname(piece) !== parent) {
          parent = dirname(piece);
          if (realPath(parent) !== parent) throw new Refused(CHANGED); // Swapped for a symlink.
          mkdirSync(dirname(to), { recursive: true });
        }
        renameSync(piece, to);
        aside.moved.push(piece);
        if (++count % MOVE_AT_ONCE) continue;
        await othersTurn();
        check();
        parent = "";
      }
    }
  } catch (err) {
    await putBack(all);
    throw err;
  }
  return all;
}

/** Whether anything was saved in or removed from a folder that was moved whole, since it was looked through. */
function changed(aside: Aside): boolean {
  const { path: top, seen } = aside.profile;
  const whole = new Set(aside.moved);
  return [...seen].some(([path, id]) => {
    let moved = path;
    while (moved !== top && !whole.has(moved)) moved = dirname(moved);
    return moved !== top && identity(inAside(aside, path)) !== id;
  });
}

/** Undoes moveAside. If a new build has already started on a profile, what it had stays aside, and the next clearing looks through it again. */
async function putBack(all: Aside[]): Promise<void> {
  let count = 0;
  for (const aside of all) {
    if (aside.moved.some((piece) => existsSync(piece))) continue;
    try {
      // The fingerprints come last, so no build takes the rest to be there before it is.
      for (const piece of aside.moved.toReversed()) {
        if (realPath(dirname(piece)) !== dirname(piece)) throw new Error("A symlink took a folder's place.");
        if (!existsSync(piece)) renameSync(inAside(aside, piece), piece);
        if (!(++count % MOVE_AT_ONCE)) await othersTurn();
      }
      await removeEmpty(aside.folder);
      keepTimes(aside.profile);
    } catch (err) {
      console.warn(`[nimis] Couldn't move build output back from ${aside.folder}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/** Gives the profile's folders the times they had: moving isn't building, so automatic clearing needn't wait all over again. */
function keepTimes({ seen }: Profile): void {
  for (const [path, id] of seen) if (identity(path)) utimesSync(path, new Date(), modifiedAt(id) / 1000);
}

/** Whether there's anything at a path, a broken symlink included. */
function isThere(path: string): boolean {
  try {
    return !!lstatSync(path);
  } catch {
    return false;
  }
}

/** Returns what isn't the build's from where an interrupted clearing left it: something saved in a folder while that was moved. */
function returnOthers({ path, others }: Profile): void {
  let profile = path;
  while (ASIDE.test(basename(profile))) profile = dirname(profile);
  if (profile === path) return;
  for (const other of others) {
    let to = join(profile, relative(path, other));
    // Not through a symlink or file that has taken a folder's place since.
    for (let parent = dirname(to); parent !== profile; parent = dirname(parent)) {
      if (isThere(parent) && !identity(parent)) to = join(profile, basename(other));
    }
    while (isThere(to)) to += "~";
    mkdirSync(dirname(to), { recursive: true });
    renameSync(other, to);
  }
}

/** Removes the folders in `folder` that hold nothing, and itself if nothing is left. */
const removeEmpty = (folder: string) => run("/usr/bin/find", [folder, "-depth", "-type", "d", "-empty", "-delete"]);

/** How much deleting `paths` frees. `du` counts a file with several hard links once, so `kept` goes first. */
async function sizeOf(paths: string[], kept: string[]): Promise<number> {
  return [...(await sizesOf(paths, kept)).values()].reduce((sum, size) => sum + size, 0);
}

async function sizesOf(paths: string[], kept: string[]): Promise<Map<string, number>> {
  const all = new Map<string, number>();
  for (let i = 0; i < paths.length; i += DU_PATHS) {
    const some = paths.slice(i, i + DU_PATHS);
    const sizes = duSizes(await runDu(["-sk", ...kept, ...some]), "/");
    for (const path of some) all.set(path, sizes.get(relative("/", path)) ?? 0);
  }
  return all;
}

/** How much there is to clear in a worktree. */
async function measure(worktree: string): Promise<WorktreeSize> {
  let bytes = 0;
  const profiles = existsSync(join(worktree, ".git")) ? await findProfiles(realPath(worktree)) : [];
  for (const { path, pieces, others, seen, kept } of profiles) {
    // Whole folders less what stays, as there can be too many pieces to name.
    const folders = [...new Set([...seen.keys(), ...pieces])].filter((folder) => dirname(folder) === path);
    bytes += (await sizeOf(folders, kept)) - (await sizeOf(others, kept));
  }
  return { bytes, buildBytes: bytes };
}
