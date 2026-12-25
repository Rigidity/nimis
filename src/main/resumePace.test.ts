import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAMPLE_MS } from "./machine";
import { CPU_PATIENCE_MS, CRASH_GAP_MS, RESUME_GAP_MS, ResumePace, stoppedAgain } from "./resumePace";

describe("the pace threads are resumed at", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup(crashed = false) {
    // When memory was last short and the processors last busy, and until when they still are.
    const t = { short: -Infinity, busy: -Infinity, changes: [] as string[], reads: 0 };
    const start = Date.now();
    const now = () => Date.now() - start;
    const lately = (at: number, ms: number) => now() - Math.min(at, now()) < ms;
    const machine = {
      read: async () => void t.reads++,
      quietFor: (ms: number, cpu: boolean) => !lately(t.short, ms) && !(cpu && lately(t.busy, ms)),
    };
    const pace = new ResumePace(machine, crashed, () => t.changes.push(pace.why), undefined, now);
    /** How long the next one waits, to within a reading. */
    const wait = async (ask: () => boolean = () => false) => {
      const from = now();
      let done = false;
      void pace.next(ask).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; !done && i < 1_000; i++) await vi.advanceTimersByTimeAsync(SAMPLE_MS);
      return done ? now() - from : Infinity;
    };
    return Object.assign(t, { pace, now, wait });
  }

  it("leaves 20 seconds between threads on a calm computer", async () => {
    const t = setup();
    t.pace.resumed();
    expect(await t.wait()).toBe(RESUME_GAP_MS);
    t.pace.resumed();
    expect(await t.wait()).toBe(RESUME_GAP_MS);
    // What the last one took to get going counts.
    t.pace.resumed();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await t.wait()).toBe(5_000);
    expect(t.changes).toEqual([]);
  });

  it("waits until the computer has been calm for as long, and says it's busy", async () => {
    const t = setup();
    t.pace.resumed();
    t.short = 60_000;
    expect(await t.wait()).toBe(60_000 + RESUME_GAP_MS);
    expect(t.changes).toEqual(["busy", "turn"]);
  });

  it("waits for busy processors for ten minutes at most, but for memory as long as it takes", async () => {
    const t = setup();
    t.pace.resumed();
    t.busy = Infinity;
    expect(await t.wait()).toBe(CPU_PATIENCE_MS);
    t.pace.resumed();
    t.short = t.now() + 60 * 60_000;
    expect(await t.wait()).toBe(60 * 60_000 + RESUME_GAP_MS);
  });

  it("leaves two calm minutes after the first thread when Nimis had stopped unexpectedly, and says so", async () => {
    const t = setup(true);
    expect(t.pace.why).toBe("crash");
    t.pace.resumed();
    t.busy = 30_000;
    expect(await t.wait()).toBe(30_000 + CRASH_GAP_MS);
    // Past the two minutes, it's the computer they wait for.
    expect(t.changes).toEqual(["busy", "turn"]);
    t.pace.resumed();
    expect(await t.wait()).toBe(RESUME_GAP_MS);
  });

  it("goes on at once when told to, or woken for it", async () => {
    const t = setup();
    t.pace.resumed();
    t.short = Infinity;
    expect(await t.wait(() => true)).toBe(0);
    let now = false;
    let done = false;
    void t.pace.next(() => now).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(SAMPLE_MS * 10);
    // Woken for something else.
    t.pace.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    now = true;
    t.pace.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it("keeps the times docs/conversations.md gives (change both)", () => {
    expect([RESUME_GAP_MS, CRASH_GAP_MS, CPU_PATIENCE_MS]).toEqual([20_000, 120_000, 600_000]);
  });
});

it("knows a second unexpected stop within an hour from a later one", () => {
  const values = new Map<string, unknown>();
  const store = { getValue: <T>(key: string) => (values.get(key) as T) ?? null, setSetting: (key: string, value: unknown) => void values.set(key, value) };
  const minutes = (n: number) => 1_000_000_000 + n * 60_000;
  expect(stoppedAgain(store, minutes(0))).toBe(false);
  expect(stoppedAgain(store, minutes(59))).toBe(true);
  expect(stoppedAgain(store, minutes(118))).toBe(true);
  expect(stoppedAgain(store, minutes(178))).toBe(false);
  // The clock was set back since.
  expect(stoppedAgain(store, minutes(100))).toBe(false);
});
