import { allowsAlert, attentionMode, hiddenPreview, rulesFor, type Mode } from "@shared/attention";
import { attentionStamp, eligible } from "./attentionDelivery";
import type { ApprovalRequest, Settings, Thread } from "@shared/types";
import type { Store } from "./db";
import { sendNtfy, type Notification } from "./ntfy";

type Hours = Settings["phoneQuietHours"];
type Phone = Pick<Settings, "phoneQuietHours" | "ntfyTopic" | "ntfyToken"> & Partial<Pick<Settings, "attentionMode" | "sleepingSince" | "sleepAlerts" | "routineUpdates" | "alertPreview">>;

export function checkHours(hours: Hours): Hours {
  const valid = (time: string) => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  if (!hours || typeof hours.enabled !== "boolean" || !valid(hours.start) || !valid(hours.end) || hours.start === hours.end) {
    throw new Error("Choose two different times for phone quiet hours.");
  }
  return { enabled: hours.enabled, start: hours.start, end: hours.end };
}

export function quietNow({ enabled, start, end }: Hours, now: number): boolean {
  const date = new Date(now);
  const time = [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
  return enabled && (start < end ? time >= start && time < end : time >= start || time < end);
}

/** When quiet hours last ended, by the clock on the wall. */
export function lastQuietEnd({ end }: Hours, now: number): number {
  const [hour, minute] = end.split(":").map(Number);
  const today = new Date(now);
  const at = (daysAgo: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo, hour, minute).getTime();
  return at(0) > now ? at(1) : at(0);
}

/**
 * How quiet hours hold what came only from GitHub updates, which even an urgent message can't get
 * past: a "message" until the user opens its thread, a "request" for as long as it's waiting.
 */
export type QuietHold = "message" | "request";

const KEY = "deferredPhoneUpdates";
const MAX_RETRY_MS = 60 * 60_000;
/** The quiet hours whose recap last had its dashboard line, or needed none: `end` is when they ended. */
const SUMMARY_KEY = "dashboardRecap";
/** How long after quiet hours the line is still worth sending, such as when the computer was asleep. */
const SUMMARY_MS = 4 * 60 * 60_000;
interface SummaryDone {
  hours: string;
  end: number;
}

interface Origin {
  thread: string;
  turn?: number;
  urgent: boolean;
  priority: Notification["priority"];
  deferred: boolean;
  assistantId?: string | null;
  held?: Mode;
  stamp?: string;
  /** Held whatever its priority, and kept when later turns follow (see keep). */
  quiet?: true;
  /** Only GitHub updates led to it, so quiet hours hold it as this, also once a snooze ends during them. */
  updates?: QuietHold;
  /** The user asked for it, or sleep mode held it though it's urgent, so later turns neither replace it nor make it stale. */
  asked?: true;
}

interface Entry {
  line: string;
  origin: Origin;
}

interface Batch {
  topic: string;
  entries: Entry[];

  attempts: number;
  retryAt: number;
}

/** A message that quiet hours or sleep mode held, or the user asked for: news of its own, whatever its thread has done since. */
const ownNews = ({ origin }: Entry) => !!(origin.quiet || origin.asked) && !origin.stamp;

// Leave room for the count and stay below ntfy's 4 KiB message limit even for Unicode.
function digest(entries: Entry[], summary?: string): Notification {
  const lines = [...(summary ? [summary] : []), ...entries.map(e => e.line)];
  const shown: string[] = [];
  for (const line of lines) {
    if (Buffer.byteLength([...shown, line].join("\n")) > 3900) break;
    shown.push(line);
  }
  const more = lines.length - shown.length;
  if (more) shown.push(`… and ${more} more. Open Nimis to catch up.`);
  return { title: "Nimis · Quiet hours recap", message: shown.join("\n") };
}

/** Only runs while updates are pending, or a dashboard line can be due. Recheck local wall time after sleep and clock changes. */
export class PhoneDigest {
  private batch: Batch | null;
  private timer?: NodeJS.Timeout;
  private sending = false;
  private dirty = false;
  private closed = false;

  constructor(
    private store: Store,
    private settings: () => Phone,
    private now: () => number,
    private fetch?: typeof globalThis.fetch,
    private dismissed: (id: string, stamp: string) => boolean = () => false,
    private approvals: () => ApprovalRequest[] = () => [],
    /** What the dashboard has waiting, for one line in the recap, or null for nothing. */
    private summary?: () => string | null,
  ) {
    // Older queues could store untraceable lines or an overflow count. Neither
    // can be checked against the current recipient, so discard them on upgrade.
    const saved = store.getValue<(Batch & { extra?: number }) | { lines: string[] }>(KEY);
    this.batch = null;
    if (saved && "entries" in saved) {
      const { extra, ...batch } = saved;
      batch.entries = saved.entries.filter(e => e.origin);
      if (batch.entries.length) this.batch = batch;
      this.dirty = extra !== undefined || batch.entries.length !== saved.entries.length || !this.batch;
    } else if (saved) this.dirty = true;
    this.refresh();
  }

  defer(n: Notification, thread: string, routine = true, held?: Mode, unfinished = false, updates?: QuietHold, asked = false, request = false): boolean {
    const { phoneQuietHours, ntfyTopic } = this.settings();
    const night = quietNow(phoneQuietHours, this.now());
    const quiet = !!updates && night;
    const urgent = !routine || n.priority === "high";
    const source = this.store.getThread(thread);
    const deferred = source?.snoozedUntil != null;
    if (!held && !deferred && !quiet && (urgent || !night)) return false;
    // A routine update belongs to the result even when a parallel tool is waiting for approval.
    // Nor is one from an update about that request.
    const approval = urgent && source?.status === "awaiting-approval" && updates !== "message";
    const result = !unfinished && !quiet && (source?.status === "idle" || source?.status === "error") && source.attentionAt !== null;
    // Nobody is there to see it, or what it's about, unless it only says that a request waits.
    const slept = held === "sleep" && urgent && !request;
    const own = asked || slept;
    const origin = { thread, held, assistantId: source?.assistantId ?? null,
      stamp: source && !own && (approval || result) ? attentionStamp(source, this.approvals()) : undefined,
      turn: own ? undefined : this.store.lastInputSequence(thread), urgent, deferred, priority: n.priority ?? "default", ...(quiet && { quiet: true as const }), ...(updates && { updates }), ...(own && { asked: true as const }) };
    const line = n.title ? `${n.title} — ${n.message}` : n.message;
    // A previous settings refresh may have failed during a topic change.
    const batch: Batch = this.batch?.topic === ntfyTopic ? this.batch : { topic: ntfyTopic, entries: [], attempts: 0, retryAt: 0 };
    if (!batch.entries.some(e => e.line === line && e.origin.thread === thread && e.origin.turn === origin.turn && e.origin.urgent === origin.urgent && e.origin.priority === origin.priority && e.origin.stamp === origin.stamp && e.origin.updates === origin.updates)) {
      // Keep only the latest sleeping alert per thread and priority, and
      // never let one that only an update led to replace the user's. An
      // acknowledgement removes exactly the objects included in that POST.
      const entries = deferred && !quiet ? batch.entries.filter(e => ownNews(e) || e.origin.thread !== thread || e.origin.urgent !== urgent || e.origin.priority !== origin.priority || e.origin.updates !== origin.updates) : batch.entries;
      // A count alone cannot be reauthorized. Keep mode updates tied to their source.
      const full = (!deferred || quiet || own) && entries.filter(e => !e.origin.deferred || ownNews(e)).length >= 100;
      if (full) throw new Error("Phone recap full. Keep the update in Nimis.");
      const next = { ...batch, entries: [...entries, { line, origin }] };
      this.store.setSetting(KEY, next);
      this.batch = Object.assign(batch, next);
      this.dirty = false;
    }
    this.refresh();
    return true;
  }

  // A tool or briefing can queue its message before the result gets an unread
  // stamp. Bind it before the UI can mark the result seen or dismiss its alert.
  bindResult(thread: string, at: number): void {
    if (!this.batch) return;
    const turn = this.store.lastInputSequence(thread);
    let changed = false;
    for (const { origin } of this.batch.entries) {
      if (origin.thread === thread && origin.turn === turn && !origin.stamp && !origin.quiet) {
        origin.stamp = String(at);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * A turn on a GitHub update follows, which nobody asked for: what waits to be sent stays, though the
   * thread's latest turn and result are others from now on. Not what the user has already seen.
   */
  keep(thread: string): void {
    const source = this.batch && this.store.getThread(thread);
    if (!source) return;
    let changed = false;
    for (const { origin } of this.batch!.entries) {
      if (origin.thread !== thread || origin.quiet || !this.current(origin, source)) continue;
      // An urgent one only waits for its thread to wake.
      if (origin.urgent) delete origin.turn;
      else origin.quiet = true;
      delete origin.stamp;
      changed = true;
    }
    if (changed) this.persist();
  }

  /** Its thread woke: what only updates led to is held from now on, before the next turn can make it stale. */
  woke(thread: string): void {
    const source = this.batch && this.store.getThread(thread);
    if (!source || !quietNow(this.settings().phoneQuietHours, this.now())) return;
    let changed = false;
    for (const { origin } of this.batch!.entries) {
      if (origin.thread === thread && origin.updates && !origin.quiet && this.current(origin, source)) changed = this.hold(origin);
    }
    if (changed) this.persist();
  }

  /** Whether it's about the thread's latest turn or result, which the user hasn't seen. */
  private current({ stamp, turn }: Origin, source: Thread): boolean {
    return stamp ? !this.dismissed(source.id, stamp) && attentionStamp(source, this.approvals()) === stamp : turn === this.store.lastInputSequence(source.id);
  }

  private hold(origin: Origin): true {
    if (origin.updates === "message") delete origin.stamp;
    return origin.quiet = true;
  }

  // A silent result has no sidebar timestamp to invalidate when it is read. A window left open while
  // the user sleeps counts as reading, so what sleep mode kept as news of its own stays.
  seen(thread: string): void {
    const batch = this.batch;
    if (!batch) return;
    const asleep = attentionMode(this.settings()) === "sleep";
    const entries = batch.entries.filter(e => e.origin.thread !== thread || e.origin.stamp || (asleep && e.origin.asked));
    if (entries.length === batch.entries.length) return;
    batch.entries = entries;
    if (!entries.length) this.batch = null;
    this.persist();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.refresh(), 30_000).unref();
  }

  // A failed background write must neither crash the backend nor trigger a second
  // publish. Retry the local write first, including after an acknowledgement.
  private persist(): boolean {
    try {
      this.store.setSetting(KEY, this.batch);
      this.dirty = false;
      return true;
    } catch {
      this.dirty = true;
      console.warn("[nimis] Could not save phone recap state.");
      this.schedule();
      return false;
    }
  }

  refresh(savedTopic?: string): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    // A saved topic change invalidates pending text even if the next settings
    // read fails and the original topic is restored before the next tick.
    if (savedTopic !== undefined && this.batch && this.batch.topic !== savedTopic) {
      this.batch = null;
      this.persist();
    }
    if (!this.batch && !this.summary) {
      if (this.dirty) this.persist();
      return;
    }
    let phone: Phone;
    try {
      phone = this.settings();
    } catch {
      // Never guess the destination or use stale quiet hours on a transient read failure.
      console.warn("[nimis] Could not read phone recap settings. Will retry.");
      this.schedule();
      return;
    }
    const { ntfyTopic, ntfyToken, phoneQuietHours } = phone;
    // Never forward a previous topic's backlog to a new recipient.
    if (this.batch && this.batch.topic !== ntfyTopic) {
      this.batch = null;
      this.persist();
    }
    if (this.sending || (this.dirty && !this.persist())) return;
    const now = this.now();
    // The dashboard's line can be due with no updates pending.
    const batch = this.batch ?? { topic: ntfyTopic, entries: [], attempts: 0, retryAt: 0 };
    // A clock correction can put a saved deadline days ahead. Save the corrected
    // deadline once so subsequent restarts cannot move it forward again.
    if (batch.retryAt > now + MAX_RETRY_MS) {
      batch.retryAt = now + MAX_RETRY_MS;
      if (!this.persist()) return;
    }
    const quiet = quietNow(phoneQuietHours, now);
    const ready = new Set<Entry>();
    const stale = new Set<Entry>();
    const latest = new Map<string, Entry>();
    const states = new Map<string, { t: Thread; asleep: boolean; seq: number } | null>();
    const mode = attentionMode(phone);
    const approvals = this.approvals();
    for (const entry of batch.entries) {
      const { origin } = entry;
      if (!states.has(origin.thread)) {
        const t = this.store.getThread(origin.thread);
        states.set(origin.thread, t && eligible(this.store, { ...t, settledAt: null })
          ? { t, asleep: t.snoozedUntil !== null, seq: this.store.lastInputSequence(t.id) } : null);
      }
      const state = states.get(origin.thread);
      // A settled thread needs nothing more, but its held message was news of its own.
      if (!state || (state.t.settledAt !== null && !ownNews(entry)) || (origin.assistantId !== undefined && origin.assistantId !== (state.t.assistantId ?? null))
        || (origin.turn !== undefined && origin.turn !== state.seq && !origin.quiet)
        || (origin.stamp && (this.dismissed(origin.thread, origin.stamp) || attentionStamp(state.t, approvals) !== origin.stamp))) {
        stale.add(entry);
        continue;
      }
      // The previous format identified the turn but lacked a result stamp.
      // Bind only a still-unread result from that turn, never a later request.
      if (origin.assistantId === undefined) {
        if (origin.turn === undefined || state.t.attentionAt === null || state.t.status === "awaiting-approval") {
          stale.add(entry);
          continue;
        }
        origin.assistantId = state.t.assistantId ?? null;
        origin.stamp = String(state.t.attentionAt);
        this.dirty = true;
        if (this.dismissed(origin.thread, origin.stamp)) {
          stale.add(entry);
          continue;
        }
      }
      const rules = rulesFor({ routineUpdates: phone.routineUpdates ?? {} }, state.t);
      const kind = origin.urgent ? "decision" : "routine";
      const delivery = rules[mode][kind];
      if (!allowsAlert(delivery)) {
        stale.add(entry);
        continue;
      }
      if (!origin.held && delivery === "digest") {
        origin.held = mode;
        this.dirty = true;
      }
      // One put off by a snooze or Focus, or that couldn't be sent before quiet hours began.
      if (quiet && origin.updates && !origin.quiet) this.dirty = this.hold(origin);
      if (state.asleep) {
        // Later news replaces a sleeping alert, but not news of its own, nor does that replace one.
        if (!ownNews(entry)) {
          const key = JSON.stringify([origin.thread, origin.urgent, origin.priority, origin.updates]);
          const previous = latest.get(key);
          if (previous) stale.add(previous);
          latest.set(key, entry);
        }
        if (!origin.deferred) {
          origin.deferred = true;
          this.dirty = true;
        }
        continue;
      }
      if (delivery !== "digest" && (!quiet || (origin.urgent && !origin.held && !origin.quiet))) ready.add(entry);
    }
    const remove = (sent: Set<Entry>) => {
      batch.entries = batch.entries.filter(entry => !sent.has(entry));
      if (!batch.entries.length) this.batch = null;
    };
    if (stale.size) {
      remove(stale);
      if (this.persist()) this.refresh();
      return;
    }
    if (this.dirty && !this.persist()) return;
    const waiting = now < batch.retryAt;
    const summary = waiting ? null : this.dueSummary(phone, now);
    if (waiting || (!ready.size && !summary)) {
      if (!waiting && !batch.entries.length && this.batch) {
        this.batch = null;
        this.persist();
      }
      // Without quiet hours or a topic no line can come due. Changing either refreshes this.
      if (batch.entries.length || (this.summary && phoneQuietHours.enabled && ntfyTopic)) this.schedule();
      return;
    }
    this.batch = batch;
    // Persist backoff before publishing so a restart can't immediately repeat an in-flight POST.
    batch.retryAt = now + Math.min(MAX_RETRY_MS, 2 ** batch.attempts * 60_000);
    batch.attempts++;
    if (!this.persist()) return;
    if (summary && !this.markSummary(summary.done)) return;
    this.sending = true;
    const recap = digest([...ready], summary?.text);
    if ([...ready].some(e => e.origin.held || e.origin.deferred)) recap.title = "Nimis · Updates";
    if (phone.alertPreview === false) recap.message = hiddenPreview;
    if ([...ready].some(e => e.origin.priority === "high")) recap.priority = "high";
    else if (ready.size && [...ready].every(e => e.origin.priority === "low")) recap.priority = "low";
    void sendNtfy(ntfyTopic, ntfyToken, recap, this.fetch, "error").then(() => {
      if (this.batch !== batch) return;
      // A settings or clock change may have started another quiet period during the request.
      remove(ready);
      batch.attempts = batch.retryAt = 0;
      this.persist();
    }, () => {
      if (summary) this.markSummary(summary.before);
      console.warn("[nimis] Phone recap failed. Will retry outside quiet hours.");
    }).finally(() => {
      this.sending = false;
      this.refresh();
    });
  }

  /**
   * The dashboard's line, once after each night's quiet hours. It counts as said when there was nothing
   * to say, so a question asked later that morning doesn't send one.
   */
  private dueSummary(phone: Phone, now: number): { text: string; done: SummaryDone; before: SummaryDone } | null {
    if (!this.summary) return null;
    const { phoneQuietHours, ntfyTopic } = phone;
    try {
      const before = this.store.getValue<SummaryDone>(SUMMARY_KEY);
      if (!phoneQuietHours.enabled || !ntfyTopic) {
        if (before) this.store.setSetting(SUMMARY_KEY, null);
        return null;
      }
      const done = { hours: `${phoneQuietHours.start}-${phoneQuietHours.end}`, end: lastQuietEnd(phoneQuietHours, now) };
      // Hours just set, or a clock put back: begin with the next time they end.
      if (!before || before.hours !== done.hours || before.end > now) {
        this.store.setSetting(SUMMARY_KEY, done);
        return null;
      }
      if (before.end >= done.end || quietNow(phoneQuietHours, now)) return null;
      const late = now - done.end > SUMMARY_MS;
      const text = late ? null : this.summary();
      // Focus and sleep mode hold routine updates, and this is one. With nothing waiting it's done, whatever comes up before they end.
      if (text) return attentionMode(phone) !== "normal" ? null : { text, done, before };
      this.store.setSetting(SUMMARY_KEY, done);
    } catch {
      console.warn("[nimis] Could not check the dashboard recap. Will retry.");
    }
    return null;
  }

  /** Saved before sending, so a restart can't send it twice, and put back if that fails. */
  private markSummary(done: SummaryDone): boolean {
    try {
      this.store.setSetting(SUMMARY_KEY, done);
      return true;
    } catch {
      console.warn("[nimis] Could not save dashboard recap state.");
      this.schedule();
      return false;
    }
  }
}
