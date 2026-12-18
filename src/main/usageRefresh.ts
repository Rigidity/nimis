import type { ProviderId } from "@shared/providers";
import type { PlanUsageReport } from "./runner";

/** Reads a provider's plan usage now, without a turn. Null when it has none (an API key). */
export type UsageReader = (provider: ProviderId, signal: AbortSignal) => Promise<PlanUsageReport | null>;

/** How often each provider's usage is read while nothing else has reported it. */
export const USAGE_POLL_MS = 5 * 60_000;
/** Usage older than this is read again when the app shows it (getUsage) or an agent asks for it (get_usage). */
export const USAGE_STALE_MS = 2 * 60_000;
/** Reads of one provider are at least this far apart; after failures the gap doubles with each one. */
const MIN_GAP_MS = 60_000;
/** The longest wait after failures, or for a login that has no plan usage to read. */
const MAX_BACKOFF_MS = 60 * 60_000;
/** A read that takes longer than this is given up and counts as a failure. get_usage waits for it. */
const READ_TIMEOUT_MS = 15_000;
/** How often the timer checks what's due. Short, so a Mac waking from sleep reads within a minute. */
const TICK_MS = 60_000;

export interface UsageRefreshHooks {
  read: UsageReader;
  /** The providers whose usage to keep fresh (the enabled ones). */
  providers(): ProviderId[];
  /** When the provider's usage was last reported, from any source; undefined if never. */
  reportedAt(provider: ProviderId): number | undefined;
  /** Records a report read between turns; false if nothing in it was recorded (an old copy), which counts as a failed read. */
  apply(provider: ProviderId, report: PlanUsageReport): boolean;
  now(): number;
  /** How each read went: "unavailable" when the login has no plan usage to read, with the error when it failed. */
  outcome(provider: ProviderId, outcome: "read" | "unavailable" | "failed", error?: unknown): void;
}

interface ProviderState {
  /** When the last read started; -Infinity before the first. */
  attemptAt: number;
  /** Reads in a row that failed or found no plan usage. */
  failures: number;
  running: Promise<void> | null;
}

/**
 * Keeps each provider's plan usage fresh without waiting for a turn: reads it every USAGE_POLL_MS
 * (counted from the last report from anywhere, so running threads keep it fresh for free), and on
 * demand when it is older than USAGE_STALE_MS. Failed reads, and logins without plan usage, are
 * tried again after 2 minutes, doubling up to an hour. A failed read keeps the last good usage.
 */
export class UsageRefresher {
  private states = new Map<ProviderId, ProviderState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private abort = new AbortController();

  constructor(private hooks: UsageRefreshHooks, private pollMs = USAGE_POLL_MS, private readTimeoutMs = READ_TIMEOUT_MS) {}

  start(): void {
    if (this.timer || this.pollMs <= 0) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
  }

  /** Forgets a provider's failures and last read, so it's read again at once (as when it's turned back on). */
  forget(provider: ProviderId): void {
    const state = this.state(provider);
    state.attemptAt = -Infinity;
    state.failures = 0;
  }

  /** Reads every provider that is due a periodic read. */
  tick(): void {
    for (const provider of this.hooks.providers()) {
      const state = this.state(provider);
      // After a failure (say, waking before the network is back) the next try comes after the backoff, not a whole poll.
      const retry = state.failures ? this.backoff(state, MIN_GAP_MS) : this.pollMs;
      const due = Math.max(state.attemptAt + retry, (this.hooks.reportedAt(provider) ?? -Infinity) + this.pollMs);
      if (this.hooks.now() >= due) void this.read(provider);
    }
  }

  /**
   * Reads each provider whose usage is older than USAGE_STALE_MS, unless one was read too recently
   * (see MIN_GAP_MS). Resolves once those reads have finished, whether or not they succeeded.
   */
  async refresh(): Promise<void> {
    const now = this.hooks.now();
    await Promise.all(this.hooks.providers().map((provider) => {
      const state = this.state(provider);
      if (state.running) return state.running;
      if ((this.hooks.reportedAt(provider) ?? -Infinity) > now - USAGE_STALE_MS) return;
      if (now < state.attemptAt + this.backoff(state, MIN_GAP_MS)) return;
      return this.read(provider);
    }));
  }

  private state(provider: ProviderId): ProviderState {
    let state = this.states.get(provider);
    if (!state) this.states.set(provider, (state = { attemptAt: -Infinity, failures: 0, running: null }));
    return state;
  }

  private backoff(state: ProviderState, base: number): number {
    return state.failures ? Math.min(base * 2 ** state.failures, MAX_BACKOFF_MS) : base;
  }

  private read(provider: ProviderId): Promise<void> {
    const state = this.state(provider);
    if (state.running) return state.running;
    if (this.abort.signal.aborted) return Promise.resolve();
    const startedAt = this.hooks.now();
    state.attemptAt = startedAt;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error(`Reading usage took over ${this.readTimeoutMs / 1000}s.`)), this.readTimeoutMs);
    timer.unref?.();
    const signal = AbortSignal.any([this.abort.signal, timeout.signal]);
    state.running = (async () => {
      try {
        const report = await this.hooks.read(provider, signal);
        if (this.abort.signal.aborted) return;
        if (!report?.windows.length) {
          state.failures++;
          this.hooks.outcome(provider, "unavailable");
          return;
        }
        // A session that reported while this read was going is newer than it. (Codex reports carry
        // their own read time, which applyPlanUsage also checks; Claude's don't.)
        if ((this.hooks.reportedAt(provider) ?? -Infinity) <= startedAt && !this.hooks.apply(provider, report)) {
          throw new Error("The read had nothing newer than what was already known.");
        }
        state.failures = 0;
        this.hooks.outcome(provider, "read");
      } catch (error) {
        state.failures++;
        if (!this.abort.signal.aborted) this.hooks.outcome(provider, "failed", error);
      } finally {
        clearTimeout(timer);
        state.running = null;
      }
    })();
    return state.running;
  }
}
