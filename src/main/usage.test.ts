import { describe, expect, it } from "vitest";
import { type PlanUsage, usageStopFor } from "@shared/types";
import { claudeRecord, rateLimitWindows } from "./claude/events";
import { applyPlanUsage, calibrate, claudeReadAgainst, estimateShares, turnCost as neutralTurnCost, withoutReadings } from "./usage";

/** Folds a Claude Code rate_limit_info into usage, as a live session's report is. */
function applyRateLimitInfo(previous: PlanUsage | null, info: unknown, at: number): PlanUsage | null {
  const report = rateLimitWindows(info);
  return report ? applyPlanUsage(previous, report, at) : null;
}

/** What a Claude Code result says the turn cost. */
function turnCost(result: Record<string, unknown>, previousTotal: number): number | null {
  const end = claudeRecord({ type: "result", subtype: "success", ...result });
  if (end?.kind !== "turn-end") throw new Error("Not a turn's end.");
  return neutralTurnCost(end, previousTotal);
}

describe("applyRateLimitInfo", () => {
  it("takes every window from unifiedWindows, replacing what was known", () => {
    const previous = { windows: [{ id: "seven_day_opus", utilization: 0.9, resetsAt: null, status: "allowed" }], at: 1 };
    const usage = applyRateLimitInfo(
      previous,
      {
        status: "allowed",
        rateLimitType: "seven_day",
        unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 100, status: "allowed" }, seven_day: { utilization: 0.15, resetsAt: 200, status: "allowed" } },
      },
      5,
    );
    expect(usage).toEqual({
      windows: [
        { id: "five_hour", utilization: 0.42, resetsAt: 100_000, status: "allowed", readings: [{ at: 5, utilization: 0.42 }] },
        { id: "seven_day", utilization: 0.15, resetsAt: 200_000, status: "allowed", readings: [{ at: 5, utilization: 0.15 }] },
      ],
      at: 5,
    });
  });

  it("updates the one window an older CLI reports and keeps the others", () => {
    const previous = { windows: [{ id: "five_hour", utilization: 0.4, resetsAt: null, status: "allowed" }, { id: "seven_day", utilization: 0.1, resetsAt: null, status: "allowed" }], at: 1 };
    const usage = applyRateLimitInfo(previous, { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.8, resetsAt: 10 }, 2);
    expect(usage?.windows).toEqual([
      { id: "five_hour", utilization: 0.4, resetsAt: null, status: "allowed" },
      { id: "seven_day", utilization: 0.8, resetsAt: 10_000, status: "allowed_warning", readings: [{ at: 2, utilization: 0.8 }] },
    ]);
  });

  describe("readings", () => {
    const minute = 60_000;
    const hour = 60 * minute;
    const start = 1_000 * hour;
    const resetsAt = start / 1000 + 100 * 3600;
    const report = (previous: PlanUsage | null, utilization: number, at: number, resets = resetsAt) =>
      applyRateLimitInfo(previous, { unifiedWindows: { seven_day: { utilization, resetsAt: resets } } }, at)!;
    const readingsOf = (usage: PlanUsage) => usage.windows[0].readings;

    it("adds a reading when utilization moves, or every five minutes while it holds", () => {
      let usage = report(null, 0.2, start);
      usage = report(usage, 0.2, start + minute);
      usage = report(usage, 0.21, start + 2 * minute);
      usage = report(usage, 0.21, start + 6 * minute);
      usage = report(usage, 0.21, start + 7 * minute + 1);
      expect(readingsOf(usage)).toEqual([
        { at: start, utilization: 0.2 },
        { at: start + 2 * minute, utilization: 0.21 },
        { at: start + 7 * minute + 1, utilization: 0.21 },
      ]);
    });

    it("keeps them for as long as the window, and only the ends of a steady stretch", () => {
      let usage = report(null, 0.2, start);
      for (let m = 5; m <= 300; m += 5) usage = report(usage, 0.2, start + m * minute);
      expect(readingsOf(usage)).toEqual([{ at: start, utilization: 0.2 }, { at: start + 5 * hour, utilization: 0.2 }]);
      usage = report(usage, 0.3, start + 6 * hour);
      const week = 7 * 24 * hour;
      usage = report(usage, 0.4, start + week + hour, resetsAt + 30 * 24 * 3600);
      expect(readingsOf(usage)).not.toContainEqual({ at: start, utilization: 0.2 });
      expect(readingsOf(usage)).toContainEqual({ at: start + 5 * hour, utilization: 0.2 });
      let short: PlanUsage | null = null;
      for (let h = 0; h <= 6; h++) short = applyRateLimitInfo(short, { unifiedWindows: { five_hour: { utilization: 0.1 + h / 100, resetsAt } } }, start + h * hour);
      expect(readingsOf(short!)![0]).toEqual({ at: start + hour, utilization: 0.11 });
    });

    it("keeps them through reports that differ by a point", () => {
      let usage = report(null, 0.2, start);
      const reports = [0.21, 0.2, 0.21, 0.2, 0.22, 0.21];
      reports.forEach((u, i) => (usage = report(usage, u, start + (i + 1) * minute)));
      expect(readingsOf(usage)).toEqual([
        { at: start, utilization: 0.2 },
        { at: start + minute, utilization: 0.21 },
        { at: start + 4 * minute, utilization: 0.21 },
        { at: start + 5 * minute, utilization: 0.22 },
        { at: start + 6 * minute, utilization: 0.22 },
      ]);
      // What's shown, and the usage stop, still go by the report itself.
      expect(usage.windows[0]).toMatchObject({ utilization: 0.21 });
      expect(usage.windows[0]).not.toHaveProperty("startedAt");
    });

    it("notes an early reset, when usage goes back to nothing with the same reset time, and keeps what came before", () => {
      const at = start + 10 * minute;
      let usage = report(report(null, 0.7, start), 0, at);
      expect(usage.windows[0]).toMatchObject({ startedAt: at, readings: [{ at: start, utilization: 0.7 }, { at, utilization: 0 }] });
      // It lasts for the rest of the period, wobbles and all, then goes at the scheduled reset.
      for (const [i, u] of [0.02, 0.01, 0.03].entries()) usage = report(usage, u, at + (i + 1) * hour);
      expect(usage.windows[0].startedAt).toBe(at);
      const next = report(usage, 0.01, resetsAt * 1000 + hour, resetsAt + 7 * 24 * 3600);
      expect(next.windows[0]).not.toHaveProperty("startedAt");
      expect(readingsOf(next)!.slice(-3)).toEqual([{ at: at + 3 * hour, utilization: 0.03 }, { at: resetsAt * 1000, utilization: 0 }, { at: resetsAt * 1000 + hour, utilization: 0.01 }]);
      // Usage already creeping up when the reset is first seen.
      expect(readingsOf(report(report(null, 0.7, start), 0.02, at))).toEqual([{ at: start, utilization: 0.7 }, { at, utilization: 0 }, { at, utilization: 0.02 }]);
    });

    it("marks a scheduled reset even when more is used by the next report than before it", () => {
      const usage = report(report(null, 0.1, start), 0.3, resetsAt * 1000 + 24 * hour, resetsAt + 7 * 24 * 3600);
      expect(readingsOf(usage)).toEqual([{ at: start, utilization: 0.1 }, { at: resetsAt * 1000, utilization: 0 }, { at: resetsAt * 1000 + 24 * hour, utilization: 0.3 }]);
    });

    it("marks a reset that comes early with a new reset time, without an early start", () => {
      const at = start + 10 * minute;
      const usage = report(report(null, 0.2, start), 0, at, resetsAt + 3 * 24 * 3600);
      expect(readingsOf(usage)).toEqual([{ at: start, utilization: 0.2 }, { at, utilization: 0 }]);
      expect(usage.windows[0]).not.toHaveProperty("startedAt");
    });

    it("starts again when the limit itself changes, as with a plan upgrade", () => {
      for (const after of [0.58, 0.15, 0.03]) {
        const usage = report(report(null, 0.6, start), after, start + 20 * minute);
        expect(readingsOf(usage)).toEqual([{ at: start + 20 * minute, utilization: after }]);
        expect(usage.windows[0]).not.toHaveProperty("startedAt");
      }
    });

    it("starts again for another account, whose week began before the last reading", () => {
      const at = start + 20 * minute;
      for (const after of [0.2, 0.7]) {
        const usage = report(report(report(null, 0.6, start), 0, start + minute), after, at, resetsAt + 24 * 3600);
        expect(readingsOf(usage)).toEqual([{ at, utilization: after }]);
        expect(usage.windows[0]).not.toHaveProperty("startedAt");
      }
    });

    it("forgets an old copy from before an early reset that a read brought back after it", () => {
      const at = start + hour;
      const copied = report(report(report(null, 0.6, start), 0.01, at), 0.6, at + 20 * minute);
      for (const next of [0.02, 0.04]) {
        const usage = report(copied, next, at + 25 * minute);
        expect(usage.windows[0].startedAt).toBe(at);
        expect(readingsOf(usage)).toEqual([{ at: start, utilization: 0.6 }, { at, utilization: 0 }, { at, utilization: 0.01 }, { at: at + 25 * minute, utilization: next }]);
      }
      // Once a copy can't be that old, another early reset is one.
      expect(report(report(copied, 0.7, at + 2 * hour), 0, at + 3 * hour).windows[0].startedAt).toBe(at + 3 * hour);
    });

    it("isn't taken for reset by a report that still has the old reset time or none", () => {
      const after = resetsAt * 1000 + hour;
      expect(readingsOf(report(report(null, 0.2, start), 0.2, after))).toEqual([{ at: start, utilization: 0.2 }, { at: after, utilization: 0.2 }]);
      const windows = [{ id: "seven_day", utilization: 0, resetsAt: null, status: "allowed" }];
      const idle = applyPlanUsage(report(null, 0.2, start), { windows, complete: true }, after)!;
      expect(readingsOf(idle)).toEqual([{ at: start, utilization: 0.2 }, { at: resetsAt * 1000, utilization: 0 }, { at: after, utilization: 0 }]);
      const early = applyPlanUsage(report(report(null, 0.2, start), 0, start + hour), { windows, complete: true }, after)!;
      expect(early.windows[0]).not.toHaveProperty("startedAt");
      // Before the reset, a missing reset time says nothing.
      const missing = applyPlanUsage(report(null, 0.2, start), { windows: [{ ...windows[0], utilization: 0.21 }], complete: true }, start + hour)!;
      expect(readingsOf(missing)).toEqual([{ at: start, utilization: 0.2 }, { at: start + hour, utilization: 0.21 }]);
    });

    it("leaves the usage stop to the reports themselves", () => {
      let usage = report(null, 0.8, start);
      for (const [i, u] of [0.79, 0.8, 0.79, 0].entries()) {
        usage = report(usage, u, start + (i + 1) * minute);
        expect(usageStopFor("claude", usage, 80, start + (i + 1) * minute) !== null).toBe(u >= 0.8);
      }
    });

    it("notes an early reset of a Codex limit the same way", () => {
      const codex = (previous: PlanUsage | null, utilization: number, at: number) =>
        applyPlanUsage(previous, { windows: [{ id: "seven_day", utilization, resetsAt: resetsAt * 1000, status: "allowed" }], complete: false, codex: {} }, at)!;
      const usage = codex(codex(codex(null, 0.5, start), 0, start + hour), 0.04, start + 2 * hour);
      expect(usage.windows[0]).toMatchObject({ startedAt: start + hour, utilization: 0.04 });
      expect(readingsOf(usage)).toHaveLength(3);
    });

    it("carries on from usage saved without readings", () => {
      const saved: PlanUsage = { windows: [{ id: "seven_day", utilization: 0.5, resetsAt: resetsAt * 1000, status: "allowed" }], at: start };
      expect(readingsOf(report(saved, 0.51, start + hour))).toEqual([{ at: start + hour, utilization: 0.51 }]);
      expect(report(saved, 0, start + hour).windows[0].startedAt).toBe(start + hour);
    });

    it("carries over the readings of a window an older CLI didn't report this time", () => {
      const usage = report(null, 0.2, start);
      const after = applyRateLimitInfo(usage, { rateLimitType: "five_hour", utilization: 0.5, resetsAt: 10 }, start + minute)!;
      expect(after.windows.find((w) => w.id === "seven_day")?.readings).toEqual([{ at: start, utilization: 0.2 }]);
    });

    it("are left out of a copy for showing", () => {
      expect(withoutReadings(report(null, 0.2, start)).windows[0]).not.toHaveProperty("readings");
    });
  });

  it("keeps the windows it can read and drops the rest", () => {
    const usage = applyRateLimitInfo(null, { unifiedWindows: { five_hour: { utilization: 0.5 }, seven_day: null, weird: { utilization: "lots" } } }, 1);
    expect(usage?.windows.map((w) => w.id)).toEqual(["five_hour"]);
  });

  it("ignores events that say nothing about utilization", () => {
    expect(applyRateLimitInfo(null, { status: "allowed" }, 1)).toBeNull();
    expect(applyRateLimitInfo(null, { status: "allowed", rateLimitType: "five_hour" }, 1)).toBeNull();
    expect(applyRateLimitInfo(null, { status: "allowed", unifiedWindows: {} }, 1)).toBeNull();
    expect(applyRateLimitInfo(null, undefined, 1)).toBeNull();
  });
});

describe("turnCost", () => {
  it("uses the cost the CLI reports for the turn when it has one", () => {
    expect(turnCost({ total_cost_usd: 5, model_usage_since_last_result: { a: { costUSD: 0.25 }, b: { costUSD: 0.5 } } }, 1)).toBe(0.75);
  });

  it("otherwise takes the rise in the session's running total", () => {
    expect(turnCost({ total_cost_usd: 1.5 }, 1)).toBe(0.5);
  });

  it("falls back to the running total when the reported turn cost isn't a number", () => {
    expect(turnCost({ total_cost_usd: 1.5, model_usage_since_last_result: { a: { costUSD: "?" } } }, 1)).toBe(0.5);
  });

  it("gives up when the running total went down", () => {
    expect(turnCost({ total_cost_usd: 0 }, 1)).toBeNull();
  });
});

describe("calibrate and estimateShares", () => {
  const report = (utilization: number, resetsAt: number | null = 1_000_000) => ({ windows: [{ id: "five_hour", utilization, resetsAt, status: "allowed" }], at: 0 });

  it("learns usage per dollar and estimates a turn's share from it", () => {
    // 4 points per $0.10, i.e. 0.4 per dollar.
    let c = calibrate({}, report(0.1), 0.05); // anchors; this turn is already in the anchor
    expect(estimateShares(c, 0.1)).toEqual({});
    c = calibrate(c, report(0.12), 0.05);
    c = calibrate(c, report(0.14), 0.05); // +4 points for $0.10: first sample
    expect(estimateShares(c, 0.1)).toEqual({});
    c = calibrate(c, report(0.18), 0.1); // second sample
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });

  it("starts counting again when the window resets, keeping what it learned", () => {
    let c = calibrate({}, report(0.1), 0);
    c = calibrate(c, report(0.14), 0.1);
    c = calibrate(c, report(0.18), 0.1);
    c = calibrate(c, report(0.02, 99_000_000), 5); // new period: the cost isn't counted
    expect(c.five_hour).toMatchObject({ anchor: 0.02, cost: 0 });
    expect(c.five_hour.samples.map((x) => x.toFixed(3))).toEqual(["0.400", "0.400"]);
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });

  it("starts counting again when utilization falls, even with the same reset time", () => {
    for (const resetsAt of [null, 1_000_000]) {
      const at = (utilization: number) => ({ windows: [{ id: "five_hour", utilization, resetsAt, status: "allowed" }], at: 0 });
      let c = calibrate({}, at(0.3), 0);
      c = calibrate(c, at(0.31), 0.5);
      c = calibrate(c, at(0.1), 0.5);
      expect(c.five_hour).toMatchObject({ anchor: 0.1, cost: 0, samples: [] });
    }
  });

  it("adds turns up to what the limit rose by, however many overlap and however much each uses", () => {
    // A dollar uses 1% of the limit. A turn uses its share evenly as it runs, and its cost arrives at its end.
    for (const { lanes, dollars } of [{ lanes: 1, dollars: 0.5 }, { lanes: 6, dollars: 0.5 }, { lanes: 6, dollars: 5 }]) {
      const turns = Array.from({ length: 900 }, (_, i) => {
        const lane = i % lanes;
        const start = Math.floor(i / lanes) * 12 + (lane * 12) / lanes;
        return { start, end: start + 9 + ((i * 3) % 7), cost: dollars * (0.4 + ((i * 5) % 7) / 5) };
      }).sort((a, b) => a.end - b.end);
      const usedAt = (t: number) => turns.reduce((sum, x) => sum + x.cost * Math.min(1, Math.max(0, (t - x.start) / (x.end - x.start))), 0) / 100;
      let c: ReturnType<typeof calibrate> = {};
      let from = 0; // where the limit's period began: it resets early, with the same reset time, once 80% is used
      let shares = 0;
      let counted = 0;
      turns.forEach((x, i) => {
        const used = usedAt(x.end);
        if (used - from > 0.8) from = used;
        c = calibrate(c, report(Math.floor((used - from) * 100) / 100), x.cost);
        if (i === 300) counted = used;
        if (i > 300) shares += estimateShares(c, x.cost).five_hour;
      });
      const rise = usedAt(turns.at(-1)!.end) - counted;
      expect(shares / rise, `${lanes} at once, $${dollars} each`).toBeGreaterThan(0.93);
      expect(shares / rise, `${lanes} at once, $${dollars} each`).toBeLessThan(1.07);
    }
  });

  it("keeps counting through a report a point lower", () => {
    let c = calibrate({}, report(0.3), 0);
    c = calibrate(c, report(0.29), 0.05);
    expect(c.five_hour).toMatchObject({ anchor: 0.3, cost: 0.05 });
    c = calibrate(c, report(0.34), 0.05);
    expect(c.five_hour.samples.map((x) => x.toFixed(2))).toEqual(["0.40"]);
  });

  it("learns a new rate from samples and a dropped count saved by an older version", () => {
    // 3 points each, for $0.02 and $0.10.
    let c = { five_hour: { anchor: null, resetsAt: 1_000_000, cost: 0, samples: [1.5, 0.3] } } as ReturnType<typeof calibrate>;
    expect(estimateShares(c, 1).five_hour).toBeCloseTo(0.06 / 0.12, 6);
    c = calibrate(c, report(0), 0.1);
    expect(c.five_hour).toMatchObject({ anchor: 0, cost: 0 });
    expect(estimateShares(calibrate(c, report(0.1), 0.18), 1).five_hour).toBeCloseTo(0.16 / 0.3, 6);
    // A dollar now uses half as much.
    for (let i = 1; i <= 10; i++) c = calibrate(c, report(0.04 * i), 0.1);
    expect(estimateShares(c, 1).five_hour).toBeCloseTo(0.4);
  });

  it("takes no sample at a reset, or at a rise until something was spent", () => {
    let c = calibrate({}, report(0.1), 0);
    c = calibrate(c, report(0.15), 0.1);
    c = calibrate(c, report(0.22), 0.2);
    const { samples, sampleCosts } = c.five_hour;
    expect(sampleCosts).toEqual([0.1, 0.2]);
    // A result that cost nothing, while the turn behind the rise is still running.
    const waiting = calibrate(c, report(0.3), 0);
    expect(waiting.five_hour).toEqual({ anchor: 0.22, resetsAt: 1_000_000, cost: 0, samples, sampleCosts });
    expect(calibrate(waiting, report(0.32), 0.2).five_hour).toMatchObject({ anchor: 0.32, cost: 0, sampleCosts: [0.1, 0.2, 0.2], samples: [...samples, expect.closeTo(0.5)] });
    expect(calibrate(c, report(0), 0.5).five_hour).toEqual({ anchor: 0, resetsAt: 1_000_000, cost: 0, samples, sampleCosts });
  });

  it("keeps counting when the reset time moves a little between reports", () => {
    let c = calibrate({}, report(0.1, 1_000_000), 0);
    c = calibrate(c, report(0.11, 1_060_000), 0.01);
    expect(c.five_hour).toMatchObject({ anchor: 0.1, cost: 0.01, resetsAt: 1_060_000 });
  });

  it("starts counting again when a window gains or loses its reset time", () => {
    let c = calibrate({}, report(0.1, null), 0);
    c = calibrate(c, { windows: [{ id: "five_hour", utilization: 0.12, resetsAt: 1_000_000, status: "allowed" }], at: 0 }, 1);
    expect(c.five_hour).toMatchObject({ anchor: 0.12, resetsAt: 1_000_000, cost: 0 });
  });

  it("keeps the last ten samples and estimates from their whole rise and cost", () => {
    let c = calibrate({}, report(0), 0);
    // Twelve samples, each from a 3-point rise that cost $1, $2, … $12.
    for (let i = 1; i <= 12; i++) c = calibrate(c, report(0.03 * i), i);
    expect(c.five_hour.sampleCosts).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(c.five_hour.samples).toHaveLength(10);
    expect(estimateShares(c, 1).five_hour).toBeCloseTo(0.3 / 75, 6);
  });

  it("gets over a burst of usage from outside nimis once ten more samples are in", () => {
    let c = calibrate({}, report(0), 0);
    let u = 0;
    const rise = (by: number) => (c = calibrate(c, report((u += by)), 0.1));
    rise(0.04);
    rise(0.32);
    expect(estimateShares(c, 0.1).five_hour).toBeGreaterThan(0.1);
    for (let i = 0; i < 10; i++) rise(0.04);
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });
});

describe("claudeReadAgainst", () => {
  const w = (id: string, utilization: number, resetsAt: number | null, status = "allowed") => ({ id, utilization, resetsAt, status });
  const usage = (windows: PlanUsage["windows"]): PlanUsage => ({ windows, at: 0 });
  const now = 1_000;

  it("adds only the 5-hour and weekly windows besides those sessions report", () => {
    const read = { windows: [w("five_hour", 0.1, 5_000), w("seven_day", 0.2, 9_000), w("seven_day_sonnet", 0.95, 9_000), w("seven_day_opus", 0.3, 9_000)], complete: false };
    expect(claudeReadAgainst(null, read, now).windows.map((x) => x.id)).toEqual(["five_hour", "seven_day"]);
    expect(claudeReadAgainst(usage([w("seven_day_opus", 0.2, 9_000)]), read, now).windows.map((x) => x.id)).toEqual(["five_hour", "seven_day", "seven_day_opus"]);
  });

  it("keeps a limit a session found reached until it resets", () => {
    const reached = usage([w("seven_day", 1, 9_000_000, "rejected")]);
    expect(claudeReadAgainst(reached, { windows: [w("seven_day", 1, 9_000_000)], complete: false }, now).windows[0].status).toBe("rejected");
    // A new period (another reset time) is allowed again.
    expect(claudeReadAgainst(reached, { windows: [w("seven_day", 0.01, 99_000_000)], complete: false }, now).windows[0].status).toBe("allowed");
    // A real drop, taken once the known reading is over an hour old, isn't reached any more.
    const old = usage([{ ...w("seven_day", 1, 9_000_000, "rejected"), readings: [{ at: 0, utilization: 1 }] }]);
    expect(claudeReadAgainst(old, { windows: [w("seven_day", 0.4, 9_000_000)], complete: false }, 3_600_001).windows[0].status).toBe("allowed");
    // Without reset times there's no telling it's the same period.
    expect(claudeReadAgainst(usage([w("seven_day", 1, null, "rejected")]), { windows: [w("seven_day", 1, null)], complete: false }, now).windows[0].status).toBe("allowed");
  });

  it("leaves out an old copy: lower than known in the same period, or past its reset", () => {
    const known = usage([w("seven_day", 0.95, 9_000_000), w("five_hour", 0.2, 5_000_000)]);
    const read = { windows: [w("seven_day", 0.4, 9_000_000), w("five_hour", 0.5, 500)], complete: false };
    expect(claudeReadAgainst(known, read, now).windows).toEqual([]);
    // By a single point too, so it can't lift a usage stop.
    expect(claudeReadAgainst(known, { windows: [w("seven_day", 0.94, 9_000_000)], complete: false }, now).windows).toEqual([]);
    // In a new period usage can be lower.
    expect(claudeReadAgainst(known, { windows: [w("seven_day", 0.1, 99_000_000)], complete: false }, now).windows).toHaveLength(1);
    // Once what's known is older than any copy Claude Code keeps, a lower reading is real.
    expect(claudeReadAgainst(known, read, 3_599_000).windows).toEqual([]);
    expect(claudeReadAgainst(known, read, 3_600_001).windows.map((x) => x.id)).toEqual(["seven_day"]);
  });

  it("times each window by its own last reading, so another window taken on every read doesn't hold a real drop out", () => {
    const fresh = { ...w("five_hour", 0.2, null), readings: [{ at: 3_500_000, utilization: 0.2 }] };
    const old = { ...w("seven_day", 0.95, 9_000_000), readings: [{ at: 0, utilization: 0.95 }] };
    const known: PlanUsage = { windows: [fresh, old], at: 3_500_000 };
    const read = { windows: [w("five_hour", 0.3, null), w("seven_day", 0.4, 9_000_000)], complete: false };
    expect(claudeReadAgainst(known, read, 3_600_001).windows.map((x) => x.id)).toEqual(["five_hour", "seven_day"]);
    expect(claudeReadAgainst(known, read, 3_599_000).windows.map((x) => x.id)).toEqual(["five_hour"]);
    // The window's last reading counts, not its first.
    const recent = { ...old, readings: [{ at: 0, utilization: 0.9 }, { at: 3_500_000, utilization: 0.95 }] };
    expect(claudeReadAgainst({ windows: [fresh, recent], at: 3_500_000 }, read, 3_600_001).windows.map((x) => x.id)).toEqual(["five_hour"]);
  });
});
