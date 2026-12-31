import type { PrActivity } from "@shared/notices";
import type { CheckWatches } from "./checkWatches";
import { prIdentity } from "@shared/workDecision";
import { isBusy, type PrStatus, type Settings, type Thread, type ThreadEvent, type ThreadLink } from "@shared/types";
import type { Store } from "./db";
import type { Desktops } from "./desktops";
import { errorMessage } from "./errorMessage";
import { diskPathKey, listWorktrees } from "./git";
import { type GitHubAnswer, type GitHubAsker, isIssueNumber } from "./github";
import { DONE_STATES, type FoundLink, githubLink, OPEN_STATES, parseGitHubRef } from "./links";
import { ciChanged, prActivity, prActivityMessage, reviewChanged, reviewPushMessage, withKnownConflicts, withPreviousCI } from "./prActivity";
import type { PrConflicts } from "./prConflicts";
import type { PrFollowUps } from "./prFollowUps";
import type { Settling } from "./settling";
import type { ThreadLinks } from "./threadLinks";
import type { WatchDelivery } from "./watchDelivery";

/** How often unsettled threads' GitHub links are checked (they're checked after each turn too). */
const GITHUB_POLL_MS = 60_000;
/**
 * How often instead while a linked open PR is in flux: checks running, or GitHub still working out
 * whether it conflicts. Never slower than the usual interval.
 */
const GITHUB_BUSY_POLL_MS = 20_000;
/**
 * How often instead while little of the gh user's GraphQL rate limit is left (see
 * GitHubAsker.lowOnQuota), with no quicker looks for PRs in flux. Never quicker than the usual interval.
 */
const GITHUB_LOW_QUOTA_POLL_MS = 180_000;

const WATCH_BASELINES = "watchBaselines.v1";

/** A message for a thread about its PR (see LinkStatus.prNotes), and the status it's measured from. */
interface PrNote {
  linkId: string;
  before: PrStatus;
  text: string;
}

/**
 * Skip finished links, except that a closed PR with automatic review can reopen.
 * An impossible number would fail the whole repository's query.
 */
function pollable(link: ThreadLink, verifyClosed = false): { repo: string; number: number } | null {
  const item = parseGitHubRef(link.ref);
  const mayReopen = link.state === "closed" && (verifyClosed || link.reviewHead !== undefined);
  return item && isIssueNumber(item.number) && (!DONE_STATES.has(link.state) || mayReopen) ? item : null;
}

export interface LinkStatusOptions {
  /** Overrides GITHUB_POLL_MS. 0 turns off the timer (and the check at startup); tests call refreshLinks() themselves. */
  githubPollIntervalMs?: number;
  /** Overrides GITHUB_BUSY_POLL_MS. */
  githubBusyPollIntervalMs?: number;
  /** Overrides GITHUB_LOW_QUOTA_POLL_MS. */
  githubLowQuotaPollIntervalMs?: number;
}

/** What checking links on GitHub needs from the rest of the backend. */
export interface LinkStatusHost {
  settings(): Settings;
  now(): number;
  quitting(): boolean;
  deleting(id: string): boolean;
  /** Saves the branch the thread's worktree is on, keeping `updatedAt` as it was. */
  setBranch(id: string, branch: string, updatedAt: number): void;
  /** Tells worker reviews which branch the thread's worktree is on: null if it's detached, undefined if git doesn't list it. */
  checkedOut(id: string, branch: string | null | undefined): void;
  inTurn(id: string): boolean;
  /** Whether the thread's session has yet to answer a message. */
  awaitingReply(id: string): boolean;
  hasActiveTasks(id: string): boolean;
  hasPendingApproval(id: string): boolean;
  queuePaused(id: string): boolean;
  /** Whether the thread waits to be resumed after a restart. */
  resuming(id: string): boolean;
  /** Whether the thread is switching to a new session. */
  handingOff(id: string): boolean;
  /** Whether a message from nimis could be sent to the thread now. */
  canTakeNote(thread: Thread): boolean;
  /** Whether a note on the thread's own PR can go into its running turn now. */
  newsCanJoin(id: string): boolean;
  /** Sends the thread a note from nimis, into its running turn if it can, or logs why it couldn't. `unread` runs if that turn ends before its agent reads it. */
  sendNote(id: string, text: string, unread: () => void): void;
  /** Starts a turn that reviews these PRs' new heads, and records them as reviewed. */
  startReview(id: string, text: string, changes: { link: ThreadLink; head: string }[]): void;
  appendEvent(id: string, event: ThreadEvent): void;
  /** Tells the windows the thread changed. */
  emitThread(id: string): void;
  /** PRs to ask about for the dashboard, whose threads may be settled or gone, each with a folder to ask from. */
  dashboardPrs(): { ref: string; cwd: string }[];
  /** How GitHub has one of them. */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state" | "pr">): void;
  /** Recheck a passing head that has had time for existing CI watches to report. */
  remindReady(link: ThreadLink): void;
  desktops(): Pick<Desktops, "reopenPrWatches">;
}

/** Keeps threads' links as GitHub has them, on a timer and when asked, and passes on what changed. */
export class LinkStatus {
  /**
   * PR links with news a thread couldn't be told yet (it was setting up, say), by link id: the status
   * that news is measured from. Persisted until a fresh observation clears it or the link is removed.
   */
  private untoldSince = new Map<string, PrStatus>();
  private heldConflictAlerts = new Map<string, string>();
  /** The GitHub check in progress, if any (see refreshLinks), and what's been asked for since it started. */
  private refreshing: Promise<void> | null = null;
  private refreshAll = false;
  private refreshWanted = new Set<string>();
  private refreshLinkedOnly = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** How often the timer looks at every thread's links (see scheduleRefresh); 0 with no timer. */
  private pollInterval = 0;
  /** When the timer's next look is due, and when it last looked at every thread's links. */
  private refreshDueAt = 0;
  private lastFullRefreshAt = 0;
  /**
   * Threads with an open PR in flux, as GitHub last answered: checks running, or whether it conflicts
   * not worked out yet (UNKNOWN, even while the link keeps the last known answer). The timer looks at
   * these more often.
   */
  private inFlux = new Set<string>();
  /** Give a watch, an ongoing review or a mark already on its way a full minute first. */
  private confirmed = new Map<string, string>();
  private passingSince = new Map<string, { head: string; at: number }>();
  /**
   * While GitHub is being asked, the links ("threadId lowercase-ref") changed meanwhile (detection saw
   * one merged, say): they know better than the answer, which is from before.
   */
  private changedDuringCheck: Set<string> | null = null;
  /**
   * The open (or unknown) GitHub links, by lowercase ref, of threads taken back from settled, until
   * GitHub has been asked about them. They went unchecked while settled, so a merge seen before then
   * may have happened then, and doesn't settle the thread again. A worker:watcher
   * key limits catch-up to one subscription when only the watcher was asleep.
   */
  private uncheckedSinceSettled = new Map<string, Set<string>>();

  constructor(
    private store: Pick<Store, "descendants" | "escalateConflict" | "getLink" | "getProject" | "getThread" | "getValue" | "hasThread" | "lastEventSequence" | "linksForThreads" | "listQueue" | "listThreads" | "resetConflict" | "saveLink" | "setSetting" | "watching">,
    private github: Pick<GitHubAsker, "ask" | "lowOnQuota" | "unavailable">,
    private links: Pick<ThreadLinks, "linkContext" | "saveLinks">,
    private conflicts: Pick<PrConflicts, "callOverForConflict" | "checkConflict" | "forgetConflict" | "handlesConflict" | "reportedConflict" | "reportUnrepaired" | "revision" | "mustWait">,
    private followUps: Pick<PrFollowUps, "get" | "pauseAll" | "routePrUpdate">,
    private delivery: Pick<WatchDelivery, "withdrawCancellations" | "gathers" | "held" | "releaseNews" | "sleeping" | "tellWatchers">,
    private settling: Pick<Settling, "aboutToSettle" | "confirmOnWake" | "settleWaiting" | "settlingOnWake">,
    private checkWatches: Pick<CheckWatches, "due" | "observe">,
    private options: LinkStatusOptions,
    private host: LinkStatusHost,
  ) {}

  /** Reads which issues and PRs GitHub hadn't answered about since their threads or watchers were reopened. */
  restoreBaselines(): void {
    for (const [key, refs] of this.store.getValue<[string, string[]][]>(WATCH_BASELINES) ?? []) {
      const [worker, watcher, location] = key.split(":");
      if (this.store.hasThread(worker) && (!watcher || location === "paired" || this.store.hasThread(watcher))) this.uncheckedSinceSettled.set(key, new Set(refs));
    }
  }

  /** Reads the news threads weren't told before a restart. */
  restoreUntold(): void {
    this.heldConflictAlerts = new Map(this.store.getValue<[string, string][]>("heldConflictAlerts") ?? []);
    this.untoldSince = new Map(this.store.getValue<[string, PrStatus][]>("untoldPr") ?? []);
  }

  /** Catches up on PRs merged while nimis was closed, then keeps checking. */
  start(): void {
    this.pollInterval = this.options.githubPollIntervalMs ?? GITHUB_POLL_MS;
    if (this.pollInterval > 0) this.scheduleRefresh(0);
  }

  stop(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
  }

  /** The issues and PRs (lowercase refs) GitHub hasn't answered about since a reopening, for a worker or for one watch (see uncheckedSinceSettled). */
  unchecked(key: string): ReadonlySet<string> | undefined {
    return this.uncheckedSinceSettled.get(key);
  }

  /** Something a check under way asked about changed (see changedDuringCheck), so its answer is out of date. */
  changed(key: string): void {
    this.changedDuringCheck?.add(key);
  }

  /** The thread was settled, so it isn't checked for now. */
  settled(id: string): void {
    this.changed(id);
    this.inFlux.delete(id);
  }

  /** The thread woke: a check under way is out of date for it, its workers and those it has held news about. */
  woke(id: string): void {
    this.changed(id);
    if (this.changedDuringCheck) {
      for (const child of this.store.descendants(id)) this.changedDuringCheck.add(child.id);
      for (const row of this.delivery.held) if (row.watcher === id && row.ref) this.changedDuringCheck.add(row.worker);
    }
  }

  /** The thread is being deleted, so it and its watches have nothing to catch up on. */
  forgetThread(threadId: string): void {
    const count = this.uncheckedSinceSettled.size;
    for (const key of this.uncheckedSinceSettled.keys()) {
      if (key.split(":").includes(threadId)) this.uncheckedSinceSettled.delete(key);
    }
    if (count !== this.uncheckedSinceSettled.size) this.saveWatchBaselines();
  }

  /** Whether the thread has news about its PRs it wasn't told. */
  owesNews(thread: Thread): boolean {
    return [...this.heldConflictAlerts.values()].includes(thread.id) || thread.links.some(l => this.untoldSince.has(l.id));
  }

  /** Has a later look tell the thread again what a report that never left its queue said. `status` is the link's now. */
  keepUntold(threadId: string, linkId: string, status: PrStatus, { failed, changesRequested, newThreads, conflicts }: PrActivity): void {
    const before = this.untoldSince.get(linkId) ?? status;
    this.untoldSince.set(linkId, {
      ...before, failed: before.failed.filter(c => !failed.some(f => c.name === f.name)),
      review: changesRequested ? null : before.review, unresolved: Math.max(0, before.unresolved - newThreads),
    });
    if (conflicts) this.heldConflictAlerts.set(linkId, threadId);
    this.store.setSetting("heldConflictAlerts", [...this.heldConflictAlerts]);
    this.store.setSetting("untoldPr", [...this.untoldSince]);
  }

  clearUntold(id: string): void {
    if (this.untoldSince.delete(id)) this.store.setSetting("untoldPr", [...this.untoldSince]);
  }

  /**
   * Has the links of a thread being taken back, and of those it watches, catch up. Returns what asks
   * GitHub, to call once the thread is taken back.
   */
  reopening(thread: Thread): () => void {
    const threadId = thread.id;
    // A conflict can have cleared and come back while GitHub wasn't asked.
    for (const link of thread.links) this.conflicts.forgetConflict(link.id);

    // Catch up at once, so a PR merged from here on (by the turn a reply starts, say) counts again.
    const unchecked = thread.links.filter((l) => pollable(l)).map((l) => l.ref.toLowerCase());
    if (unchecked.length) this.uncheckedSinceSettled.set(threadId, new Set(unchecked));
    // A watcher can have slept through changes on a worker that remained
    // active. Suppress only this subscription's first fresh PR observations.
    this.host.desktops().reopenPrWatches(threadId);
    const watched = this.store.watching(threadId, true)
      .filter(watch => watch.events.some(event => event.startsWith("pr")))
      .map(watch => watch.threadId);
    const catchUp = new Map<string, Set<string>>();
    for (const link of this.store.linksForThreads(watched)) {
      if (!pollable(link)) continue;
      const refs = catchUp.get(link.threadId) ?? new Set<string>();
      refs.add(link.ref.toLowerCase());
      catchUp.set(link.threadId, refs);
    }
    for (const [worker, refs] of catchUp) {
      const key = worker + ":" + threadId;
      this.changedDuringCheck?.add(key);
      this.uncheckedSinceSettled.set(key, refs);
    }
    if (unchecked.length || catchUp.size) this.saveWatchBaselines();
    this.changedDuringCheck?.add(threadId);
    return () => {
      if (unchecked.length) {
        // Get the linked PRs' state before a reply can merge one. Discovering
        // branch PRs can wait for the next regular refresh or the end of the turn.
        void this.refreshLinks(threadId, true);
      }
      for (const id of catchUp.keys()) void this.refreshLinks(id);
    };
  }

  /**
   * Sets the timer's next look at GitHub, `delay` from now: every thread's links once the usual
   * interval since the last full look is up, else just the threads in flux (see inFlux).
   */
  private scheduleRefresh(delay: number): void {
    this.refreshDueAt = Date.now() + delay;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const full = Date.now() >= this.lastFullRefreshAt + this.fullPollInterval();
      if (full) this.lastFullRefreshAt = Date.now();
      // A quick look set before the rate limit ran low isn't taken.
      const looks = full ? [this.refreshLinks()] : this.github.lowOnQuota ? [] : [...this.inFlux].map((id) => this.refreshLinks(id));
      void Promise.all(looks).finally(() => {
        if (!this.host.quitting()) this.scheduleRefresh(this.nextPollDelay());
      });
    }, delay);
    this.refreshTimer.unref?.();
  }

  /**
   * How long until the timer's next look: the next full one, or a quick one while a thread's PR is in
   * flux, unless little of the rate limit is left.
   */
  private nextPollDelay(): number {
    const full = Math.max(0, this.lastFullRefreshAt + this.fullPollInterval() - Date.now());
    return this.inFlux.size && !this.github.lowOnQuota ? Math.min(full, this.options.githubBusyPollIntervalMs ?? GITHUB_BUSY_POLL_MS) : full;
  }

  /** How long between the timer's looks at every thread's links: longer while little of the rate limit is left. */
  private fullPollInterval(): number {
    return this.github.lowOnQuota ? Math.max(this.pollInterval, this.options.githubLowQuotaPollIntervalMs ?? GITHUB_LOW_QUOTA_POLL_MS) : this.pollInterval;
  }

  /**
   * After a look the timer didn't start (after a turn, say), brings the timer's next look forward if
   * a PR has come into flux since it was set. While the timer's own look runs, it sets the next one itself.
   */
  private retimeRefresh(): void {
    if (!this.refreshTimer || this.host.quitting()) return;
    const delay = this.nextPollDelay();
    if (this.refreshDueAt - Date.now() <= delay) return;
    clearTimeout(this.refreshTimer);
    this.scheduleRefresh(delay);
  }

  /**
   * Asks GitHub about the GitHub links of every unsettled thread, or just `threadId`'s: their state,
   * title and kind (a "#12" linked as an issue may be a PR), skipping finished links except as in pollable.
   * Links the PRs opened from each thread's branch too, if automatic linking is on. Then settles
   * threads whose PRs were seen being merged or closed, once they're idle (see Settling.autoSettle). Checks
   * never overlap; one asked for meanwhile runs after. Never rejects.
   */
  refreshLinks(threadId?: string, linkedOnly = false): Promise<void> {
    if (this.host.quitting()) return Promise.resolve();
    if (threadId === undefined) this.refreshAll = true;
    else if (linkedOnly) this.refreshLinkedOnly.add(threadId);
    else this.refreshWanted.add(threadId);
    this.refreshing ??= this.refreshLoop();
    return this.refreshing;
  }

  private async refreshLoop(): Promise<void> {
    while (!this.host.quitting() && (this.refreshLinkedOnly.size || this.refreshAll || this.refreshWanted.size)) {
      // Reopened threads need their baseline before any queued Git lookups.
      const linkedOnly = this.refreshLinkedOnly.size > 0;
      const wanted = linkedOnly ? this.refreshLinkedOnly : this.refreshWanted;
      const only = !linkedOnly && this.refreshAll ? undefined : new Set(wanted);
      if (!linkedOnly) this.refreshAll = false;
      wanted.clear();
      try {
        await this.refreshNow(only, linkedOnly);
      } catch (err) {
        console.warn(`[nimis] Couldn't check linked issues and PRs: ${errorMessage(err)}`);
      }
      // Threads that were busy when their PRs were merged may be idle by now.
      this.settling.settleWaiting();
    }
    // In the same step as the last look, so a check asked for from now on starts a new loop.
    this.refreshing = null;
    this.retimeRefresh();
  }

  private async refreshNow(only: Set<string> | undefined, linkedOnly: boolean): Promise<void> {
    const threads = this.store.listThreads().filter((t) => t.settledAt === null && !this.host.deleting(t.id) && (!only || only.has(t.id)));
    // One local Git read per project, even when GitHub or automatic linking is off.
    const branches = new Map<string, Map<string, string | null>>();
    for (const thread of threads) {
      if (linkedOnly || !thread.worktreePath || !thread.branch) continue;
      const project = this.store.getProject(thread.projectId);
      if (!project) continue;
      let byPath = branches.get(project.path);
      if (!byPath) {
        const entries = await listWorktrees(project.path).catch(() => []);
        if (this.host.quitting()) return;
        byPath = new Map(entries.map((w) => [diskPathKey(w.path), w.branch]));
        branches.set(project.path, byPath);
      }
      const branch = byPath.get(diskPathKey(thread.worktreePath));
      // A different or unknown checkout permanently disqualifies this assignment,
      // even if a later refresh sees the original branch again.
      this.host.checkedOut(thread.id, branch);
      if (!branch || branch === thread.branch) continue;
      const latest = this.store.getThread(thread.id);
      if (latest?.worktreePath !== thread.worktreePath || this.host.deleting(thread.id)) continue;
      this.host.setBranch(thread.id, branch, latest.updatedAt);
    }
    // Active watches run on full polls. Revalidate queued cancellations on wake too.
    const checkWatches = linkedOnly ? [] : this.checkWatches.due(only);
    if (this.github.unavailable) {
      this.followUps.pauseAll(only);
      this.checkWatches.observe(checkWatches, new Map());
      if (checkWatches.length) this.delivery.releaseNews(new Set(), checkWatches);
      return;
    }
    const autoLink = !linkedOnly && this.host.settings().autoLink;
    // What to ask about each repository, by lowercase "owner/repo".
    const asks = new Map<string, { repo: string; cwd: string; numbers: Set<number>; heads: Set<string>; commits: Set<string> }>();
    const ask = (repo: string, cwd: string) => {
      const key = repo.toLowerCase();
      if (!asks.has(key)) asks.set(key, { repo, cwd, numbers: new Set(), heads: new Set(), commits: new Set() });
      return asks.get(key)!;
    };
    /** The threads asked about, with the repository their branch's PRs are in. */
    const asked = new Map<string, { branchRepo: string | null }>();
    for (const { id } of threads) {
      const thread = this.store.getThread(id);
      if (!thread || thread.settledAt !== null || this.host.deleting(id)) continue;
      const project = this.store.getProject(thread.projectId);
      if (!project) continue;
      for (const link of thread.links) {
        const verifyClosed = link.state === "closed" && (this.settling.settlingOnWake.has(id)
          || this.delivery.held.some(row => row.worker === id && row.ref === link.ref && row.key === "closed"));
        const item = pollable(link, verifyClosed);
        if (item) ask(item.repo, project.path).numbers.add(item.number);
      }
      const branchRepo = autoLink && !thread.assistant && thread.branch ? (await this.links.linkContext(project.id)).repo : null;
      if (branchRepo) ask(branchRepo, project.path).heads.add(thread.branch!);
      asked.set(thread.id, { branchRepo });
    }

    for (const { owner, repo, expression, pull } of checkWatches) {
      const query = ask(repo, this.store.getThread(owner)?.cwd ?? "");
      query.commits.add(expression);
      if (pull) query.numbers.add(pull);
    }

    // A worker may already have settled while its watcher slept. Verify
    // the closure without reopening, polling branches or changing the worker.
    const settledClosures = new Map<string, { repo: string; number: number }>();
    for (const row of this.delivery.held) {
      if (row.key !== "closed" || !row.ref || (only && !only.has(row.worker)) || this.delivery.sleeping(row)) continue;
      const worker = this.store.getThread(row.worker);
      if (!worker || worker.settledAt === null) continue;
      const link = worker.links.find(l => l.ref === row.ref);
      const project = this.store.getProject(worker.projectId);
      const item = link && pollable(link, true);
      if (!link || !project || !item) continue;
      ask(item.repo, project.path).numbers.add(item.number);
      settledClosures.set(link.id, item);
    }

    const dashboardPrs = only || linkedOnly ? [] : this.host.dashboardPrs();
    for (const { ref, cwd } of dashboardPrs) {
      const pr = parseGitHubRef(ref);
      if (pr && isIssueNumber(pr.number)) ask(pr.repo, cwd).numbers.add(pr.number);
    }

    // Looked at again now: in flux only if GitHub still says so.
    for (const id of only ?? [...this.inFlux]) this.inFlux.delete(id);
    const revision = this.conflicts.revision;
    const idle = new Map<string, number>();
    if (this.host.settings().resolveConflicts) {
      for (const t of threads) {
        if (t.status === "idle" && (asked.get(t.id)?.branchRepo || t.links.some(link => pollable(link)))) idle.set(t.id, this.store.lastEventSequence(t.id));
      }
    }
    const passing: ThreadLink[] = [];
    const refreshed = new Set<string>();
    const conflicts: [Thread, ThreadLink][] = [];
    const answers = new Map<string, GitHubAnswer>();
    const changed = (this.changedDuringCheck = new Set());
    try {
      for (const [key, { repo, cwd, numbers, heads, commits }] of asks) {
        if (this.host.quitting()) return;
        const answer = await this.github.ask(repo, cwd, [...numbers], [...heads], [...commits]);
        if (answer) answers.set(key, answer);
      }
    } finally {
      this.changedDuringCheck = null;
    }
    if (this.host.quitting()) return;
    // Copied only now: resuming a queue while GitHub was asked can have added one (see keepUntold).
    const alerts = new Map(this.heldConflictAlerts);

    for (const [id, { repo, number }] of settledClosures) {
      const item = answers.get(repo.toLowerCase())?.items[number];
      if (item?.kind === "github-pr") refreshed.add((item.state === "closed" ? "closed:" : "obsolete:") + id);
    }
    for (const { ref } of dashboardPrs) {
      const pr = parseGitHubRef(ref);
      const item = pr && answers.get(pr.repo.toLowerCase())?.items[pr.number];
      if (item?.kind === "github-pr") this.host.sawPr({ kind: "github-pr", ref, state: item.state, pr: item.pr ?? null });
    }
    let clearedBaseline = false;
    for (const [threadId, { branchRepo }] of asked) {
      const thread = this.store.getThread(threadId);
      if (!thread || thread.settledAt !== null || this.host.deleting(threadId) || changed.has(threadId)) continue;
      const found: FoundLink[] = [];
      /** Links nimis made on its own to something GitHub has no issue or PR for; dismissed, so they aren't made again. */
      const unknown: ThreadLink[] = [];
      for (const link of thread.links) {
        const ref = parseGitHubRef(link.ref);
        const answer = ref && answers.get(ref.repo.toLowerCase());
        const item = answer && answer.items[ref.number];
        if (item) found.push({ ...githubLink(ref.repo, item.kind, item.number), title: item.title, state: item.state, pr: item.pr });
        // GitHub says the repository has no such number: a "#12" meant for another repository, say.
        // Only one never seen on GitHub, in case it's just gone from view.
        else if (ref && answer?.missing?.includes(ref.number) && link.source === "auto" && link.title === null && link.state === null) {
          if (!changed.has(`${threadId} ${link.ref.toLowerCase()}`)) unknown.push(link);
        }
      }
      for (const link of unknown) this.store.saveLink({ ...this.store.getLink(link.id)!, dismissed: true, updatedAt: Date.now() });
      if (unknown.length) this.host.emitThread(threadId);
      /** PRs opened from the thread's own branch. */
      const ownPrs = new Set<string>();
      for (const pr of (branchRepo && answers.get(branchRepo.toLowerCase())?.heads[thread.branch!]) || []) {
        // Opened from the thread's own branch: the thread is working on it.
        ownPrs.add(`${branchRepo}#${pr.number}`.toLowerCase());
        found.push({ ...githubLink(branchRepo!, "github-pr", pr.number), role: "implementing", upgrades: true, title: pr.title, state: pr.state, pr: pr.pr });
      }
      // A branch lookup can supersede the numbered observation. Use one
      // snapshot for storage, attention, parent watches and worker dispatch.
      const latest = new Map(found.map(f => [prIdentity(f.ref)!, f]));
      const fresh = [...latest.values()].filter(f => !changed.has(`${threadId} ${f.ref.toLowerCase()}`));
      if (fresh.some((f) => f.pr && (f.pr.running > 0 || f.pr.conflicts == null))) this.inFlux.add(threadId);
      const unknownConflicts = new Set<string>();
      for (const f of fresh) {
        if (!f.pr) continue;
        const before = thread.links.find((l) => l.ref.toLowerCase() === f.ref.toLowerCase())?.pr;
        // UNKNOWN can't establish a conflict baseline across a dormant interval.
        // Keep normal carry-forward for workers that stayed active.
        const refKey = prIdentity(f.ref)!;
        if (f.pr.conflicts == null) unknownConflicts.add(refKey);
        const status = this.uncheckedSinceSettled.get(threadId)?.has(refKey) ? f.pr : withKnownConflicts(before, f.pr);
        // Use the same fresh observation as the subscription, including branch lookups.
        const withdrawn = status.head && this.delivery.withdrawCancellations(row =>
          !!row.cancelledRollup && row.update?.id === threadId && row.status?.ref.toLowerCase() === f.ref.toLowerCase() &&
          (row.status.head !== status.head || status.running > 0 || status.checks === "pending" ||
           status.checks === "passing" || status.incompleteChecks || status.failed.some(c => !c.cancelled)));
        f.pr = withdrawn ? status : withPreviousCI(before, status);
        // A rerun can start before the batch reports its first outcome. If
        // delivery drops that superseded result, the next finish is still news.
        if (f.pr.previousCI && !before?.previousCI) {
          const ref = f.ref.toLowerCase();
          if (this.delivery.gathers(threadId, (item) => item.event === "pr-ci" && item.status?.head === status.head && item.status.ref.toLowerCase() === ref)) f.pr = status;
        }
      }
      const notify = !thread.parentId && this.host.settings().notifyPrActivity;
      const notes = notify ? this.prNotes(thread, fresh, ownPrs) : [];
      if (!notify) this.forgetUntold(thread.links);
      let saved: ThreadLink[] = [];
      if (fresh.length) {
        const unchanged = fresh.some(f => f.pr?.conflicts === true) && idle.get(threadId) === this.store.lastEventSequence(threadId);
        saved = this.links.saveLinks(threadId, fresh, "auto");
        for (const link of saved) {
          const observation = latest.get(prIdentity(link.ref)!);
          const owned = link.source !== "auto" || ownPrs.has(link.ref.toLowerCase());
          // A link another agent can set on an arbitrary thread isn't
          // authorization for an automatic turn on that thread.
          const mine = ownPrs.has(link.ref.toLowerCase()) || link.source === "user" ||
            this.store.getValue("ownLink:" + link.id);
          if (mine && link.kind === "github-pr" && link.role === "implementing" && observation?.state === "open" && observation.pr?.head)
            this.confirmed.set(link.id, observation.pr.head);
          else this.confirmed.delete(link.id);
          if (this.confirmed.has(link.id) && observation?.pr?.head && observation.pr.checks === "passing" && !observation.pr.running && !observation.pr.failed.length) {
            const last = this.passingSince.get(link.id);
            if (last?.head !== observation.pr.head) this.passingSince.set(link.id, { head: observation.pr.head, at: this.host.now() });
            passing.push(link);
          } else this.passingSince.delete(link.id);
          if (observation?.state === "closed") refreshed.add("closed:" + link.id);
          // An owner needs to hear about lost branch ownership even when only the PR number resolves.
          if (observation?.pr && revision === this.conflicts.revision) refreshed.add("observed:" + link.id);
          if (observation?.pr && revision === this.conflicts.revision && owned) {
            refreshed.add(link.id);
            if (!unknownConflicts.has(prIdentity(link.ref)!)) refreshed.add("conflicts:" + link.id);
          }
          if (observation?.pr?.conflicts == null || unknownConflicts.has(prIdentity(link.ref)!)) continue;
          // Whether or not the thread is on the PR's branch.
          refreshed.add("known:" + link.id);
          if (link.role !== "implementing" || !OPEN_STATES.has(link.state) || !link.pr) continue;
          if (link.pr.conflicts === false && this.store.resetConflict(link.ref)) this.host.emitThread(threadId);
          if (link.pr.conflicts && thread.snoozedUntil === null && revision === this.conflicts.revision
            && this.store.escalateConflict(link.ref)) {
            this.host.appendEvent(threadId, { kind: "error", text: `${link.ref} still conflicts after three attempts. Review the remaining conflict.` });
            this.host.emitThread(threadId);
            this.delivery.tellWatchers(threadId, { kind: "pr", ref: link.ref, change: "stalled", conflictLimit: true }, undefined, false, true);
            if (thread.attentionAt === null) this.conflicts.callOverForConflict(threadId);
          }
          if (unchanged && link.pr.conflicts && this.host.settings().resolveConflicts) conflicts.push([thread, link]);
        }
      }
      const followed = this.followUps.get(threadId);
      const repo = followed && parseGitHubRef(followed.ref)?.repo.toLowerCase();
      const answered = !repo || !asks.has(repo) || answers.has(repo);
      if (saved.length) this.watchPrChanges(thread, saved, ownPrs);
      void this.followUps.routePrUpdate(threadId, saved, ownPrs, answered).catch(error => console.warn("PR follow-up failed", error));
      const told = notify && notes.length > 0 && this.host.canTakeNote(thread) && (this.host.newsCanJoin(threadId) || (!isBusy(thread.status)
        && !this.host.inTurn(threadId) && !this.store.listQueue(threadId).length && !this.host.handingOff(threadId)));
      // A conflict that's new since the last look: a held-back note may still say it, but it was news then.
      let newConflict = false;
      for (const link of saved) {
        const old = thread.links.find(l => l.id === link.id);
        const held = alerts.has(link.id);
        if (held && !refreshed.has("conflicts:" + link.id) && OPEN_STATES.has(link.state)) continue;
        alerts.delete(link.id);
        if (link.role !== "implementing" || !OPEN_STATES.has(link.state) || !link.pr?.conflicts
          || (!held && old?.pr?.conflicts !== false)) continue;
        if (this.conflicts.handlesConflict(thread, { ...link, conflictResolution: old?.conflictResolution })) continue;
        // Reported as usual, so it isn't again if resolution is turned on later and can't start.
        this.conflicts.reportedConflict(link.id);
        if (thread.snoozedUntil !== null) alerts.set(link.id, threadId);
        else if (!held || thread.attentionAt === null) newConflict = true;
      }
      // Told on a later look, measured from what the thread last heard about.
      const tellLater = (unread = false) => {
        // What went unread is older than anything held back since.
        for (const note of notes) if (unread || !this.untoldSince.has(note.linkId)) {
          this.untoldSince.set(note.linkId, note.before);
          this.store.setSetting("untoldPr", [...this.untoldSince]);
        }
      };
      if (told) {
        for (const note of notes) this.clearUntold(note.linkId);
        this.host.sendNote(threadId, notes.map(note => note.text).join("\n"), () => tellLater(true));
      } else if (notify) tellLater();
      // The thread won't hear about a new conflict now: the user does.
      if (!told && newConflict) this.conflicts.callOverForConflict(threadId);
      this.conflicts.reportUnrepaired(threadId, saved, refreshed);
      if (thread.links.some((link) => link.reviewHead !== undefined)) this.reviewPushes(threadId, fresh);
      // What GitHub has now answered about counts again, if it was waiting for that after an unsettle.
      for (const [key, unchecked] of this.uncheckedSinceSettled) {
        if (key !== threadId && !key.startsWith(threadId + ":")) continue;
        if (changed.has(key)) continue;
        for (const link of saved) {
          const ref = link.ref.toLowerCase();
          const first = unchecked.delete(ref);
          // An active worker still has its previous conflict state. Only the
          // reopened watcher needs to wait for a known answer on this field.
          if (key !== threadId && unknownConflicts.has(ref) && OPEN_STATES.has(link.state)) {
            if (first) unchecked.add("conflict:" + ref);
          } else if (unchecked.delete("conflict:" + ref)) clearedBaseline = true;
          if (first) clearedBaseline = true;
        }
        if (!unchecked.size) this.uncheckedSinceSettled.delete(key);
      }
    }
    for (const [link, id] of alerts) {
      const owner = this.store.getThread(id);
      if (!owner || owner.settledAt !== null || !owner.links.some(l => l.id === link && l.role === "implementing")) alerts.delete(link);
    }
    if (this.heldConflictAlerts.size || alerts.size) {
      this.heldConflictAlerts = alerts;
      this.store.setSetting("heldConflictAlerts", [...alerts]);
    }
    // A merge and the end of a watch can arrive in the same reply. Register
    // the merge while its watch still holds it, before delivering the result.
    this.checkWatches.observe(checkWatches, answers);
    this.settling.confirmOnWake(asked, refreshed);
    for (const link of passing) {
      const now = this.host.now();
      const last = this.passingSince.get(link.id);
      if (last && last.head === link.pr?.head && now - last.at >= 60_000) this.host.remindReady(link);
    }
    if (!only) {
      const current = new Set(passing.map(link => link.id));
      for (const id of this.confirmed.keys()) if (!refreshed.has("observed:" + id)) this.confirmed.delete(id);
      for (const id of this.passingSince.keys()) if (!current.has(id)) this.passingSince.delete(id);
    }
    this.delivery.releaseNews(refreshed, checkWatches);
    if (clearedBaseline) this.saveWatchBaselines();
    for (const [thread, link] of conflicts) await this.conflicts.checkConflict(thread, link, revision);
  }

  // A watch report can be delivered between a role change and the next
  // GitHub check. Reusing a link ID must not reuse permission for a turn.
  forgetReadyOwner(id: string) {
    this.confirmed.delete(id);
    this.passingSince.delete(id);
  }

  confirmedOwner(link: ThreadLink) {
    return !!link.pr?.head && this.confirmed.get(link.id) === link.pr.head;
  }

  passingOwner(link: ThreadLink) {
    return !!link.pr?.head && this.passingSince.get(link.id)?.head === link.pr.head;
  }

  /** Compare once per PR even if GitHub answered by both branch and number. */
  private watchPrChanges(thread: Thread, saved: ThreadLink[], ownPrs: Set<string>): void {
    if (thread.settledAt !== null) return;
    const latest = new Map(saved.map((link) => [link.id, link]));
    for (const link of thread.links) {
      const ref = link.ref;
      if (link.source === "auto" && !ownPrs.has(ref.toLowerCase())) continue;
      if (this.uncheckedSinceSettled.get(thread.id)?.has(ref.toLowerCase())) continue;
      const before = link.pr;
      const after = latest.get(link.id)?.pr;
      if (!before?.head || !after?.head || before === after) continue;
      const head = after.head;
      if (ciChanged(before, after)) this.delivery.tellWatchers(thread.id, { kind: "pr-ci", ref, head });
      if (reviewChanged(before, after)) this.delivery.tellWatchers(thread.id, { kind: "pr-review", ref, head });
    }
  }

  /** Keep the baseline while busy. A later refresh sees only the latest head of each still-linked PR. */
  private reviewPushes(threadId: string, fresh: FoundLink[]): void {
    // Saving links (or sending an implementing note) may have settled or started the thread.
    const thread = this.store.getThread(threadId);
    if (!thread || thread.settledAt !== null || this.host.quitting()) return;
    const changes: { link: ThreadLink; head: string }[] = [];
    for (const link of thread.links) {
      const head = link.pr?.head;
      if (link.reviewHead === undefined || link.role !== "reviewing" || !OPEN_STATES.has(link.state) || !head || head === link.reviewHead) continue;
      if (!fresh.some((f) => f.ref.toLowerCase() === link.ref.toLowerCase() && f.pr?.head === head)) continue;
      if (!link.reviewHead || this.uncheckedSinceSettled.get(threadId)?.has(link.ref.toLowerCase())) {
        this.store.saveLink({ ...link, dismissed: false, reviewHead: head });
      } else {
        changes.push({ link, head });
      }
    }
    if (!changes.length || thread.status !== "idle" || this.host.hasActiveTasks(threadId) || this.host.awaitingReply(threadId) || this.host.hasPendingApproval(threadId)) return;
    if (this.host.queuePaused(threadId) || this.store.listQueue(threadId).length || this.host.resuming(threadId) || this.host.handingOff(threadId)) return;
    if (this.conflicts.mustWait(threadId) || this.settling.aboutToSettle(threadId) || !this.host.canTakeNote(thread)) return;

    const pushes = changes.map(({ link, head }) => `- ${link.ref}: ${link.reviewHead} -> ${head}`);
    this.host.startReview(threadId, reviewPushMessage(pushes), changes);
  }

  /**
   * The messages to send a thread about new failed checks and review comments on the PRs it's
   * implementing, as GitHub now reports them in `found`, with the status each is measured from; none
   * unless Settings.notifyPrActivity is on. Only PRs the thread surely works on count: ones opened
   * from its branch (`ownPrs`), and ones you or an agent marked as implementing; nimis's own guess
   * from a mention could be anyone's PR. A PR not looked at since the thread was settled starts
   * afresh, since what happened meanwhile is what the user came back to.
   */
  private prNotes(thread: Thread, found: FoundLink[], ownPrs: Set<string>): PrNote[] {
    const unchecked = this.uncheckedSinceSettled.get(thread.id);
    const route = this.followUps.get(thread.id);
    return found.flatMap((f): PrNote[] => {
      const link = thread.links.find((l) => l.ref.toLowerCase() === f.ref.toLowerCase());
      const ref = parseGitHubRef(f.ref);
      if (!ref || !link || link.kind !== "github-pr" || link.role !== "implementing" || f.pr === undefined) return [];
      if (link.source === "auto" && !ownPrs.has(link.ref.toLowerCase())) return [];
      if (unchecked?.has(link.ref.toLowerCase()) || (route?.paired && route.linkId === link.id)) {
        this.clearUntold(link.id);
        return [];
      }
      const before = this.untoldSince.get(link.id) ?? link.pr;
      const activity = prActivity(before, f.pr);
      if (!activity) this.clearUntold(link.id);
      return activity && before ? [{ linkId: link.id, before, text: prActivityMessage(ref.repo, ref.number, activity) }] : [];
    });
  }

  /** Forgets what these links' threads weren't told yet (see untoldSince). */
  forgetUntold(links: ThreadLink[]): void {
    for (const link of links) this.clearUntold(link.id);
  }

  /** Reopening can be followed by an offline restart before GitHub replies. */
  private saveWatchBaselines(): void {
    this.store.setSetting(WATCH_BASELINES, [...this.uncheckedSinceSettled].map(([id, refs]) => [id, [...refs]]));
  }

  // A paired subscription gets a new key on reopen. Its worker may have
  // remained active throughout, so only this watcher needs a fresh baseline.
  reopenPairedWatch(worker: Thread, watcher: string) {
    const refs = worker.links.filter(l => pollable(l)).map(l => l.ref.toLowerCase());
    if (!refs.length) return;
    const key = worker.id + ":" + watcher + ":paired";
    this.changedDuringCheck?.add(key);
    this.uncheckedSinceSettled.set(key, new Set(refs));
    this.saveWatchBaselines();
    void this.refreshLinks(worker.id);
  }

  /** Whether a watcher on a linked desktop still waits for GitHub's first answer about the PR, or about its conflicts, since it was reopened. */
  pairedCatchingUp(worker: string, watcher: string, ref: string, conflict: boolean) {
    const pending = this.uncheckedSinceSettled.get(worker + ":" + watcher + ":paired");
    return pending?.has(ref) || (conflict && pending?.has("conflict:" + ref));
  }

  /** Releases the updates held for the threads in `waking` or about them, once GitHub was asked about their PRs. */
  catchUp(waking: ReadonlySet<string>): void {
    const refresh = new Set<string>();
    for (const t of this.store.listThreads()) {
      if (t.snoozedUntil !== null || t.settledAt !== null) continue;
      if (waking.has(t.id) || (t.parentId && waking.has(t.parentId))) {
        if (t.links.some(l => l.kind === "github-pr")) refresh.add(t.id);
      }
    }
    for (const row of this.delivery.held) {
      if ((row.ref || row.cancellation) && (waking.has(row.worker) || waking.has(row.watcher)) && !this.delivery.sleeping(row)) refresh.add(row.worker);
    }
    if (refresh.size) {
      for (const id of refresh) this.refreshWanted.add(id);
      this.refreshing ??= this.refreshLoop();
      void this.refreshing.then(() => this.delivery.releaseNews());
    } else {
      this.delivery.releaseNews();
    }
  }
}
