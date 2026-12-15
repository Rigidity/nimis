import type { Settings } from "@shared/types";
import type { Store } from "./db";
import { sendNtfy, type Notification } from "./ntfy";

type Hours = Settings["phoneQuietHours"];
type Phone = Pick<Settings, "phoneQuietHours" | "ntfyTopic" | "ntfyToken">;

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

const KEY = "deferredPhoneUpdates";
const MAX_RETRY_MS = 60 * 60_000;
interface Origin {
  thread: string;
  turn?: number;
  urgent: boolean;
  deferred: boolean;
}

interface Batch {
  origins?: (Origin | null)[];
  topic: string;
  lines: string[];
  extra: number;
  attempts: number;
  retryAt: number;
}

// Leave room for the count and stay below ntfy's 4 KiB message limit even for Unicode.
function digest({ lines, extra }: Batch): Notification {
  const shown: string[] = [];
  for (const line of lines) {
    if (Buffer.byteLength([...shown, line].join("\n")) > 3900) break;
    shown.push(line);
  }
  const more = lines.length + extra - shown.length;
  if (more) shown.push(`… and ${more} more. Open Nimis to catch up.`);
  return { title: "Nimis · Quiet hours recap", message: shown.join("\n") };
}

/** Only runs while updates are pending. Recheck local wall time after sleep and clock changes. */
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
  ) {
    this.batch = store.getValue<Batch>(KEY);
    this.refresh();
  }

  defer(n: Notification, thread?: string, routine = true): boolean {
    const { phoneQuietHours, ntfyTopic } = this.settings();
    const urgent = !routine || n.priority === "high";
    const deferred = !!thread && this.store.getThread(thread)?.snoozedUntil != null;
    if (!deferred && (urgent || !quietNow(phoneQuietHours, this.now()))) return false;
    const origin = thread ? { thread, turn: this.store.lastInputSequence(thread), urgent, deferred } : null;
    const line = n.title ? `${n.title} — ${n.message}` : n.message;
    // A previous settings refresh may have failed during a topic change.
    const batch: Batch = this.batch?.topic === ntfyTopic ? this.batch : { topic: ntfyTopic, lines: [], extra: 0, attempts: 0, retryAt: 0 };
    const origins = batch.origins ?? batch.lines.map(() => null);
    if (!batch.lines.some((l, i) => l === line && origins[i]?.thread === thread && origins[i]?.turn === origin?.turn)) {
      // An enqueue that failed must never appear in a later delivery. Keep the identity
      // of an in-flight batch so its acknowledgement still clears only its own prefix.
      // Coalesce a sleeping source separately, so it cannot crowd out unrelated
      // alerts or contribute to an anonymous count sent before wake.
      const replace = deferred && !this.sending ? origins.findIndex(o => o?.thread === thread && o?.urgent === urgent) : -1;
      const lines = [...batch.lines];
      const sources = [...origins];
      if (replace >= 0) {
        lines.splice(replace, 1);
        sources.splice(replace, 1);
      }
      const next = lines.length < 100 || deferred
        ? { ...batch, lines: [...lines, line], origins: [...sources, origin] }
        : { ...batch, extra: batch.extra + 1 };
      this.store.setSetting(KEY, next);
      this.batch = Object.assign(batch, next);
      this.dirty = false;
    }
    this.refresh();
    return true;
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
    const batch = this.batch;
    if (!batch) {
      if (this.dirty) this.persist();
      return;
    }
    // A saved topic change invalidates pending text even if the next settings
    // read fails and the original topic is restored before the next tick.
    if (savedTopic !== undefined && batch.topic !== savedTopic) {
      this.batch = null;
      this.persist();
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
    if (batch.topic !== ntfyTopic) {
      this.batch = null;
      this.persist();
      return;
    }
    if (this.sending || (this.dirty && !this.persist())) return;
    const now = this.now();
    // A clock correction can put a saved deadline days ahead. Save the corrected
    // deadline once so subsequent restarts cannot move it forward again.
    if (batch.retryAt > now + MAX_RETRY_MS) {
      batch.retryAt = now + MAX_RETRY_MS;
      if (!this.persist()) return;
    }
    const quiet = quietNow(phoneQuietHours, now);
    const ready = new Set<number>();
    const stale = new Set<number>();
    const origins = batch.origins ?? batch.lines.map(() => null);
    const states = new Map<string, { asleep: boolean; seq: number } | null>();
    for (const [i, origin] of origins.entries()) {
      if (origin) {
        if (!states.has(origin.thread)) {
          const t = this.store.getThread(origin.thread);
          states.set(origin.thread, t && t.settledAt === null
            ? { asleep: t.snoozedUntil !== null, seq: this.store.lastInputSequence(t.id) } : null);
        }
        const state = states.get(origin.thread);
        if (!state || (origin.deferred && origin.turn !== state.seq)) {
          stale.add(i);
          continue;
        }
        if (state.asleep) {
          if (!origin.deferred) {
            origin.deferred = true;
            this.dirty = true;
          }
          continue;
        }
      }
      if (!quiet || origin?.urgent) ready.add(i);
    }
    const remove = (indexes: Set<number>) => {
      batch.lines = batch.lines.filter((_, i) => !indexes.has(i));
      batch.origins = batch.origins?.filter((_, i) => !indexes.has(i));
      if (!batch.lines.length && !batch.extra) this.batch = null;
    };
    if (stale.size) {
      remove(stale);
      if (this.persist()) this.refresh();
      return;
    }
    if (this.dirty && !this.persist()) return;
    if ((!ready.size && (quiet || !batch.extra)) || now < batch.retryAt) {
      this.schedule();
      return;
    }
    // Persist backoff before publishing so a restart can't immediately repeat an in-flight POST.
    batch.retryAt = now + Math.min(MAX_RETRY_MS, 2 ** batch.attempts * 60_000);
    batch.attempts++;
    if (!this.persist()) return;
    this.sending = true;
    const extra = quiet ? 0 : batch.extra;
    const recap = digest({ ...batch, extra, lines: batch.lines.filter((_, i) => ready.has(i)) });
    if ([...ready].some(i => origins[i]?.deferred)) recap.title = "Nimis · Updates";
    if ([...ready].some(i => origins[i]?.urgent)) recap.priority = "high";
    void sendNtfy(ntfyTopic, ntfyToken, recap, this.fetch, "error").then(() => {
      if (this.batch !== batch) return;
      // A settings or clock change may have started another quiet period during the request.
      batch.extra -= extra;
      remove(ready);
      batch.attempts = batch.retryAt = 0;
      if (!batch.lines.length && !batch.extra) this.batch = null;
      this.persist();
    }, () => {
      console.warn("[nimis] Phone recap failed. Will retry outside quiet hours.");
    }).finally(() => {
      this.sending = false;
      this.refresh();
    });
  }
}
