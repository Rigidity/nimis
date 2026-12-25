// Watching the checks on a branch or commit, such as main after a merge: the thread that asked hears once
// how they ended, or that they didn't. They're read along with linked PRs (see LinkStatus.refreshNow), so
// there's no timer here, and kept in the store, so they outlive restarts and sessions.

import type { Thread } from "@shared/types";
import type { Store } from "./db";
import type { CommitChecks, GitHubAnswer, GitHubQuery } from "./github";
import type { WatchItem } from "./watchDelivery";
import { truncate } from "./titler";

/** How long checks may take to appear on a commit, and to end once watched. */
const APPEAR_MS = 15 * 60_000;
const FINISH_MS = 3 * 60 * 60_000;
/**
 * Checks count as settled only once a second look, at least this long after the first, says the same: a
 * workflow's next job starts only as the last one ends, so between them nothing seems to run.
 */
const CONFIRM_MS = 30_000;
/** Past FINISH_MS, how many looks in a row must fail before it gives up: after a sleep the first ones often do. */
const MAX_MISSES = 10;
const MAX_WATCHES = 10;
const MAX_NAMES = 10;
const KEY = "checkWatches.v1";

interface CheckWatch {
  owner: string;
  repo: string;
  /** Null for a commit, which is `head`. */
  branch: string | null;
  /** What GitHub is asked for. */
  expression: string;
  since: number;
  head: string;
  /** When it was first seen at `head`. */
  headSince: number;
  /** The head it was asked about, once the branch has moved on from it. */
  first?: string;
  /** How the last look found the checks ended. */
  ended?: { how: Ending; at: number };
  misses?: number;
  fromUpdates?: true;
}

type Ending = "passed" | "failed" | "cancelled" | "gone";

export interface CheckWatchesHost {
  now(): number;
  /** Asks GitHub now, or rejects with why it can't. */
  lookUp(query: GitHubQuery, cwd: string): Promise<GitHubAnswer>;
  /** Whether the thread takes news now: it's neither settled nor snoozed. */
  ready(id: string): boolean;
  /** Whether only GitHub updates led to the thread's turn, so what it asks for stays as quiet. */
  fromUpdates(id: string): boolean;
  /** Throws if the thread can't be told now. */
  deliver(id: string, item: WatchItem): void;
}

const short = (watch: CheckWatch) => `${watch.repo}@${watch.branch ?? watch.head}`;
const place = (watch: CheckWatch) => short(watch) + (watch.branch === null ? "" : ` at ${watch.head}`);
const names = (list: string[]) => list.slice(0, MAX_NAMES).map((name) => JSON.stringify(truncate(name.replace(/\s+/g, " ").trim(), 80))).join(", ")
  + (list.length > MAX_NAMES ? ` and ${list.length - MAX_NAMES} more` : "");

function parseTarget(target: string, defaultRepo: string | null) {
  const [, repo = defaultRepo, named] = /^(?:([\w.-]+\/[\w.-]+)@)?(.*)$/s.exec(target.trim())!;
  const ref = named.replace(/^refs\/heads\//, "");
  // Git's own rules for a branch's name, so nothing else can be asked for.
  if (!/^[^\s~^:?*[\\\p{Cc}]{1,250}$/u.test(ref) || /\.\.|@\{|^[-/]/.test(ref)) throw new Error("Give a branch or commit SHA, or owner/repo@either.");
  if (!repo) throw new Error(`This project has no GitHub repository. Give owner/repo@${ref}.`);
  return { repo, ref };
}

function ending(commit: CommitChecks | null): Ending | null {
  if (!commit) return "gone";
  if (commit.running || (commit.checks !== "passing" && commit.checks !== "failing")) return null;
  if (commit.checks === "passing") return "passed";
  return commit.cancelled.length && !commit.failed.length ? "cancelled" : "failed";
}

/** The checks threads watch. */
export class CheckWatches {
  private watches: CheckWatch[];

  constructor(private store: Pick<Store, "getThread" | "getValue" | "setSetting">, private host: CheckWatchesHost) {
    this.watches = (store.getValue<CheckWatch[]>(KEY) ?? []).filter(({ owner }) => store.getThread(owner));
  }

  private save(watches = this.watches): void {
    this.watches = watches;
    this.store.setSetting(KEY, watches);
  }

  list(owner: string): { checks: string; head: string }[] {
    return this.watches.filter((w) => w.owner === owner).map((w) => ({ checks: short(w), head: w.head }));
  }

  forgetThread(owner: string): void {
    if (this.watches.some((w) => w.owner === owner)) this.save(this.watches.filter((w) => w.owner !== owner));
  }

  /** Watches `target`'s checks for the thread, in place of an earlier watch of the same, and returns what to tell its agent. */
  async watch({ id: owner, cwd }: Thread, target: string, defaultRepo: string | null, signal?: AbortSignal): Promise<string> {
    const { repo, ref } = parseTarget(target, defaultRepo);
    // A branch's name can look like a short SHA, but not like a whole one.
    const commit = /^[0-9a-f]{40}$/i.test(ref);
    const branch = "refs/heads/" + ref;
    const expressions = commit ? [ref] : /^[0-9a-f]{7,39}$/i.test(ref) ? [branch, ref] : [branch];
    const fromUpdates = this.host.fromUpdates(owner);
    let commits: GitHubAnswer["commits"];
    try {
      ({ commits } = await this.host.lookUp({ repo, numbers: [], heads: [], commits: expressions }, cwd));
    } catch (err) {
      throw new Error(`Couldn't check GitHub: ${err instanceof Error ? err.message : err}`);
    }
    signal?.throwIfAborted();
    const expression = expressions.find((e) => commits?.[e]);
    const found = expression && commits![expression];
    if (!found) throw new Error(expressions.some((e) => commits?.[e] === undefined) ? "GitHub couldn't read those checks. Try again." : `${repo} has no branch or commit ${ref}.`);
    if (!this.store.getThread(owner)) throw new Error("Thread unavailable.");
    const now = this.host.now();
    const how = ending(found);
    const watch: CheckWatch = {
      owner, repo, branch: expression === branch ? ref : null, expression: expression === branch ? branch : found.oid, since: now, head: found.oid, headSince: now,
      ...(how && { ended: { how, at: now } }), ...(fromUpdates && { fromUpdates }),
    };
    const others = this.watches.filter((w) => !this.same(w, owner, repo, watch.branch ?? watch.head));
    if (others.filter((w) => w.owner === owner).length >= MAX_WATCHES) throw new Error(`You can watch the checks of at most ${MAX_WATCHES} branches and commits. Use unwatch_thread first.`);
    this.save([...others, watch]);
    return `Watching the checks on ${short(watch)}${watch.branch === null ? "" : `, now at ${watch.head}`}. You'll get one update.`;
  }

  /** Stops the thread watching `target`'s checks; whether it was. */
  unwatch(owner: string, target: string, defaultRepo: string | null): boolean {
    const { repo, ref } = parseTarget(target, defaultRepo);
    const kept = this.watches.filter((w) => !this.same(w, owner, repo, ref));
    if (kept.length === this.watches.length) return false;
    this.save(kept);
    return true;
  }

  private same(watch: CheckWatch, owner: string, repo: string, ref: string): boolean {
    return watch.owner === owner && watch.repo.toLowerCase() === repo.toLowerCase()
      && (watch.branch === null ? ref.length >= 7 && watch.head.startsWith(ref.toLowerCase()) : watch.branch === ref);
  }

  /** The watches to ask GitHub about now. */
  due(): readonly CheckWatch[] {
    return this.watches.filter(({ owner }) => this.host.ready(owner));
  }

  /** Takes in what GitHub answered (by lowercase repository) about the watches that were `due` when it was asked. */
  observe(due: readonly CheckWatch[], answers: ReadonlyMap<string, GitHubAnswer>): void {
    if (!due.length) return;
    // One cancelled or replaced meanwhile isn't there any more.
    for (const watch of due) {
      if (!this.watches.includes(watch) || !this.host.ready(watch.owner)) continue;
      const report = this.look(watch, answers.get(watch.repo.toLowerCase())?.commits?.[watch.expression]);
      if (report && this.tell(watch, report)) this.watches = this.watches.filter((w) => w !== watch);
    }
    this.save();
  }

  /** Updates the watch from a commit, null for one that's gone or undefined if GitHub didn't say. Returns the report once it's over. */
  private look(watch: CheckWatch, commit: CommitChecks | null | undefined): { line: string; ok?: true } | undefined {
    const now = this.host.now();
    const late = now - watch.since >= FINISH_MS;
    // @prompt Watched checks
    const over = "No longer watching.";
    if (commit === undefined) {
      watch.misses = (watch.misses ?? 0) + 1;
      return late && watch.misses >= MAX_MISSES ? { line: `Nimis couldn't reach GitHub for the checks on ${place(watch)}. ${over}` } : undefined;
    }
    delete watch.misses;
    if (commit && commit.oid !== watch.head) {
      watch.first ??= watch.head;
      Object.assign(watch, { head: commit.oid, headSince: now });
      delete watch.ended;
    }
    const moved = watch.first ? ` The branch moved on from ${watch.first} before its checks were done.` : "";
    const how = ending(commit);
    if (how) {
      if (watch.ended?.how !== how) watch.ended = { how, at: now };
      if (now - watch.ended.at < CONFIRM_MS) return;
      if (!commit) return { line: `${short(watch)} is gone from GitHub, last seen at ${watch.head}, before its checks settled. ${over}` };
      const failed = commit.failed.length ? `: ${names(commit.failed)}.` : ". GitHub didn't name which.";
      const cancelled = commit.cancelled.length ? ` Cancelled: ${names(commit.cancelled)}.` : "";
      switch (how) {
        case "passed": return { line: `Checks passed on ${place(watch)}.${moved}`, ok: true };
        case "cancelled": return { line: `Checks on ${place(watch)} were cancelled, not failed: ${names(commit.cancelled)}. A newer push often does that.${moved}` };
        default: return { line: `Checks failed on ${place(watch)}${failed}${cancelled}${moved}` };
      }
    }
    delete watch.ended;
    if (commit?.checks === null && now - watch.headSince >= APPEAR_MS) return { line: `No checks appeared on ${place(watch)} within 15 minutes.${moved} ${over}` };
    if (!late) return;
    const failed = commit?.failed.length ? ` Failed so far: ${names(commit.failed)}.` : "";
    return { line: `Checks on ${place(watch)} haven't finished after 3 hours, with ${commit?.running ?? 0} still running.${failed}${moved} ${over}` };
    // @endprompt
  }

  private tell(watch: CheckWatch, { line, ok }: { line: string; ok?: true }): boolean {
    try {
      this.host.deliver(watch.owner, { checks: true, event: "finished", source: `checks:${watch.repo.toLowerCase()}@${watch.expression}`, key: line, line, urgent: !ok,
        ...(watch.fromUpdates && { fromUpdates: true }) });
      return true;
    } catch (err) {
      console.warn(`[nimis] Couldn't tell thread ${watch.owner} about the checks it watches: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }
}
