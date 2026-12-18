import type { ProviderId } from "@shared/providers";
import type { AgentEvent } from "./runner";

/** A report of plan usage, as a session's plan-usage event carries it. */
export type PlanUsageReport = Omit<Extract<AgentEvent, { type: "plan-usage" }>, "type">;

/** Reads a provider's plan usage now, without a turn. Null when it has none (an API key). */
export type UsageReader = (provider: ProviderId, signal: AbortSignal) => Promise<PlanUsageReport | null>;

/** How often each provider's usage is read while nothing else has reported it. */
export const USAGE_POLL_MS = 5 * 60_000;
/** Usage older than this is read again when the window shows it or an agent asks for it. */
export const USAGE_STALE_MS = 2 * 60_000;
/** Reads of one provider on demand are at least this far apart (doubling after each failure). */
const MIN_GAP_MS = 60_000;
/** The longest wait after failures, or for a login that has no plan usage to read. */
const MAX_BACKOFF_MS = 60 * 60_000;
/** A read that takes longer than this is given up and counts as a failure. */
const READ_TIMEOUT_MS = 30_000;
/** How often the timer checks what's due. Short, so a Mac waking from sleep reads within a minute. */
const TICK_MS = 60_000;

export interface UsageRefreshHooks {
  read: UsageReader;
  /** The providers whose usage to keep fresh (the enabled ones). */
  providers(): ProviderId[];
  /** When the provider's usage was last reported, from any source; undefined if never. */
  reportedAt(provider: ProviderId): number | undefined;
  /** Records a report read at `startedAt` (unless something newer came meanwhile). */
  apply(provider: ProviderId, report: PlanUsageReport): void;
  now(): number;
  /** Failed reads, for the log. */
  failed?(provider: ProviderId, error: unknown): void;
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
 * demand when it is older than USAGE_STALE_MS. Failures back off, doubling up to an hour, and keep
 * the last good usage: a failed read changes nothing.
 */
export class UsageRefresher {
  private states = new Map<ProviderId, ProviderState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private abort = new AbortController();

  constructor(private hooks: UsageRefreshHooks, private pollMs = USAGE_POLL_MS) {}

  start(): void {
    if (this.timer || this.pollMs <= 0) return;
    this.timer = setInterval(() => this.tick(), Math.min(TICK_MS, this.pollMs));
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
  }

  /** Reads every provider that is due a periodic read. */
  tick(): void {
    for (const provider of this.hooks.providers()) {
      const state = this.state(provider);
      const due = Math.max(state.attemptAt + this.backoff(state, this.pollMs), (this.hooks.reportedAt(provider) ?? -Infinity) + this.pollMs);
      if (this.hooks.now() >= due) void this.read(provider);
    }
  }

  /**
   * Reads each given provider whose usage is older than `maxAgeMs`, unless one was read too recently
   * (see MIN_GAP_MS). Resolves once those reads have finished, whether or not they succeeded.
   */
  async refresh(providers: ProviderId[] = this.hooks.providers(), maxAgeMs = USAGE_STALE_MS): Promise<void> {
    const enabled = new Set(this.hooks.providers());
    const now = this.hooks.now();
    await Promise.all(providers.filter((p) => enabled.has(p)).map((provider) => {
      const state = this.state(provider);
      if (state.running) return state.running;
      if ((this.hooks.reportedAt(provider) ?? -Infinity) > now - maxAgeMs) return;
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
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    state.running = (async () => {
      try {
        const report = await this.hooks.read(provider, signal);
        if (this.abort.signal.aborted) return;
        if (!report?.windows.length) {
          state.failures++;
          return;
        }
        state.failures = 0;
        // A session that reported while this read was going is newer than it.
        if ((this.hooks.reportedAt(provider) ?? -Infinity) > startedAt) return;
        this.hooks.apply(provider, report);
      } catch (error) {
        state.failures++;
        if (!this.abort.signal.aborted) this.hooks.failed?.(provider, error);
      } finally {
        state.running = null;
      }
    })();
    return state.running;
  }
}
