import { attentionMode, rulesFor } from "@shared/attention";
import { MAX_SNOOZE_MINUTES, type AttentionReason, type Settings, type Thread } from "@shared/types";
import { wakeTimes } from "./agentTime";
import type { DesktopAttention } from "./attentionDelivery";
import type { Store } from "./db";
import type { Desktops } from "./desktops";
import type { PhoneDigest } from "./quietHours";
import { MAX_TIMER_MS } from "./schedules";

/** Before a thread's id: whether the snooze it's in (or was last) came of a GitHub update (see Backend.fromUpdates). */
export const SNOOZED_BY_UPDATES = "snoozedByUpdates:";
/** Before a thread's id: the last event of a result that came while it was snoozed, to call the user over about when it wakes. */
export const SNOOZE_RESULT = "snoozeAttention:";

/** What snoozing needs from the rest of the backend. */
export interface SnoozingHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  settings(): Settings;
  now(): number;
  /** Whether nimis is up: neither starting nor quitting. */
  running(): boolean;
  /** Whether a timer may wake threads. */
  timed(): boolean;
  deleting(id: string): boolean;
  inTurn(id: string): boolean;
  hasPendingApproval(id: string): boolean;
  /** Whether quiet hours keep an alert for `reason` from the thread's turn quiet. */
  quietTurn(id: string, reason: AttentionReason): boolean;
  /** When the thread's latest result came, for its attention mark. */
  resultTime(thread: Thread): number | null;
  update(id: string, patch: Partial<Thread>): void;
  /** What a check in progress finds about PR conflicts no longer counts, since who's asleep changed. */
  dropConflictCheck(): void;
  /** Pauses the PR follow-ups the thread is part of. */
  holdFollowUps(id: string): void;
  /** Resumes the PR follow-ups the thread is part of, unless the other thread still sleeps. What was found about its PRs before now no longer counts. */
  resumeFollowUps(thread: Thread): void;
  /** Holds the watch updates queued or gathered for the thread or about it. */
  holdNews(id: string): void;
  drainQueue(id: string): void;
  /** Sends the updates held for these threads or about them, once GitHub was asked about their PRs. */
  catchUp(waking: ReadonlySet<string>): void;
  /** The alert about the thread's result went out. */
  alerted(id: string): void;
  attention(): Pick<DesktopAttention, "postponed" | "resume" | "route">;
  phoneDigest(): Pick<PhoneDigest, "bindResult" | "refresh" | "woke">;
  desktops(): Pick<Desktops, "renewAlert">;
}

/** Hides threads until a time and brings them back, with what was held for them meanwhile. */
export class Snoozing {
  /** Fires when the next snoozed thread is due back (see schedule). */
  private timer: ReturnType<typeof setTimeout> | null = null;
  private resumingNews = new Set<string>();

  constructor(
    private store: Pick<Store, "getThread" | "getValue" | "lastEventSequence" | "moveThreadToTop" | "setSetting" | "snoozedThreads">,
    private host: SnoozingHost,
  ) {}

  /** Whether threads just woke, or had updates released, and what was held for them is still to be sent. */
  get resuming(): boolean {
    return this.resumingNews.size > 0;
  }

  /** Sends what was held for the thread the next time resumeNews runs. */
  rejoin(threadId: string): void {
    this.resumingNews.add(threadId);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * Snoozes `target` as an agent asked, or wakes it with null. `fromUpdates` tells whether only GitHub
   * updates led to it (see until).
   */
  change(target: Thread, timing: { minutes?: number; until?: number } | null, fromUpdates: () => boolean) {
    const threadId = target.id;
    const now = this.host.now();
    let until: number | null = null;
    if (timing !== null) {
      const { minutes, until: at } = timing;
      if ((minutes === undefined) === (at === undefined) || (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes <= 0))) {
        throw new Error("Choose either positive whole minutes or an absolute wake time in Unix milliseconds.");
      }
      until = minutes === undefined ? at! : now + minutes * 60_000;
      if (!Number.isSafeInteger(until) || until <= now || until > now + MAX_SNOOZE_MINUTES * 60_000) {
        throw new Error("Choose a future wake time within 365 days.");
      }
    }
    const changed = target.snoozedUntil !== until;
    const note = changed && target.snoozedUntil !== null && (until === null || until < target.snoozedUntil)
      ? `Held updates and paid automatic work may resume${until === null ? "" : " sooner"}.` : undefined;
    if (changed) {
      if (until === null) this.unsnooze(threadId);
      else this.until(threadId, until, fromUpdates());
    }
    return { threadId, changed, ...(note && { note }), ...(until === null ? { snoozedUntil: null } : wakeTimes(until)) };
  }

  /**
   * Hides a thread from its project's threads for `minutes`, in its Snoozed section. It keeps running
   * meanwhile; when the time is up (or you write to it), it comes back to
   * the top of its project.
   */
  snooze(threadId: string, minutes: number): void {
    if (!(typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 && minutes <= MAX_SNOOZE_MINUTES)) {
      throw new Error("A snooze must last a positive number of minutes, up to a year.");
    }
    this.until(threadId, this.host.now() + Math.round(minutes * 60_000));
  }

  /** `fromUpdates`: a turn only GitHub updates led to asked for it, so its end can't alert during quiet hours. */
  until(threadId: string, until: number, fromUpdates = false): void {
    const thread = this.host.thread(threadId);
    if (thread.settledAt !== null) throw new Error("A settled thread can't be snoozed. Unsettle it first.");
    if (this.host.deleting(threadId)) throw new Error("This thread is being deleted.");
    this.host.dropConflictCheck();
    this.host.holdFollowUps(threadId);
    // Snoozing isn't activity, so the thread keeps its age.
    if (fromUpdates || this.store.getValue(SNOOZED_BY_UPDATES + threadId)) this.store.setSetting(SNOOZED_BY_UPDATES + threadId, fromUpdates || null);
    // A result from an earlier snooze that settling ended isn't this one's to tell. Changing the time keeps it.
    if (thread.snoozedUntil === null && this.store.getValue(SNOOZE_RESULT + threadId) !== null) this.store.setSetting(SNOOZE_RESULT + threadId, null);
    this.host.update(threadId, { snoozedUntil: until, updatedAt: thread.updatedAt });
    this.host.phoneDigest().refresh();
    this.host.holdNews(threadId);
    this.schedule();
  }

  /** Brings a snoozed thread back now, to the top of its project. */
  unsnooze(threadId: string): void {
    const thread = this.host.thread(threadId);
    if (thread.snoozedUntil === null) return;
    this.wake(thread, false);
    this.schedule();
  }

  /** Brings back every snoozed thread whose time is up, then waits for the next one. */
  wakeDue(): void {
    const now = this.host.now();
    for (const { id, snoozedUntil } of this.store.snoozedThreads()) {
      const thread = snoozedUntil <= now && !this.host.deleting(id) ? this.store.getThread(id) : undefined;
      if (thread) this.wake(thread, true);
    }
    this.schedule();
  }

  wake(thread: Thread, timeUp: boolean, writing = false): void {
    const id = thread.id;
    this.host.dropConflictCheck();
    this.store.moveThreadToTop(thread.id);
    const attention = SNOOZE_RESULT + id;
    const pending = this.store.getValue<number>(attention);
    const finished = !writing && pending !== null && pending === this.store.lastEventSequence(id) && !this.host.inTurn(id);
    if (pending !== null) this.store.setSetting(attention, null);
    const approval = this.host.hasPendingApproval(id);
    const settings = this.host.settings();
    const routine = rulesFor(settings, thread)[attentionMode(settings)].routine;
    let attentionAt: number | null | undefined;
    if (!approval) {
      if (finished) attentionAt = routine === "silent" ? null : this.host.resultTime(thread);
      else if (timeUp && routine !== "silent") attentionAt = thread.attentionAt ?? this.host.now();
    }
    if (finished && attentionAt != null) this.host.phoneDigest().bindResult(id, attentionAt);
    this.host.update(id, { snoozedUntil: null, ...(attentionAt !== undefined && { attentionAt }), updatedAt: thread.updatedAt });
    this.host.phoneDigest().woke(id);
    // The snooze doesn't decide about a result that came during it.
    if (finished && this.store.getValue(SNOOZED_BY_UPDATES + id) && !this.host.quietTurn(id, "finished")) this.store.setSetting(SNOOZED_BY_UPDATES + id, null);
    const resumed = !writing && !approval && !finished && this.host.attention().postponed(thread, timeUp && !this.host.quietTurn(id, "snooze-ended"));
    if (!writing && !resumed && (approval || timeUp || finished)) {
      this.host.desktops().renewAlert(id);
      // Preserve the immediate timer reminder, but describe the actual result in a later digest.
      // The user's own reminder comes even if quiet hours hold the request.
      const reminder = timeUp && routine === "immediate" && this.host.quietTurn(id, "approval") && !this.host.quietTurn(id, "snooze-ended");
      const reason = approval ? reminder ? "snooze-ended" : "approval" : finished && thread.status === "error" ? "failed"
        : timeUp && !(finished && routine === "digest") ? "snooze-ended" : "finished";
      this.host.attention().route(id, reason);
      if (finished) this.host.alerted(id);
    }
    this.host.resumeFollowUps(thread);
    this.resumingNews.add(id);
    // Wait for other simultaneous wakes, direct user input and constructor startup.
    queueMicrotask(() => this.resumeNews());
  }

  resumeNews(): void {
    if (!this.host.running() || !this.resumingNews.size) return;
    const waking = this.resumingNews;
    this.resumingNews = new Set();
    // A held item may have moved or been removed while snoozed.
    for (const id of waking) this.host.drainQueue(id);
    this.host.attention().resume(waking);
    this.host.phoneDigest().refresh();
    this.host.catchUp(waking);
  }

  /**
   * Sets the timer for the next snoozed thread due back, replacing the one set before. Threads being
   * deleted are left out (wakeDue skips them, so a due one would fire the timer again at once);
   * the delete re-arms it when it ends, in case it was refused.
   */
  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.host.timed()) return;
    let next = Infinity;
    for (const { id, snoozedUntil } of this.store.snoozedThreads()) if (snoozedUntil < next && !this.host.deleting(id)) next = snoozedUntil;
    if (next === Infinity) return;
    this.timer = setTimeout(() => this.wakeDue(), Math.min(Math.max(0, next - this.host.now()), MAX_TIMER_MS));
    // A pending wake shouldn't keep the process (the sandbox, a test run) alive.
    this.timer.unref?.();
  }
}
