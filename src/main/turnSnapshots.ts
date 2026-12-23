import { existsSync } from "node:fs";
import { access, constants, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { BackendEvent, FileChange, TurnChanges } from "@shared/types";
import type { Store } from "./db";
import { diffFiles, fileDiff, gitBounded, privateIndex, reviewEntries, sumChanges } from "./git";

/** Files larger than this are left out of a snapshot, and named instead. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Tests lower these. */
export const LIMITS = {
  /** A snapshot that would have to read more than this (not counting files unchanged since they were staged) isn't taken. */
  totalBytes: 200 * 1024 * 1024,
  files: 20_000,
  /** How long one git command may take. After one runs past it, the checkout is left alone for a while. */
  gitMs: 30_000,
};
const SLOW_PAUSE_MS = 10 * 60_000;
/** How many turns of a thread keep their snapshots, and for how long. */
export const KEEP_TURNS = 50;
export const KEEP_MS = 30 * 24 * 60 * 60_000;

/** Tools that change no files, so a turn may use them before its start is recorded. */
export const READING_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "TodoWrite", "ToolSearch"]);

const REFS = "refs/nimis/checkpoints";
/**
 * Nothing here may run the user's hooks, refuse over line endings, write shared index files into the
 * repository, or leave reflogs (which would keep deleted snapshots' files).
 */
const CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.safecrlf=false", "-c", "core.splitIndex=false", "-c", "core.logAllRefUpdates=false"];
const IDENTITY = { GIT_AUTHOR_NAME: "Nimis", GIT_AUTHOR_EMAIL: "nimis@localhost", GIT_COMMITTER_NAME: "Nimis", GIT_COMMITTER_EMAIL: "nimis@localhost" };

/** A file too large to snapshot (or unreadable), with what tells whether it changed later. */
export interface SkippedFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * One of a thread's turns as stored: what its checkout held as the turn began and ended, as commits
 * no branch has. A finished turn has one ref, `refs/nimis/checkpoints/<thread>/<seq>`, on its end
 * commit, whose first parent is the checkout's HEAD then and whose last is the start commit. The turn
 * in progress is stored under seq 0, with its start under `<thread>/start`.
 */
export interface TurnSnapshot {
  threadId: string;
  /** The event that ended the turn (its result, or the error that cut it off); 0 while it runs. */
  seq: number;
  at: number;
  /** The repository's git folder, which outlives the worktree. */
  repo: string;
  start: string | null;
  end: string | null;
  /** The commit the checkout was on then (as the turn ended, or at seq 0, started), if it had one. */
  head: string | null;
  /** What the start is, when it isn't the turn's own (see TurnChanges.since). */
  since: TurnChanges["since"];
  /** See TurnChanges.reopened. */
  reopened: boolean;
  /** At seq 0, whether a turn has begun from the start, which may also be waiting for one. */
  running: boolean;
  /**
   * At seq 0, what the start left out; after that, what either end left out, whether it changed
   * between them, and whether it was `gone` (or ignored) by the end.
   */
  skipped: (SkippedFile & { changed?: boolean; gone?: boolean })[];
  files: number;
  added: number;
  removed: number;
  /** The message that began the turn, cut short; null if none did. */
  prompt: string | null;
  /** Why the turn can't be shown. */
  problem: string | null;
  /**
   * Only for a rollback (see rollback.ts), kept as a turn whose start is what it undid: what was staged,
   * as a commit, or null if nothing was, what the start left out, and what the files were set to, as a commit.
   */
  rollback?: { index: string | null; skipped: SkippedFile[]; after: string };
}

const GIT_FAILED = "Git couldn't record the folder.";

/** Why a snapshot wasn't taken, in words for the user. */
export class NoSnapshot extends Error {}

/** Runs one git command within the time limit, with `input` on its standard input; returns its output, or throws. */
export async function run(cwd: string, args: string[], env?: Record<string, string>, input?: string): Promise<string> {
  const out = await gitBounded(cwd, [...CONFIG, ...args], { timeoutMs: LIMITS.gitMs, maxChars: 64 * 1024 * 1024, env, input });
  if (out.timedOut) throw new SlowCheckout();
  if (out.code !== 0) throw new Error(out.stderr.trim() || `git ${args[0]} failed`);
  return out.stdout;
}

class SlowCheckout extends NoSnapshot {
  constructor() {
    super("Reading the folder took too long.");
  }
}

/**
 * Writes the checkout's files (its top folder `cwd`) as they are on disk to a git tree: tracked and
 * untracked ones, not ignored ones. Works on a copy of the index, so what the user has staged, their
 * branch and their files stay as they are. Only files that differ from the index are read; `read` is
 * called once they have been. `index` is where the checkout's index is, for a caller that knows.
 */
export function writeTree(cwd: string, read?: () => void, index?: string): Promise<{ tree: string; skipped: SkippedFile[] }> {
  return privateIndex(cwd, (env) => fillIndex(cwd, env, read), index);
}

/** writeTree's work on an index of the caller's own (`env`, from privateIndex), left holding the tree. */
export async function fillIndex(cwd: string, env: Record<string, string>, read?: () => void): Promise<{ tree: string; skipped: SkippedFile[] }> {
  const [differs, untracked] = (await Promise.all([
    run(cwd, ["diff", "--no-ext-diff", "--no-relative", "--no-renames", "--ignore-submodules=dirty", "--name-status", "-z", "--"], env),
    run(cwd, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"], env),
  ])).map((out) => out.split("\0"));
  const gone: string[] = [];
  const present = new Set<string>();
  const unmerged = new Set<string>();
  for (let i = 0; i + 1 < differs.length; i += 2) {
    if (differs[i] === "U") unmerged.add(differs[i + 1]);
    if (differs[i] === "D") gone.push(differs[i + 1]);
    else present.add(differs[i + 1]);
  }
  // A nested repository is listed as a folder. Its files are its own.
  for (const path of untracked) if (path && !path.endsWith("/")) present.add(path);
  if (present.size > LIMITS.files) throw new NoSnapshot(`${present.size.toLocaleString("en-US")} files are new or changed and not committed or ignored, too many to record.`);
  const skipped: SkippedFile[] = [];
  const paths = [...present];
  let bytes = 0;
  for (let i = 0; i < paths.length; i += 64) {
    await Promise.all(
      paths.slice(i, i + 64).map(async (path) => {
        const full = join(cwd, path);
        const info = await lstat(full).catch(() => null);
        if (!info?.isFile()) return; // Gone since (--remove below), a symlink or a submodule.
        const readable = info.size <= MAX_FILE_BYTES && (await access(full, constants.R_OK).then(() => true, () => false));
        if (readable) bytes += info.size;
        else {
          skipped.push({ path, size: info.size, mtimeMs: info.mtimeMs });
          present.delete(path);
          // Git writes no tree while a conflict is unresolved.
          if (unmerged.has(path)) gone.push(path);
        }
      }),
    );
  }
  if (bytes > LIMITS.totalBytes) throw new NoSnapshot(`${Math.round(bytes / 1024 / 1024)} MB of files are new or changed and not committed or ignored, too much to record.`);
  // Removed first: a folder can have taken a file's place, or a link a folder's.
  if (gone.length) await run(cwd, ["update-index", "--force-remove", "-z", "--stdin"], env, gone.join("\0") + "\0");
  if (present.size) await run(cwd, ["update-index", "--add", "--remove", "-z", "--stdin"], env, [...present].join("\0") + "\0");
  read?.();
  return { tree: (await run(cwd, ["write-tree"], env)).trim(), skipped };
}

/** The files either of two snapshots of the checkout left out, as the later one has them, and whether they changed between. */
export async function compareSkipped(cwd: string, before: SkippedFile[], after: SkippedFile[]): Promise<(SkippedFile & { changed: boolean; gone: boolean })[]> {
  const was = new Map(before.map((f) => [f.path, f]));
  const is = new Map(after.map((f) => [f.path, f]));
  return Promise.all([...new Set([...was.keys(), ...is.keys()])].map(async (path) => {
    const a = was.get(path);
    // One missing from the later one was deleted, or only committed or ignored since.
    const b = is.get(path) ?? (await lstat(join(cwd, path)).then(({ size, mtimeMs }) => ({ path, size, mtimeMs }), () => undefined));
    return { ...(b ?? a)!, changed: a?.size !== b?.size || a?.mtimeMs !== b?.mtimeMs, gone: !is.has(path) };
  }));
}

export async function commitTree(repo: string, tree: string, parents: (string | null)[], message: string): Promise<string> {
  const args = parents.flatMap((p) => (p ? ["-p", p] : []));
  return (await run(repo, ["commit-tree", tree, ...args, "-m", message], IDENTITY)).trim();
}

const refOf = (t: Pick<TurnSnapshot, "threadId" | "seq">) => `${REFS}/${t.threadId}/${t.seq || "start"}`;

type SnapshotStore = Pick<
  Store,
  "hasThread" | "turnSnapshots" | "turnSnapshot" | "saveTurnSnapshot" | "deleteTurnSnapshots" | "staleTurnSnapshots" | "turnPrompt"
>;

async function hasCommit(repo: string, commit: string): Promise<boolean> {
  const found = await gitBounded(repo, ["cat-file", "-e", `${commit}^{commit}`], { timeoutMs: LIMITS.gitMs, maxChars: 1024 });
  return found.timedOut || found.code === 0;
}

/**
 * Records what each turn changed: the checkout's files as the turn starts and as it ends, as hidden
 * commits in the repository (see TurnSnapshot). A turn's changes are the difference, so they're
 * everything that changed in the checkout meanwhile, whoever changed it. Work is done in the
 * background, one step at a time per thread; a turn never waits for it.
 */
export class TurnSnapshots {
  private work = new Map<string, Promise<void>>();
  /** Turns whose start is still to be recorded. */
  private starting = new Map<string, { opened: boolean; touched: boolean }>();
  /** Checkouts that were too slow to read, and until when they're left alone. */
  private slow = new Map<string, number>();
  /** Threads that have started a turn since Nimis opened. */
  private begun = new Set<string>();
  private stopped = false;

  constructor(
    private store: SnapshotStore,
    /** The folder the thread works in, or null if there's none to record. */
    private folder: (threadId: string) => string | null,
    private emit: (event: BackendEvent) => void,
    private now: () => number,
  ) {}

  private enqueue(threadId: string, step: () => Promise<void>): void {
    if (this.stopped) return;
    const next = (this.work.get(threadId) ?? Promise.resolve())
      .then(() => (this.stopped ? undefined : step()))
      .catch((err) => {
        // Quitting closes the database under it.
        if (!this.stopped) console.warn(`[nimis] Couldn't record a turn of thread ${threadId}: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => {
        if (this.work.get(threadId) === next) this.work.delete(threadId);
      });
    this.work.set(threadId, next);
  }

  /** Runs `step` once what's being recorded for the thread is done, before anything later is; returns what it does. */
  after<T>(threadId: string, step: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const closing = () => reject(new Error("Nimis is closing."));
      if (this.stopped) return closing();
      this.enqueue(threadId, () => step().then(resolve, reject));
      // Skipped if Nimis closed first; otherwise this comes too late to matter.
      void this.work.get(threadId)!.then(closing);
    });
  }

  /** The folder's checkout: its top folder, git folder, index and HEAD, or null if it isn't one. */
  async checkout(threadId: string): Promise<{ cwd: string; repo: string; index: string; head: string | null } | null> {
    const folder = this.folder(threadId);
    if (!folder) return null;
    const [where, head] = await Promise.all([
      gitBounded(folder, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-path", "index"], { timeoutMs: LIMITS.gitMs, maxChars: 64 * 1024 }),
      gitBounded(folder, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeoutMs: LIMITS.gitMs, maxChars: 1024 }),
    ]);
    if (where.timedOut || head.timedOut) throw new SlowCheckout();
    if (where.code !== 0) return null; // Not a repository.
    const [cwd, repo, index] = where.stdout.split("\n");
    return { cwd, repo, index, head: head.stdout.trim() || null };
  }

  /** Records what the thread's checkout holds, or null if it has none (see writeTree for `read`). */
  private async capture(threadId: string, read?: () => void) {
    const folder = this.folder(threadId);
    if (!folder) return null;
    if ((this.slow.get(folder) ?? 0) > this.now()) throw new SlowCheckout();
    try {
      const at = await this.checkout(threadId);
      return at && { cwd: at.cwd, repo: at.repo, head: at.head, ...(await writeTree(at.cwd, read, at.index)) };
    } catch (err) {
      if (err instanceof SlowCheckout) this.slow.set(folder, this.now() + SLOW_PAUSE_MS);
      throw err;
    }
  }

  private async open(threadId: string, from: Pick<TurnSnapshot, "repo" | "head" | "skipped"> & { tree: string }, { since = null, running = true }: Partial<Pick<TurnSnapshot, "since" | "running">> = {}): Promise<void> {
    const start = await commitTree(from.repo, from.tree, [from.head], `Nimis snapshot: thread ${threadId}, start of a turn`);
    this.saveStart(threadId, { repo: from.repo, start, head: from.head, skipped: from.skipped, since, running });
    // Held by a ref while the turn runs, however long: git may clear out unreferenced commits.
    await run(from.repo, ["update-ref", refOf({ threadId, seq: 0 }), start]);
  }

  private saveStart(threadId: string, start: Partial<TurnSnapshot>): void {
    this.store.saveTurnSnapshot({
      threadId, seq: 0, at: this.now(), repo: "", start: null, end: null, head: null, since: null, reopened: false, running: true,
      skipped: [], files: 0, added: 0, removed: 0, prompt: null, problem: null, ...start,
    });
  }

  /** A turn is starting. */
  begin(threadId: string): void {
    const turn = { opened: false, touched: false };
    this.starting.set(threadId, turn);
    this.begun.add(threadId);
    this.enqueue(threadId, async () => {
      try {
        const open = this.store.turnSnapshot(threadId, 0);
        if (open?.start) {
          // Left open: this turn is being resumed, or the one before wasn't recorded or left work running
          // that may have changed files since.
          if (!turn.opened) this.store.saveTurnSnapshot({ ...open, since: open.running ? (open.since ?? "resumed") : "last-turn", running: true });
          return;
        }
        let problem: string | undefined;
        let late = false;
        let now;
        try {
          now = await this.capture(threadId, () => (late = turn.touched));
          if (!now) {
            if (this.folder(threadId)) this.saveStart(threadId, { problem: "The folder wasn’t a Git repository when this turn started." });
            return;
          }
          if (!late) return await this.open(threadId, now);
        } catch (err) {
          if (!(err instanceof NoSnapshot)) throw err;
          problem = err.message;
        }
        // Too slow: the agent may have changed files already. Where the last turn ended is the next
        // best, or the commit the thread's first turn started from.
        const last = this.store.turnSnapshots(threadId)[0];
        if (last?.end && existsSync(last.repo)) await this.open(threadId, { ...last, skipped: last.skipped.filter((f) => !f.gone), tree: `${last.end}^{tree}` }, { since: "last-turn" });
        else if (now?.head) await this.open(threadId, { ...now, tree: `${now.head}^{tree}` }, { since: "commit" });
        else this.saveStart(threadId, { problem: problem ?? "The agent was already working before Nimis could record how the folder started." });
      } catch (err) {
        this.saveStart(threadId, { problem: err instanceof NoSnapshot ? err.message : GIT_FAILED });
        throw err;
      } finally {
        if (this.starting.get(threadId) === turn) this.starting.delete(threadId);
      }
    });
  }

  /** The turn that began isn't coming after all. */
  cancel(threadId: string): void {
    this.enqueue(threadId, async () => {
      const open = this.store.turnSnapshot(threadId, 0);
      if (open?.running) this.store.saveTurnSnapshot({ ...open, running: false });
    });
  }

  /** The agent is using a tool that can change files, so what the folder holds may no longer be what the turn started with. */
  touched(threadId: string): void {
    const turn = this.starting.get(threadId);
    if (turn) turn.touched = true;
  }

  /**
   * The turn ended, with the event `seq`. `working`: background work it started carries on, so what
   * changes from here on is counted with the next turn.
   */
  end(threadId: string, seq: number, working = false): void {
    const reopened = !this.begun.has(threadId);
    this.enqueue(threadId, async () => {
      const open = this.store.turnSnapshot(threadId, 0);
      if (!open?.running) return; // A session can fail while it's idle.
      // Nimis quit before it could note that it had recorded this one.
      if (this.store.turnSnapshot(threadId, seq)) return this.store.saveTurnSnapshot({ ...open, running: false });
      const turn: TurnSnapshot = {
        ...open, seq, at: this.now(), reopened, running: false, skipped: [], prompt: this.store.turnPrompt(threadId, seq), problem: null,
      };
      const updated = () => this.emit({ type: "turn-changes-updated", threadId });
      let now;
      try {
        now = await this.capture(threadId, () => {
          if (this.starting.get(threadId)?.touched) throw new NoSnapshot("The next turn was already changing files before Nimis could record how this one ended.");
        });
        if (!now) {
          if (open.start && this.store.hasThread(threadId)) {
            this.store.saveTurnSnapshot({ ...turn, problem: "The folder was gone, or no longer a Git repository, when this turn ended." });
            updated();
          }
          return await this.remove([open]);
        }
        // Another repository can be at the same path too, if it was made anew.
        if (turn.repo !== now.repo || (turn.start && !(await hasCommit(now.repo, turn.start)))) turn.start = null;
        turn.repo = now.repo;
        turn.head = now.head;
        // Kept even if the turn can't be shown: the next one may have to count from here.
        turn.end = await commitTree(now.repo, now.tree, [now.head, turn.start], `Nimis snapshot: thread ${threadId}, end of turn ${seq}`);
        if (turn.start) await this.compare(turn, open.skipped, now);
        else turn.problem = open.problem ?? "The folder was in another repository when this turn started.";
        if (this.stopped || !this.store.hasThread(threadId)) return;
        // Saved before its ref is made, so no ref is ever left that nothing knows to delete.
        this.store.saveTurnSnapshot(turn);
        await run(now.repo, ["update-ref", refOf(turn), turn.end]);
        updated();
      } catch (err) {
        if (this.stopped || !this.store.hasThread(threadId)) return;
        // The start stays open, so the next turn covers this one's changes too.
        Object.assign(turn, { end: null, skipped: [], problem: err instanceof NoSnapshot ? err.message : GIT_FAILED });
        this.store.saveTurnSnapshot(turn);
        this.store.saveTurnSnapshot({ ...open, running: false });
        updated();
        if (err instanceof NoSnapshot) return;
        throw err;
      }
      const next = this.starting.get(threadId);
      if (next || working) {
        // The next turn starts from here: at once, or once the background work reports.
        await this.open(threadId, now, { running: !!next });
        if (next) next.opened = true;
      } else await this.remove([open]);
      const stale = this.stale(threadId);
      if (!stale.length) return;
      await this.remove(stale);
      updated();
    });
  }

  /**
   * Keeps what the checkout holds, as the start of the turn in progress, before a rollback changes its
   * files. If Nimis closes during that, Store.brokenRollbacks finds it.
   */
  async hold(threadId: string, from: { repo: string; head: string | null; start: string; skipped: SkippedFile[]; index: string | null; after: string }): Promise<void> {
    this.saveStart(threadId, { repo: from.repo, start: from.start, head: from.head, skipped: from.skipped, running: false, rollback: { index: from.index, skipped: from.skipped, after: from.after } });
    await run(from.repo, ["update-ref", refOf({ threadId, seq: 0 }), from.start]);
  }

  /** A rollback stopped before it changed anything, or put it all back: what `hold` kept isn't needed. */
  async release(threadId: string): Promise<void> {
    const held = this.store.turnSnapshot(threadId, 0);
    if (held) await this.remove([held]);
  }

  /**
   * Records what the rollback at `seq` changed, from what `hold` kept to what the checkout holds now. It
   * keeps the time of `hold`, since another thread's work from then on isn't the rollback's.
   */
  async rolledBack(threadId: string, seq: number): Promise<void> {
    const held = this.store.turnSnapshot(threadId, 0);
    if (!held?.start) return;
    const turn: TurnSnapshot = { ...held, seq, running: false, skipped: [], since: "rollback" };
    try {
      const now = await this.capture(threadId);
      if (!now || now.repo !== turn.repo) throw new NoSnapshot("The folder was gone when this was recorded.");
      const end = await commitTree(now.repo, now.tree, [now.head, held.start], `Nimis snapshot: thread ${threadId}, after rolling back`);
      Object.assign(turn, { end, head: now.head, problem: null });
      await this.compare(turn, held.skipped, now);
    } catch (err) {
      turn.end = null;
      turn.problem = err instanceof NoSnapshot ? err.message : GIT_FAILED;
    }
    // Its start is kept for Undo even if the end wasn't recorded.
    try {
      if (this.store.hasThread(threadId)) {
        this.store.saveTurnSnapshot(turn);
        await run(turn.repo, ["update-ref", refOf(turn), turn.end ?? held.start]);
      }
      await this.remove([held]);
    } catch (err) {
      // The files and the conversation are fine. What `hold` kept stays, with its ref, so the next start tries again.
      console.warn(`[nimis] Couldn't record the rollback of thread ${threadId}: ${err instanceof Error ? err.message : err}`);
    }
    this.emit({ type: "turn-changes-updated", threadId });
  }

  /** Fills in what changed between a turn's start and its end, which `now` is. */
  private async compare(turn: TurnSnapshot, skippedBefore: SkippedFile[], now: { cwd: string; skipped: SkippedFile[] }): Promise<void> {
    turn.skipped.push(...(await compareSkipped(now.cwd, skippedBefore, now.skipped)));
    // A file that became ignored is missing from the end, though nobody deleted it.
    const files = await turnFiles(turn);
    for (const { status, path } of files) {
      const info = status === "deleted" && (await lstat(join(now.cwd, path)).catch(() => null));
      if (info && info.isFile()) turn.skipped.push({ path, size: info.size, mtimeMs: info.mtimeMs, changed: false, gone: true });
    }
    Object.assign(turn, sumChanges(without(turn, files)));
  }

  /** Deletes snapshots and their refs; git clears out what they held in its own time. */
  private async remove(turns: TurnSnapshot[]): Promise<void> {
    for (const repo of new Set(turns.map((t) => t.repo))) {
      const group = turns.filter((t) => t.repo === repo);
      try {
        // A repository that's gone took its refs with it.
        if (repo && existsSync(repo)) await run(repo, ["update-ref", "--stdin"], undefined, group.map((t) => `delete ${refOf(t)}\n`).join(""));
        this.store.deleteTurnSnapshots(group);
      } catch (err) {
        if (this.stopped) return;
        // Kept on record, so the next cleanup tries again.
        console.warn(`[nimis] Couldn't delete turn snapshots in ${repo}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** The snapshots of deleted threads, of turns past KEEP_TURNS and of ones older than KEEP_MS, the start of one that never came included. */
  private stale(threadId?: string): TurnSnapshot[] {
    return this.store.staleTurnSnapshots(KEEP_TURNS, this.now() - KEEP_MS, threadId);
  }

  clean(): void {
    // Behind whatever a deleted thread's last turn is still recording.
    for (const id of new Set(this.stale().map((t) => t.threadId))) this.cleanThread(id);
  }

  cleanThread(threadId: string): void {
    this.enqueue(threadId, async () => this.remove(this.stale(threadId)));
  }

  /** The thread's finished turns, newest first. */
  list(threadId: string): TurnChanges[] {
    return this.store.turnSnapshots(threadId).map(({ seq, at, files, added, removed, prompt, problem, since, reopened, skipped }) => ({
      seq, at, files, added, removed, prompt, problem, since, reopened, skipped: skipped.filter((f) => f.changed).length,
    }));
  }

  private turn(threadId: string, seq: number): TurnSnapshot {
    const turn = this.store.turnSnapshot(threadId, seq);
    if (!turn || !seq) throw Error("This turn's changes are no longer kept.");
    if (turn.problem) throw Error(`This turn's changes weren't recorded. ${turn.problem}`);
    if (!existsSync(turn.repo)) throw Error("The repository isn't there any more.");
    return turn;
  }

  async files(threadId: string, seq: number) {
    const turn = this.turn(threadId, seq);
    const left = turn.skipped.filter((f) => f.changed).map((f) => f.path);
    return {
      files: await turnFiles(turn),
      revision: turn.end!,
      ...(left.length && { warning: `Also changed, but over 10 MB or unreadable, so not shown: ${left.slice(0, 5).join(", ")}${left.length > 5 ? ` and ${left.length - 5} more` : ""}.` }),
    };
  }

  /** The turn's changed files as reviewFile reads them. */
  async entries(threadId: string, seq: number) {
    const turn = this.turn(threadId, seq);
    return { cwd: turn.repo, files: without(turn, await reviewEntries(turn.repo, turn.start!, turn.end!)) };
  }

  async diff(threadId: string, seq: number, path: string): Promise<string> {
    const turn = this.turn(threadId, seq);
    const file = (await turnFiles(turn)).find((f) => f.path === path);
    if (!file) throw Error(`${path} isn't one of this turn's changes.`);
    return fileDiff(turn.repo, turn.start, "committed", file, turn.end!);
  }

  /** Resolves once nothing is being recorded; for tests. */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.all(this.work.values());
  }

  stop(): void {
    this.stopped = true;
  }
}

/** Leaves out files a snapshot couldn't hold: they'd look added or deleted when only one end has them. */
function without<T extends { path: string }>(turn: TurnSnapshot, files: T[]): T[] {
  const skipped = new Set(turn.skipped.map((f) => f.path));
  return skipped.size ? files.filter((f) => !skipped.has(f.path)) : files;
}

async function turnFiles(turn: TurnSnapshot): Promise<FileChange[]> {
  return without(turn, await diffFiles(turn.repo, [turn.start!, turn.end!]));
}
