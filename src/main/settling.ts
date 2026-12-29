import { autoSettles, isBusy, isSettingUp, type Schedule, type Settings, type Thread, type ThreadEvent } from "@shared/types";
import type { Store } from "./db";
import type { Desktops } from "./desktops";
import { DONE_STATES, OPEN_STATES } from "./links";

/** What settling needs from the rest of the backend. */
export interface SettlingHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  settings(): Settings;
  schedules(): Schedule[];
  now(): number;
  quitting(): boolean;
  deleting(id: string): boolean;
  /** Whether the thread's worktree is being removed. */
  freeing(id: string): boolean;
  /** Whether the thread has a session. */
  hasRunner(id: string): boolean;
  /**
   * Whether the thread is being set up, in a turn, waiting to be resumed or for an approval, or has background tasks
   * or queued messages. `self`: its own turn asks, so the turn doesn't count.
   */
  activeWork(thread: Thread, self?: boolean): boolean;
  /** Whether the thread is in a turn, waits for an approval or has background tasks. Unlike activeWork, no more than that. */
  atWork(thread: Thread): boolean;
  /** How many questions the thread has on the dashboard that wait for the user. */
  asksUser(id: string): number;
  /** Whether the thread just stopped working and hasn't been checked for attention yet. */
  justStopped(id: string): boolean;
  /** Whether the thread's last turn was stopped or cut off. */
  turnStopped(id: string): boolean;
  /** Whether a delegated schedule the thread owns or is the target of is running or still due to. */
  hasActiveDelegation(id: string): boolean;
  /** The branches and commits whose checks it watches, as "owner/repo@name". */
  watchedChecks(id: string): string[];
  /** A hold, decision or other commitment that rules out automatic completion. */
  held(thread: Thread): boolean;
  /** Whether updates on what it watches wait for it. */
  awaitingNews(id: string): boolean;
  /** How many updates on the threads it watches settling would drop. */
  undelivered(id: string): number;
  /** The PRs being followed up on, by worker. */
  followUps(): ReadonlyMap<string, { parent: string; ref: string }>;
  desktops(): Pick<Desktops, "pairedFollows" | "scheduleDependsOn">;
  update(id: string, patch: Partial<Thread>): void;
  appendEvent(id: string, event: ThreadEvent): void;
  /**
   * Before it's marked settled: drops its assignment, any review of it, its naming and its cleanup retry, and notes for its
   * watchers whether this cuts work short and that `fromThread` did it, if a thread did.
   */
  ending(thread: Thread, fromThread: string | undefined): void;
  /** If the thread's session still waits to be resumed after a restart, it isn't: its turn ends as cut off. */
  cutOffResume(id: string): void;
  /** A link ("threadId lowercase-ref") changed: a GitHub check in progress doesn't know. */
  linkChanged(key: string): void;
  /** Sets the timer for the next snoozed thread due back. */
  scheduleWake(): void;
  /** Now that it's marked settled: suspends its watches, dropping undelivered updates, and pauses its queue. */
  settled(id: string): void;
  /** Stops the thread's session and side chat. */
  stopSession(id: string): Promise<unknown>;
  closeBrowser(id: string): void;
  /** Moves the thread to the top and has its links and watches catch up. Call what it returns once the thread is marked active. */
  reopening(thread: Thread): () => void;
}

/** Marks threads as done and takes them back: on request, once a turn ends, or once their PRs are merged or closed. */
export class Settling {
  /** Threads whose agent settled them through nimis's tools: they're settled once their turn ends (see settleWhenTurnEnds). */
  private afterTurn = new Set<string>();
  /**
   * Threads one of whose PRs was seen being merged or closed, waiting to be settled (see autoSettle):
   * usually just until their turn ends. Kept across restarts, as that is only seen once.
   */
  private waiting: Set<string>;
  private onWake: Set<string>;
  /** Threads that waited in either set at startup: only their events still say how their last turn ended. */
  private restored: Set<string>;

  constructor(
    private store: Pick<Store, "getThread" | "getValue" | "lastInputSeq" | "lastSuccessfulEnd" | "finalReply" | "lastTurnGone" | "lastTurnSucceeded" | "listQueue" | "saveLink" | "setSetting" | "watching">,
    private host: SettlingHost,
  ) {
    this.waiting = new Set(store.getValue<string[]>("settleWaiting") ?? []);
    this.onWake = new Set(store.getValue<string[]>("settleOnWake") ?? []);
    // A closed PR can have been reopened since, so GitHub is asked again first, as after a snooze.
    for (const id of this.waiting) {
      if (store.getThread(id)?.links.some(l => l.role === "implementing" && l.kind === "github-pr" && l.state === "closed")) {
        this.waiting.delete(id);
        this.onWake.add(id);
      }
    }
    this.restored = new Set([...this.waiting, ...this.onWake]);
  }

  private save(): void {
    this.store.setSetting("settleWaiting", [...this.waiting]);
    this.store.setSetting("settleOnWake", [...this.onWake]);
  }

  /** Whether the thread settles once its turn ends, as its agent asked. */
  endsWithTurn(threadId: string): boolean {
    return this.afterTurn.has(threadId);
  }

  /** Whether the thread is about to settle, as its agent asked or for its merged PRs. */
  aboutToSettle(threadId: string): boolean {
    return this.afterTurn.has(threadId) || this.waiting.has(threadId);
  }

  /**
   * Threads one of whose PRs was merged or closed during their snooze, or closed before a restart: whether to settle
   * them is checked again once they're awake.
   */
  get settlingOnWake(): ReadonlySet<string> {
    return this.onWake;
  }

  /** One of the thread's PRs was seen being merged or closed. */
  prDone(threadId: string): void {
    this.waiting.add(threadId);
    this.save();
    this.autoSettle(threadId);
  }

  defaultOff(): void {
    for (const id of [...this.waiting, ...this.onWake]) {
      if (!this.store.getThread(id)?.autoSettle) this.clear(id);
    }
  }

  /** Settles the threads that were busy when their PRs were merged and are idle by now. */
  settleWaiting(): void {
    for (const id of [...this.waiting]) this.autoSettle(id);
  }

  /** After a GitHub check: threads awake again whose closed PRs it confirmed (in `refreshed`) may settle. `asked` has the threads it covered. */
  confirmOnWake(asked: ReadonlyMap<string, unknown>, refreshed: ReadonlySet<string>): void {
    for (const id of this.onWake) {
      const t = this.store.getThread(id);
      if (!t || t.snoozedUntil !== null || !asked.has(id)) continue;
      const closed = t.links.filter(l => l.role === "implementing" && l.kind === "github-pr" && l.state === "closed");
      if (closed.every(l => refreshed.has("closed:" + l.id))) {
        this.onWake.delete(id);
        this.waiting.add(id);
        this.save();
      }
    }
  }

  /** Settles the thread if its agent asked to during the turn that just ended, unless there's more to do. Returns whether it does. */
  turnEnded(threadId: string, done: boolean): boolean {
    if (!this.afterTurn.delete(threadId) || !done || this.pendingWork(this.host.thread(threadId), "self")) return false;
    this.settleQuietly(threadId);
    return true;
  }

  /** An answer or passing checks need a turn but keep the merge pending. */
  answered(threadId: string): void {
    this.afterTurn.delete(threadId);
  }

  /** Forgets that the thread was to settle for its merged PRs, now or once it wakes. */
  clear(threadId: string): void {
    // Quitting ends every session, but the turns it cuts off can be resumed at the next start.
    if (this.host.quitting()) return;
    this.restored.delete(threadId);
    const waited = this.waiting.delete(threadId);
    if (this.onWake.delete(threadId) || waited) this.save();
  }

  private outstanding(thread: Thread, reviewed = false): boolean {
    const id = thread.id;
    return thread.links.some(l => l.kind === "github-pr" && OPEN_STATES.has(l.state) && !(reviewed && l.role === "reviewing"))
      || this.host.awaitingNews(id)
      || this.store.watching(id, true).some(({ threadId }) => {
        const child = this.store.getThread(threadId);
        return child?.parentId === id && (this.host.activeWork(child) || this.host.justStopped(threadId));
      })
      || this.host.desktops().pairedFollows(id).length > 0
      || this.host.hasActiveDelegation(id) || this.host.desktops().scheduleDependsOn(id, "active") || [...this.host.followUps().values()].some(route => route.parent === id);
  }

  /** Whether the thread has work running, or work it still waits for. `self`: its own turn asks, so that doesn't count. */
  pendingWork(thread: Thread, caller?: "self" | "reviewed"): boolean {
    return this.host.activeWork(thread, caller === "self") || this.host.asksUser(thread.id) > 0
      || this.host.watchedChecks(thread.id).length > 0 || this.outstanding(thread, caller === "reviewed");
  }

  private asking(threadId: string): string {
    return this.host.asksUser(threadId) ? " A question waits for the user on the dashboard." : "";
  }

  /** Settles a thread, logging a failure rather than rejecting. */
  private settleQuietly(threadId: string): void {
    this.settle(threadId).catch((err) => console.warn(`[nimis] Couldn't settle thread ${threadId}: ${err instanceof Error ? err.message : err}`));
  }

  /**
   * Marks a thread as done for now. Its session stops (cutting off a running turn and cancelling any
   * approval), it isn't named again, and automatic cleanup may delete it once it's due. `fromThread`
   * is the thread whose agent settles it, if one does.
   */
  async settle(threadId: string, fromThread?: string, reason?: "reviewed" | "user"): Promise<void> {
    const thread = this.host.thread(threadId);
    if (thread.settledAt !== null) return;
    if (thread.assistant) throw new Error("The assistant doesn't settle: it's there for good.");
    if (isSettingUp(thread.status)) throw new Error("This thread is still being set up.");
    if (this.host.deleting(threadId)) throw new Error("This thread is being deleted.");
    if (fromThread && reason !== "user" && this.pendingWork(thread, reason)) throw new Error(`Pending work.${this.asking(threadId)} Finish it, pass userRequested if the user asked you to settle it, or let the user settle this thread in Nimis.`);
    this.host.ending(thread, fromThread);
    this.clear(threadId);
    this.host.cutOffResume(threadId);
    // Discard deferred pushes even if nimis restarts before the thread is taken back.
    for (const link of thread.links) {
      if (link.reviewHead === undefined) continue;
      this.host.linkChanged(`${threadId} ${link.ref.toLowerCase()}`);
      this.store.saveLink({ ...link, dismissed: false, reviewHead: "" });
    }
    // Settling isn't activity, so the thread keeps its age. A settled thread isn't snoozed: it stays settled.
    this.host.update(threadId, { settledAt: this.host.now(), cleanupBlocked: null, snoozedUntil: null, attentionAt: null, updatedAt: thread.updatedAt });
    if (thread.snoozedUntil !== null) this.host.scheduleWake();
    this.host.settled(threadId);
    await this.host.stopSession(threadId);
    this.host.closeBrowser(threadId);
  }

  /**
   * Settles another thread with pending work, for an agent the user asked to settle it. A live turn, approval or background task must be stopped first: settling doesn't cut work
   * short on an agent's say. Otherwise it settles as the user settling it in Nimis would. PRs, issues
   * and schedules are never closed or deleted. Returns what was cleared and what was left, to report.
   */
  async settleAtUserRequest(threadId: string, fromThread: string): Promise<{ cleared: string[]; left: string[] }> {
    const thread = this.host.thread(threadId);
    const id = thread.id;
    if (thread.settledAt !== null || thread.assistant || isSettingUp(thread.status) || this.host.deleting(id)) {
      await this.settle(id, fromThread);
      return { cleared: [], left: [] };
    }
    if (this.host.atWork(thread)) {
      throw new Error("It's working. If the user wants it stopped, use interrupt_thread with pauseQueue true for the turn or stop_task for a task first.");
    }
    const schedules = this.host.schedules().filter(s => s.threadId === id || s.creatorId === id);
    if (schedules.some(s => s.launching)) throw new Error("A schedule is starting work for it. Try again once that run has started.");

    const asks = this.host.asksUser(id);
    const cleared: string[] = asks ? [`${asks === 1 ? "Its question was" : `Its ${asks} questions were`} taken off the dashboard. The user can bring ${asks === 1 ? "it" : "them"} back.`] : [];
    const left: string[] = [];
    // Every line about another thread names its id, which DesktopView goes by.
    const named = (other: string) => `${this.store.getThread(other)?.title || "Thread"} (${other})`;
    const count = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
    const dropped = this.host.undelivered(id);
    if (dropped) cleared.push(`${count(dropped, "undelivered watch update")} dropped.`);
    for (const { thread, ref } of this.host.desktops().pairedFollows(id)) {
      cleared.push(`${thread}'s follow-up on PR ${ref} for it was cancelled.`);
    }
    for (const [worker, route] of this.host.followUps()) {
      if (worker === id) cleared.push(`Its follow-up on PR ${route.ref} was cancelled.`);
      else if (route.parent === id) cleared.push(`${named(worker)}'s follow-up on PR ${route.ref} for it was cancelled.`);
    }
    for (const link of thread.links) {
      if (DONE_STATES.has(link.state)) continue;
      const kind = link.kind === "github-pr" ? "PR" : link.kind === "jira" ? "Ticket" : "Issue";
      left.push(OPEN_STATES.has(link.state) ? `${kind} ${link.ref} is still open.` : `${kind} ${link.ref} (${link.state ?? "state unknown"}) is left as is.`);
    }
    for (const { threadId: child } of this.store.watching(id, true)) {
      const t = this.store.getThread(child);
      if (t?.parentId === id && (this.host.activeWork(t) || this.host.justStopped(child))) left.push(`Its worker ${named(t.id)} keeps working.`);
    }
    for (const checks of this.host.watchedChecks(id)) left.push(`Its watch on the checks of ${checks} is paused until it's reopened.`);
    for (const s of schedules) {
      if (s.nextRunAt === null && !s.paused) continue;
      // Readiness checks pause these when their target or owner is settled; timed runs are skipped or, undelegated, reopen it.
      const effect = s.paused ? "It's paused."
        : s.route || s.when.kind === "idle" ? "It pauses at its next check until resumed."
        : s.creatorId === id ? "Its runs are skipped while its owner is settled."
        : s.creatorId ? "Its runs are skipped while this thread is settled."
        : "It reopens this thread when it next runs.";
      const other = [s.threadId, s.creatorId].find(t => t && t !== id)?.split(":").at(-1);
      left.push(`Schedule "${s.name}" (${s.id}${other ? `, with thread ${other}` : ""}) is kept. ${effect}`);
    }
    if (this.host.desktops().scheduleDependsOn(id, "active"))
      left.push("Schedules on paired desktops are kept. While this creator is settled, timed runs are skipped and assistant follow-ups pause at their next check.");
    const settling = this.settle(id, fromThread, "user");
    // Settling pauses what's left of its queue before its first await.
    const queued = this.store.listQueue(id).length;
    if (queued) left.unshift(`${count(queued, "queued message")} kept, paused. The user can resume its queue in Nimis, which sends them and unsettles it. Automatic cleanup leaves the thread alone while it has them.`);
    await settling;
    return { cleared, left };
  }

  /**
   * Settles a thread once its current turn ends, for an agent settling its own thread: settling now
   * would stop the session in the middle of the tool call. A thread that isn't working settles now.
   * It doesn't settle if the turn fails or is stopped, the session ends, or a message or an unsettle
   * arrives first.
   */
  settleWhenTurnEnds(threadId: string): Promise<void> {
    const thread = this.host.thread(threadId);
    if (thread.assistant) return this.settle(threadId);
    if (this.pendingWork(thread, "self")) return Promise.reject(new Error(`Pending work.${this.asking(threadId)} Finish it or let the user settle this thread in Nimis.`));
    if (!isBusy(thread.status) || !this.host.hasRunner(threadId)) return this.settle(threadId);
    this.afterTurn.add(threadId);
    return Promise.resolve();
  }

  /** Forgets that a thread was to be settled once its turn ends, by its agent or for its merged PRs: it isn't done after all. */
  cancelAfterTurn(threadId: string): void {
    this.afterTurn.delete(threadId);
    this.clear(threadId);
  }

  /**
   * Turns settling on its own once the PRs it's implementing are done on or off for the thread. Matching
   * the setting stores no choice, so the thread follows the setting again. Only PRs seen being merged or
   * closed from now on settle it.
   */
  setAutoSettle(threadId: string, on: boolean): void {
    const thread = this.host.thread(threadId);
    if (typeof on !== "boolean") throw new Error("Auto-settle must be on or off.");
    if (!on) this.clear(threadId);
    const autoSettle = on === this.host.settings().autoSettleMerged ? null : on;
    if (thread.autoSettle !== autoSettle) this.host.update(threadId, { autoSettle, updatedAt: thread.updatedAt });
  }

  /** Takes a thread back from the settled threads, to the top of its project. */
  unsettle(threadId: string): void {
    const thread = this.host.thread(threadId);
    this.cancelAfterTurn(threadId);
    if (thread.settledAt === null) return;
    if (this.host.freeing(threadId)) throw new Error("This thread's worktree is being removed.");
    // Cleanup may be deleting it right now; taking it back must not leave you a thread about to vanish.
    if (this.host.deleting(threadId)) throw new Error("This thread is being deleted.");
    const resumeUpdates = this.host.reopening(thread);
    this.host.update(threadId, { settledAt: null, cleanupBlocked: null, updatedAt: thread.updatedAt });
    resumeUpdates();
  }

  /**
   * Settles a thread one of whose PRs was seen being merged or closed (see ThreadLinks.saveLinks), if every PR
   * it's implementing is now merged or closed (PRs it's only reviewing don't count), automatic settling
   * is on for it (see autoSettles), and it's idle, with a last turn
   * that neither failed nor was stopped. A busy thread, or one with messages still queued for it,
   * waits for that work to end; anything else drops it, so a PR still open settles it when it's merged
   * in turn.
   */
  autoSettle(threadId: string): void {
    // A quit ends the thread's work without it being done.
    if (!this.waiting.has(threadId) || this.host.quitting()) return;
    const thread = this.store.getThread(threadId);
    const prs = thread?.links.filter((l) => l.kind === "github-pr" && l.role === "implementing") ?? [];
    if (!thread || thread.settledAt !== null || this.host.deleting(threadId) || !autoSettles(thread, this.host.settings()) || !prs.length || !prs.every((l) => DONE_STATES.has(l.state))) {
      this.clear(threadId);
      return;
    }
    if (thread.snoozedUntil !== null) {
      this.waiting.delete(threadId);
      this.onWake.add(threadId);
      this.save();
      return;
    }
    // Cleanup could delete it before the user answers. It's looked at again once they have.
    if (this.host.asksUser(threadId)) return;
    // Queued messages are work the user still wants done, even while the queue waits (paused, or held in an editor).
    // So is work still running in the background: settling would stop it.
    if (this.outstanding(thread)) {
      this.clear(threadId);
      return;
    }
    if (this.host.activeWork(thread)) return;
    // A later checks update starts a fresh turn. Don't let it erase a failure or Stop.
    if (thread.status === "error" || this.host.turnStopped(threadId) || this.store.lastTurnGone(threadId)
      || (this.restored.has(threadId) && !this.store.lastTurnSucceeded(threadId))) {
      this.clear(threadId);
      return;
    }
    // The same refresh that observes the merge also retires its follow-up route.
    if (this.host.followUps().has(threadId) || this.host.watchedChecks(threadId).length) return;
    this.clear(threadId);
    if (this.host.held(thread)) return;
    // GitHub can report checks before the merge. A later pass on another watch
    // mustn't hide a warning in the same run of checks updates.
    let reported = false;
    let warning = false;
    this.store.lastInputSeq(threadId, input => {
      const checks = input.watchUpdates?.filter(row => "github" in row);
      if (!checks?.length) return false;
      reported = true;
      warning = checks.some(row => row.warning);
      return !warning;
    });
    if (warning || (reported && !this.store.finalReply(threadId, this.store.lastSuccessfulEnd(threadId)))) return;
    this.host.appendEvent(threadId, { kind: "auto-settled", links: prs });
    this.settleQuietly(threadId);
  }
}
