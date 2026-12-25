// Watching the checks on a branch or commit, such as main after a merge: the thread that asked hears once
// how they ended, or that they didn't. They're read along with linked PRs (see LinkStatus.refreshNow), so
// there's no timer here, and kept in the store, so they outlive restarts and sessions.

import type { Store } from "./db";
import type { CommitChecks, GitHubAnswer, GitHubQuery } from "./github";
import type { WatchItem } from "./watchDelivery";
import { errorMessage } from "./errorMessage";
import { truncate } from "./titler";

/** How long checks may take to appear on a commit, and to end, in time spent watching. */
const APPEAR_MS = 15 * 60_000;
const FINISH_MS = 3 * 60 * 60_000;
/** The most one look adds to that time: while the computer sleeps or the thread is snoozed or settled, nobody watches. */
const MAX_LOOK_MS = 5 * 60_000;
/**
 * Checks count as settled only once a second look, at least this long after the first, says the same: a
 * workflow's next job starts only as the last one ends, so between them nothing seems to run.
 */
const CONFIRM_MS = 30_000;
const MAX_WATCHES = 10;
const MAX_NAMES = 10;
const KEY = "checkWatches.v1";
const BRANCH = "refs/heads/";

interface CheckWatch {
  owner: string;
  repo: string;
  /** What GitHub is asked for: "refs/heads/main", or a commit's whole SHA. */
  expression: string;
  head: string;
  /** The head it was asked about, once the branch has moved on from it. */
  first?: string;
  /** Time spent watching, up to the last look, and how much of it before `head` came. */
  waited: number;
  waitedBefore: number;
  lookedAt: number;
  /** How the checks ended, and when a look first found that. */
  ended?: { how: Ending; at: number };
  fromUpdates?: true;
}

type Ending = "passed" | "failed" | "cancelled" | "gone";
type Outcome = Ending | "missing" | "unfinished";

export interface CheckWatchesHost {
  now(): number;
  /** The GitHub repository of the thread's project, if it has one. */
  defaultRepo(id: string): Promise<string | null>;
  /** Asks GitHub now, or rejects with why it can't. */
  lookUp(query: GitHubQuery, cwd: string): Promise<GitHubAnswer>;
  /** Whether the thread takes news now: it's neither settled nor snoozed. */
  ready(id: string): boolean;
  /** Whether only GitHub updates led to the thread's turn, so what it asks for stays as quiet. */
  fromUpdates(id: string): boolean;
  /** Throws if the thread can't be told now. */
  deliver(id: string, items: WatchItem[]): void;
}

const isCommit = (watch: CheckWatch) => !watch.expression.startsWith(BRANCH);
const label = (watch: CheckWatch) => `${watch.repo}@${watch.expression.replace(BRANCH, "")}`;

// @prompt Watched checks
function report(watch: CheckWatch, how: Outcome, commit?: CommitChecks | null): string {
  const place = label(watch) + (isCommit(watch) ? "" : ` at ${watch.head}`);
  const names = (list: string[]) => list.slice(0, MAX_NAMES).map((name) => JSON.stringify(truncate(name.replace(/\s+/g, " ").trim(), 80))).join(", ")
    + (list.length > MAX_NAMES ? ` and ${list.length - MAX_NAMES} more` : "");
  const failed = commit?.failed.length ? ` Failed: ${names(commit.failed)}.` : "";
  const cancelled = commit?.cancelled.length ? ` Cancelled: ${names(commit.cancelled)}.` : "";
  const more = commit?.more ? " Nimis read only the first 100 checks, so others may have failed or still be running." : "";
  const moved = watch.first ? ` The branch has moved on from ${watch.first}.` : "";
  const said = {
    passed: `Checks passed on ${place}.`,
    failed: `Checks failed on ${place}.${failed}${cancelled}${more}`,
    cancelled: `Checks on ${place} were cancelled, not failed.${cancelled}${isCommit(watch) ? " A newer push often does that." : ""}`,
    gone: `${label(watch)} is gone from GitHub, last seen at ${watch.head}.`,
    missing: `No checks appeared on ${place} within 15 minutes.`,
    unfinished: `Nimis didn't see the checks on ${place} finish in 3 hours of watching.${commit ? "" : " GitHub couldn't be reached at the last look."}${failed}${more}`,
  }[how];
  return `${said}${moved} No longer watching.`;
}
// @endprompt

function parseTarget(target: string, defaultRepo: string | null) {
  const [, repo = defaultRepo, named] = /^(?:([\w.-]+\/[\w.-]+)@)?(.*)$/s.exec(target.trim())!;
  const ref = named.replace(BRANCH, "");
  // Git's own rules for a branch's name, so nothing else can be asked for.
  if (!/^[^\s~^:?*[\\\p{Cc}]{1,250}$/u.test(ref) || /\.\.|@\{|^[-/]/.test(ref)) throw new Error("Give a branch or commit SHA, or owner/repo@either.");
  if (!repo) throw new Error(`This project has no GitHub repository. Give owner/repo@${ref}.`);
  return { repo, ref };
}

function ending(commit: CommitChecks | null): Ending | null {
  if (!commit) return "gone";
  if (commit.running || (commit.checks !== "passing" && commit.checks !== "failing")) return null;
  if (commit.checks === "passing") return "passed";
  // Among checks that weren't read, one may have failed.
  return commit.cancelled.length && !commit.failed.length && !commit.more ? "cancelled" : "failed";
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
    return this.watches.filter((w) => w.owner === owner).map((w) => ({ checks: label(w), head: w.head }));
  }

  forgetThread(owner: string): void {
    if (this.watches.some((w) => w.owner === owner)) this.save(this.watches.filter((w) => w.owner !== owner));
  }

  /** Watches `target`'s checks for the thread, in place of an earlier watch of the same, and returns what to tell its agent. */
  async watch(owner: string, target: string, signal?: AbortSignal): Promise<string> {
    const { repo, ref } = parseTarget(target, await this.host.defaultRepo(owner));
    // A branch's name can look like a SHA.
    const expressions = /^[0-9a-f]{7,40}$/i.test(ref) ? [BRANCH + ref, ref] : [BRANCH + ref];
    const fromUpdates = this.host.fromUpdates(owner);
    let commits: GitHubAnswer["commits"];
    try {
      ({ commits } = await this.host.lookUp({ repo, numbers: [], heads: [], commits: expressions }, this.store.getThread(owner)?.cwd ?? ""));
    } catch (err) {
      throw new Error(`Couldn't check GitHub: ${errorMessage(err)}`);
    }
    signal?.throwIfAborted();
    const expression = expressions.find((e) => commits?.[e]);
    const found = expression && commits![expression];
    if (!found) throw new Error(expressions.some((e) => commits?.[e] === undefined) ? "GitHub couldn't read those checks. Try again." : `${repo} has no branch or commit ${ref}.`);
    if (!this.store.getThread(owner)) throw new Error("Thread unavailable.");
    const now = this.host.now();
    const how = ending(found);
    const watch: CheckWatch = {
      owner, repo, expression: expression.startsWith(BRANCH) ? expression : found.oid, head: found.oid, waited: 0, waitedBefore: 0, lookedAt: now,
      ...(how && { ended: { how, at: now } }), ...(fromUpdates && { fromUpdates }),
    };
    const others = this.watches.filter((w) => w.owner !== owner || w.repo.toLowerCase() !== repo.toLowerCase() || w.expression !== watch.expression);
    if (others.filter((w) => w.owner === owner).length >= MAX_WATCHES) throw new Error(`You can watch the checks of at most ${MAX_WATCHES} branches and commits. Use unwatch_thread first.`);
    this.save([...others, watch]);
    return `Watching the checks on ${label(watch)}${isCommit(watch) ? "" : `, now at ${watch.head}`}. You'll get one update.`;
  }

  /** Stops the thread watching `target`'s checks; whether it was. */
  async unwatch(owner: string, target: string): Promise<boolean> {
    const { repo, ref } = parseTarget(target, await this.host.defaultRepo(owner));
    const kept = this.watches.filter((w) => w.owner !== owner || w.repo.toLowerCase() !== repo.toLowerCase()
      || !(isCommit(w) ? ref.length >= 7 && w.head.startsWith(ref.toLowerCase()) : w.expression === BRANCH + ref));
    if (kept.length === this.watches.length) return false;
    this.save(kept);
    return true;
  }

  /** The watches to ask GitHub about now. */
  due(): readonly CheckWatch[] {
    return this.watches.filter(({ owner }) => this.host.ready(owner));
  }

  /** Takes in what GitHub answered (by lowercase repository) about the watches that were `due` when it was asked. */
  observe(due: readonly CheckWatch[], answers: ReadonlyMap<string, GitHubAnswer>): void {
    if (!due.length) return;
    // By thread, as each hears of all of its own at once.
    const over = new Map<string, { watch: CheckWatch; item: WatchItem }[]>();
    // One cancelled or replaced meanwhile isn't there any more.
    for (const watch of due) {
      if (!this.watches.includes(watch) || !this.host.ready(watch.owner)) continue;
      const commit = answers.get(watch.repo.toLowerCase())?.commits?.[watch.expression];
      const how = this.look(watch, commit);
      if (!how) continue;
      const line = report(watch, how, commit);
      const item: WatchItem = { checks: true, event: "finished", source: `checks:${label(watch)}`, key: line, line, urgent: how !== "passed", ...(watch.fromUpdates && { fromUpdates: true }) };
      over.set(watch.owner, [...(over.get(watch.owner) ?? []), { watch, item }]);
    }
    for (const [owner, ended] of over) {
      const told = this.tell(owner, ended.map(({ item }) => item));
      // One that can't be told (its thread's folder is gone, say) isn't tried for ever.
      this.watches = this.watches.filter((w) => !ended.some(({ watch }) => watch === w && (told || w.waited >= 2 * FINISH_MS)));
    }
    this.save();
  }

  /** Updates the watch from a commit, null for one that's gone or undefined if GitHub didn't say. Returns how it went once it's over. */
  private look(watch: CheckWatch, commit: CommitChecks | null | undefined): Outcome | undefined {
    const now = this.host.now();
    watch.waited += Math.max(0, Math.min(now - watch.lookedAt, MAX_LOOK_MS));
    watch.lookedAt = now;
    const late = watch.waited >= FINISH_MS;
    if (commit === undefined) return late ? "unfinished" : undefined;
    if (commit && commit.oid !== watch.head) {
      watch.first ??= watch.head;
      watch.head = commit.oid;
      watch.waitedBefore = watch.waited;
      delete watch.ended;
    }
    const how = ending(commit);
    if (how) {
      if (watch.ended?.how !== how) watch.ended = { how, at: now };
      return now - watch.ended.at >= CONFIRM_MS ? how : undefined;
    }
    delete watch.ended;
    if (commit?.checks === null && watch.waited - watch.waitedBefore >= APPEAR_MS) return "missing";
    return late ? "unfinished" : undefined;
  }

  private tell(owner: string, items: WatchItem[]): boolean {
    try {
      this.host.deliver(owner, items);
      return true;
    } catch (err) {
      console.warn(`[nimis] Couldn't tell thread ${owner} about the checks it watches: ${errorMessage(err)}`);
      return false;
    }
  }
}
