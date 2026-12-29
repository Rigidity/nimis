import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EASE_MS, type MemoryPressure, realCpuTimes, SAMPLE_MS } from "./machine";
import { CRASH_GAP_MS, RESUME_GAP_MS, ResumePace, stoppedAgain } from "./resumePace";

// The shared test setup has already loaded the monitor with the real OS module.
vi.hoisted(() => vi.resetModules());
// Every processor stays saturated for the entire restart.
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  cpus: () => [{ times: { user: Date.now(), nice: 0, sys: 0, idle: 0, irq: 0 } }],
}));

describe("the pace threads are resumed at", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup(crashed = false) {
    const t = { level: "normal" as MemoryPressure, fails: false, changes: [] as string[] };
    const memory = {
      pressure: async () => {
        if (t.fails) throw new Error("no pressure reading");
        return t.level;
      },
    };
    const pace = new ResumePace(memory, crashed, () => t.changes.push(pace.why), undefined, Date.now);
    const wait = async (ms: number) => {
      const done = vi.fn();
      const next = pace.next(() => false).then(done);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledOnce();
      await next;
    };
    return Object.assign(t, { pace, wait });
  }

  it("starts immediately and leaves 3 seconds between starts even with no idle CPU time", async () => {
    const t = setup();
    const cpu = realCpuTimes();
    await t.pace.next(() => false);
    t.pace.resumed();
    await t.wait(3_000);
    t.pace.resumed();
    await t.wait(3_000);
    t.pace.resumed();
    await vi.advanceTimersByTimeAsync(1_000);
    await t.wait(2_000);
    expect(realCpuTimes()).toEqual({ idle: cpu.idle, total: cpu.total + 9_000 });
    expect(t.changes).toEqual([]);
  });

  it("pauses for sustained pressure, then resumes without a wake or a burst", async () => {
    const t = setup();
    t.pace.resumed();
    const done = vi.fn();
    void t.pace.next(() => false).then(done);
    await vi.advanceTimersByTimeAsync(1_000);
    t.level = "raised";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.pace.why).toBe("busy");
    t.level = "critical";
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(done).not.toHaveBeenCalled();
    t.level = "normal";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toHaveBeenCalledOnce();
    expect(t.changes).toEqual(["busy", "turn"]);
    t.pace.resumed();
    await t.wait(3_000);
  });

  it("holds through a missed pressure reading until a normal sample", async () => {
    const t = setup();
    t.pace.resumed();
    t.level = "critical";
    setTimeout(() => { t.fails = true; }, 1_000);
    setTimeout(() => { t.fails = false; t.level = "normal"; }, 4_000);
    await t.wait(6_000);
    expect(t.changes).toEqual(["busy", "turn"]);
  });

  it("expires a stale warning if pressure readings never recover", async () => {
    const t = setup();
    t.level = "raised";
    setTimeout(() => { t.fails = true; }, 1_000);
    await t.wait(EASE_MS);
    expect(t.changes).toEqual(["busy", "turn"]);
  });

  it("keeps the two-minute gap only after the first start following an unexpected stop", async () => {
    const t = setup(true);
    await t.pace.next(() => false);
    t.pace.resumed();
    expect(t.pace.why).toBe("crash");
    await t.wait(120_000);
    expect(t.changes).toEqual(["crash", "turn"]);
    t.pace.resumed();
    await t.wait(3_000);
  });

  it("still requires two minutes clear of memory pressure after a crash", async () => {
    const t = setup(true);
    t.pace.resumed();
    t.level = "raised";
    setTimeout(() => { t.level = "normal"; }, 30_001);
    await t.wait(30_000 + CRASH_GAP_MS);
    expect(t.changes).toEqual(["crash", "busy", "crash", "turn"]);
  });

  it("goes on at once when told to, or woken for it", async () => {
    const t = setup();
    t.pace.resumed();
    t.level = "raised";
    await t.pace.next(() => true);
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
    expect([RESUME_GAP_MS, CRASH_GAP_MS]).toEqual([3_000, 120_000]);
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
