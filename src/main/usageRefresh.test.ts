import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountKey } from "@shared/accounts";
import type { ProviderId } from "@shared/providers";
import type { PlanUsageReport } from "./runner";
import { USAGE_POLL_MS, USAGE_STALE_MS, type UsageRefreshHooks, UsageRefresher } from "./usageRefresh";

const report = (utilization: number): PlanUsageReport => ({ windows: [{ id: "seven_day", utilization, resetsAt: null, status: "allowed" }], complete: false });

/** A refresher on a fake clock, whose reads answer with `answer` (a report, null, or a throw). */
function setUp(options: { providers?: ProviderId[]; answer?: UsageRefreshHooks["read"] } = {}) {
  let now = 1_000_000;
  const reported: Partial<Record<AccountKey, number>> = {};
  const applied: { provider: AccountKey; report: PlanUsageReport }[] = [];
  const outcomes: string[] = [];
  const read = vi.fn<UsageRefreshHooks["read"]>(options.answer ?? (async () => report(0.5)));
  const refresher = new UsageRefresher({
    read,
    accounts: () => options.providers ?? ["claude"],
    reportedAt: (p) => reported[p],
    apply: (provider, r) => {
      applied.push({ provider, report: r });
      reported[provider] = now;
      return true;
    },
    now: () => now,
    outcome: (_, outcome) => outcomes.push(outcome),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { refresher, read, applied, outcomes, reported, settle, advance: (ms: number) => (now += ms), now: () => now };
}

afterEach(() => vi.useRealTimers());

describe("UsageRefresher", () => {
  it("reads at start and every poll interval after the last report", async () => {
    const t = setUp();
    t.refresher.tick();
    await t.settle();
    expect(t.applied).toHaveLength(1);
    t.advance(USAGE_POLL_MS - 1);
    t.refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(1);
    t.advance(1);
    t.refresher.tick();
    await t.settle();
    expect(t.read).toHaveBeenCalledTimes(2);
  });

  it("puts the periodic read off while sessions keep reporting", async () => {
    const t = setUp();
    t.refresher.tick();
    await t.settle();
    t.advance(USAGE_POLL_MS - 1000);
    t.reported.claude = t.now(); // a turn just reported
    t.advance(1000);
    t.refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(1);
  });

  it("reads on demand only usage older than the stale age, and not twice at once", async () => {
    let release!: () => void;
    const t = setUp({ answer: () => new Promise((resolve) => (release = () => resolve(report(0.7)))) });
    t.reported.claude = t.now();
    await t.refresher.refresh();
    expect(t.read).not.toHaveBeenCalled();
    t.advance(USAGE_STALE_MS + 1);
    let waited = false;
    const first = t.refresher.refresh();
    const second = t.refresher.refresh().then(() => (waited = true));
    expect(t.read).toHaveBeenCalledTimes(1);
    // The second waits for the read in flight, as get_usage does.
    await t.settle();
    expect(waited).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(t.applied.map((a) => a.report)).toEqual([report(0.7)]);
  });

  it("keeps the last good usage and backs off when reads fail", async () => {
    const failures: unknown[] = [];
    const t = setUp({ answer: async () => { throw new Error("offline"); } });
    const refresher = new UsageRefresher({
      read: t.read,
      accounts: () => ["claude"],
      reportedAt: () => undefined,
      apply: () => { throw new Error("nothing should be applied"); },
      now: t.now,
      outcome: (_, outcome, error) => failures.push([outcome, error]),
    });
    refresher.tick();
    await t.settle();
    expect(failures).toEqual([["failed", new Error("offline")]]);
    // After one failure the next periodic read comes two minutes later, not a whole poll.
    t.advance(2 * 60_000 - 1);
    refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(1);
    t.advance(1);
    refresher.tick();
    await t.settle();
    expect(t.read).toHaveBeenCalledTimes(2);
    // Then four minutes.
    t.advance(4 * 60_000 - 1);
    refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(2);
    t.advance(1);
    refresher.tick();
    await t.settle();
    expect(t.read).toHaveBeenCalledTimes(3);
    // On demand it waits the same: eight minutes after the third failure.
    t.advance(4 * 60_000);
    await refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(3);
    t.advance(4 * 60_000);
    await refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(4);
  });

  it("backs off for a login without plan usage too, up to an hour, saying it's unavailable", async () => {
    const t = setUp({ answer: async () => null });
    t.refresher.tick();
    await t.settle();
    expect(t.outcomes).toEqual(["unavailable"]);
    t.advance(2 * 60_000 - 1);
    t.refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(1);
    t.advance(1);
    t.refresher.tick();
    await t.settle();
    expect(t.read).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 10; i++) {
      t.advance(60 * 60_000);
      t.refresher.tick();
      await t.settle();
    }
    expect(t.read).toHaveBeenCalledTimes(12);
    // Never more often than hourly, however many failures.
    t.advance(60 * 60_000 - 1);
    t.refresher.tick();
    expect(t.read).toHaveBeenCalledTimes(12);
    expect(t.applied).toEqual([]);
  });

  it("drops a read that a session's newer report overtook", async () => {
    let release!: () => void;
    const t = setUp({ answer: () => new Promise((resolve) => (release = () => resolve(report(0.1)))) });
    const reading = t.refresher.refresh();
    t.advance(1000);
    t.reported.claude = t.now();
    release();
    await reading;
    expect(t.applied).toEqual([]);
  });

  it("only reads enabled providers", async () => {
    const t = setUp({ providers: ["codex"] });
    await t.refresher.refresh();
    expect(t.read.mock.calls.map(([p]) => p)).toEqual(["codex"]);
  });

  it("checks every minute once started, so a Mac waking from sleep catches up", async () => {
    vi.useFakeTimers();
    const t = setUp();
    t.refresher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.read).toHaveBeenCalledTimes(1);
    // Asleep: the wall clock jumps on, then the next tick sees the usage is due.
    t.advance(3 * 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.read).toHaveBeenCalledTimes(2);
    t.refresher.stop();
    t.advance(3 * 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.read).toHaveBeenCalledTimes(2);
  });

  it("cancels a read in flight when stopped, applying nothing", async () => {
    let seen: AbortSignal | undefined;
    let release!: () => void;
    const t = setUp();
    t.read.mockImplementationOnce((_, signal) => {
      seen = signal;
      return new Promise<PlanUsageReport | null>((resolve) => (release = () => resolve(report(0.2))));
    });
    const reading = t.refresher.refresh();
    t.refresher.stop();
    expect(seen?.aborted).toBe(true);
    release();
    await reading;
    expect(t.applied).toEqual([]);
  });

  it("gives up a read that takes too long, counting it as failed", async () => {
    vi.useFakeTimers();
    const outcomes: unknown[] = [];
    let now = 0;
    let reads = 0;
    const refresher = new UsageRefresher({
      read: (_, signal) => {
        reads++;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
      accounts: () => ["claude"],
      reportedAt: () => undefined,
      apply: () => true,
      now: () => now,
      outcome: (_, outcome, error) => outcomes.push([outcome, (error as Error)?.message]),
    }, USAGE_POLL_MS, 5_000);
    const reading = refresher.refresh();
    await vi.advanceTimersByTimeAsync(5_000);
    await reading;
    expect(outcomes).toEqual([["failed", "Reading usage took over 5s."]]);
    // Counted: the next read on demand waits two minutes, not one.
    now = 60_000;
    await refresher.refresh();
    expect(reads).toBe(1);
    now = 120_000;
    void refresher.refresh();
    expect(reads).toBe(2);
    refresher.stop();
  });

  it("reports nothing for a read that fails after it was stopped", async () => {
    let fail!: () => void;
    const t = setUp({ answer: () => new Promise((_, reject) => (fail = () => reject(new Error("closed")))) });
    const reading = t.refresher.refresh();
    t.refresher.stop();
    fail();
    await reading;
    expect(t.outcomes).toEqual([]);
  });

  it("goes back to the usual interval once a read works again", async () => {
    let fail = true;
    const t = setUp({ answer: async () => { if (fail) throw new Error("offline"); return report(0.5); } });
    t.refresher.tick();
    await t.settle();
    t.advance(2 * USAGE_POLL_MS);
    fail = false;
    t.refresher.tick();
    await t.settle();
    expect(t.outcomes).toEqual(["failed", "read"]);
    t.advance(USAGE_POLL_MS);
    t.refresher.tick();
    await t.settle();
    expect(t.read).toHaveBeenCalledTimes(3);
  });

  it("counts a read that was all an old copy as failed", async () => {
    const outcomes: string[] = [];
    const t = setUp();
    const refresher = new UsageRefresher({ read: t.read, accounts: () => ["claude"], reportedAt: () => undefined, apply: () => false, now: t.now, outcome: (_, o) => outcomes.push(o) });
    await refresher.refresh();
    expect(outcomes).toEqual(["failed"]);
    // And backs off: the next read waits two minutes.
    t.advance(60_000);
    await refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
  });

  it("counts an answer with no windows as no plan usage", async () => {
    const t = setUp({ answer: async () => ({ windows: [], complete: false }) });
    await t.refresher.refresh();
    expect(t.outcomes).toEqual(["unavailable"]);
  });

  it("reads a provider again at once after forgetting its failures", async () => {
    const t = setUp({ answer: async () => { throw new Error("offline"); } });
    await t.refresher.refresh();
    t.advance(60_000);
    await t.refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(1);
    t.refresher.forget("claude");
    await t.refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(2);
    // Its earlier failures are gone too: after this one, the gap is two minutes, not four.
    t.advance(2 * 60_000);
    await t.refresher.refresh();
    expect(t.read).toHaveBeenCalledTimes(3);
  });

  it("drops what a read brings that was going when its provider was forgotten", async () => {
    const answers: ((r: PlanUsageReport) => void)[] = [];
    const t = setUp({ answer: () => new Promise((resolve) => answers.push(resolve)) });
    void t.refresher.refresh();
    t.refresher.forget("claude");
    const again = t.refresher.refresh();
    answers[1](report(0.2));
    await again;
    answers[0](report(0.9));
    await t.settle();
    expect(t.applied.map((a) => a.report.windows[0].utilization)).toEqual([0.2]);
    expect(t.outcomes).toEqual(["read"]);
  });
});
