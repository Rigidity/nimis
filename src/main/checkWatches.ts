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

export interface CheckWatch {
  /** Set only for routine SHA watches registered on a unique open PR head. */
  pull?: number;
  exact?: boolean;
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
  /** A cancelled or inconclusive watch cannot finish pending PR work. */
  abandon(id: string): void;
  queued(): CheckWatch[];
  withdraw(watch: CheckWatch): boolean;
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
  const more = commit?.uncertain ? " GitHub returned incomplete check details." : commit?.more ? " Nimis read only the first 100 checks, so others may have failed or still be running." : "";
  const moved = watch.first ? ` The branch has moved on from ${watch.first}.` : "";
  const said = {
    passed: `Checks passed on ${place}.`,
    failed: `Checks failed on ${place}.${failed || cancelled}${more}`,
    cancelled: `Checks on ${place} were cancelled, not failed.${cancelled}`,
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
  return commit.cancelled.length && !commit.failed.length && !commit.more && !commit.uncertain ? "cancelled" : "failed";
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
    if (this.history(owner).length) this.store.setSetting("superseded:" + owner, []);
    if (this.watches.some((w) => w.owner === owner)) this.save(this.watches.filter((w) => w.owner !== owner));
  }

  history(owner: string) {
    return this.store.getValue<{ checks: string; head: string; replacement: string; at: number }[]>("superseded:" + owner) ?? [];
  }

  /** Watches `target`'s checks for the thread, in place of an earlier watch of the same, and returns what to tell its agent. */
  async watch(owner: string, target: string, signal?: AbortSignal, exact = false): Promise<string> {
    const { repo, ref } = parseTarget(target, await this.host.defaultRepo(owner));
    // A branch's name can look like a SHA.
    const expressions = /^[0-9a-f]{7,40}$/i.test(ref) ? [BRANCH + ref, ref] : [BRANCH + ref];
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
    const prior = this.watches.find(w => w.owner === owner && w.repo.toLowerCase() === repo.toLowerCase() && isCommit(w) && w.head === found.oid);
    const pinned = !expression.startsWith(BRANCH) && (exact || prior?.exact);
    const watch: CheckWatch = {
      ...(!expression.startsWith(BRANCH) && (pinned ? { exact: true } : { pull: found.pull })),
      owner, repo, expression: expression.startsWith(BRANCH) ? expression : found.oid, head: found.oid, waited: 0, waitedBefore: 0, lookedAt: now,
      ...(how && { ended: { how, at: now } }),
    };
    const others = this.watches.filter((w) => w.owner !== owner || w.repo.toLowerCase() !== repo.toLowerCase() || w.expression !== watch.expression);
    if (others.filter((w) => w.owner === owner).length >= MAX_WATCHES) throw new Error(`You can watch the checks of at most ${MAX_WATCHES} branches and commits. Use unwatch_thread first.`);
    this.save([...others, watch]);
    return `Watching the checks on ${label(watch)}${isCommit(watch) ? "" : `, now at ${watch.head}`}. You'll get one update.${watch.pull ? " If cancelled after another push, tracking continues on PR #" + watch.pull + "." : ""}`;
  }

  /** Stops the thread watching `target`'s checks; whether it was. */
  async unwatch(owner: string, target: string): Promise<boolean> {
    const { repo, ref } = parseTarget(target, await this.host.defaultRepo(owner));
    const matches = (w: CheckWatch) => w.owner === owner && w.repo.toLowerCase() === repo.toLowerCase()
      && (isCommit(w) ? ref.length >= 7 && w.head.startsWith(ref.toLowerCase()) : w.expression === BRANCH + ref);
    const kept = this.watches.filter(w => !matches(w));
    let withdrawn = false;
    for (const watch of this.host.queued()) if (matches(watch) && this.host.withdraw(watch)) withdrawn = true;
    if (!withdrawn && kept.length === this.watches.length) return false;
    this.host.abandon(owner);
    this.save(kept);
    return true;
  }

  /** The watches to ask GitHub about now. */
  due(only?: Set<string>): readonly CheckWatch[] {
    const queued = this.host.queued();
    return (only ? queued.filter(w => only.has(w.owner)) : [...this.watches, ...queued]).filter(({ owner }) => this.host.ready(owner));
  }

  private follow(watch: CheckWatch, head: string) {
    const { owner, repo } = watch;
    const entry = { checks: label(watch), head: watch.head, replacement: head, at: this.host.now() };
    if (head !== watch.head) this.store.setSetting("superseded:" + owner, [entry, ...this.history(owner)].slice(0, 10));
    this.watches = this.watches.filter(w => w !== watch);
    const expression = isCommit(watch) ? head : watch.expression;
    if (this.watches.some(w => w.owner === owner && w.repo.toLowerCase() === repo.toLowerCase() && w.expression === expression)) return;
    this.watches.push({ ...watch, head, expression, first: isCommit(watch) || head === watch.head ? watch.first : watch.first ?? watch.head,
      waited: 0, waitedBefore: 0, lookedAt: entry.at, ended: undefined });
  }

  /** Takes in what GitHub answered (by lowercase repository) about the watches that were `due` when it was asked. */
  observe(due: readonly CheckWatch[], answers: ReadonlyMap<string, GitHubAnswer>): void {
    if (!due.length) return;
    // By thread, as each hears of all of its own at once.
    const over = new Map<string, { watch: CheckWatch; item: WatchItem }[]>();
    // One cancelled or replaced meanwhile isn't there any more.
    for (const watch of due) {
      if (!this.host.ready(watch.owner)) continue;
      const active = this.watches.includes(watch);
      const answer = answers.get(watch.repo.toLowerCase());
      const commit = answer?.commits?.[watch.expression];
      const replacement = watch.pull ? answer?.items[watch.pull]?.pr?.head : !isCommit(watch) ? commit?.oid : null;
      // Only a previously queued cancellation can be withdrawn. Ignore stale polls after edits or re-registration.
      if (!active) {
        if (!commit) continue;
        const stillCancelled = ending(commit) === "cancelled";
        if (stillCancelled && (!replacement || replacement === watch.head)) continue;
        if (commit.oid === watch.head && !commit.checks && !commit.running) continue;
        if (this.host.withdraw(watch)) this.follow(watch, stillCancelled && replacement ? replacement : commit.oid);
        continue;
      }
      const how = this.look(watch, commit);
      if (how === "cancelled" && replacement && replacement !== watch.head) {
        this.follow(watch, replacement);
        continue;
      }
      if (!how) continue;
      const line = report(watch, how, commit);
      const item: WatchItem = { checks: true, event: "finished", source: `checks:${label(watch)}`, key: line, line, urgent: how !== "passed" };
      if (how === "cancelled" && !watch.exact) item.cancellation = watch;
      over.set(watch.owner, [...(over.get(watch.owner) ?? []), { watch, item }]);
    }
    for (const [owner, ended] of over) {
      const told = this.tell(owner, ended.map(({ item }) => item));
      if (!told || ended.some(({ item }) => item.urgent)) this.host.abandon(owner);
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
