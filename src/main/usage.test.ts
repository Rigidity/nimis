import { describe, expect, it } from "vitest";
import type { PlanUsage } from "@shared/types";
import { claudeRecord, rateLimitWindows } from "./claude/events";
import { applyPlanUsage, calibrate, claudeReadAgainst, estimateShares, taint, turnCost as neutralTurnCost, withoutReadings } from "./usage";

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

    it("keeps the past two hours of them", () => {
      let usage = report(null, 0.2, start);
      usage = report(usage, 0.21, start + hour);
      usage = report(usage, 0.22, start + 2 * hour + 1);
      expect(readingsOf(usage)).toEqual([
        { at: start + hour, utilization: 0.21 },
        { at: start + 2 * hour + 1, utilization: 0.22 },
      ]);
    });

    it("starts again when the window resets or its usage falls", () => {
      const usage = report(report(null, 0.2, start), 0.25, start + 10 * minute);
      expect(readingsOf(report(usage, 0.01, start + 20 * minute, resetsAt + 7 * 24 * 3600))).toEqual([{ at: start + 20 * minute, utilization: 0.01 }]);
      expect(readingsOf(report(usage, 0.1, start + 20 * minute))).toEqual([{ at: start + 20 * minute, utilization: 0.1 }]);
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
    let c = calibrate({}, report(0.1), 0.05, false); // anchors; this turn is already in the anchor
    expect(estimateShares(c, 0.1)).toEqual({});
    c = calibrate(c, report(0.12), 0.05, false);
    c = calibrate(c, report(0.14), 0.05, false); // +4 points for $0.10: first sample
    expect(estimateShares(c, 0.1)).toEqual({});
    c = calibrate(c, report(0.18), 0.1, false); // second sample
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });

  it("starts counting again when the window resets, keeping what it learned", () => {
    let c = calibrate({}, report(0.1), 0, false);
    c = calibrate(c, report(0.14), 0.1, false);
    c = calibrate(c, report(0.18), 0.1, false);
    c = calibrate(c, report(0.02, 99_000_000), 5, false); // new period: the cost isn't counted
    expect(c.five_hour).toMatchObject({ anchor: 0.02, cost: 0 });
    expect(c.five_hour.samples.map((x) => x.toFixed(3))).toEqual(["0.400", "0.400"]);
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });

  it("starts counting again when utilization falls, even with the same reset time", () => {
    for (const resetsAt of [null, 1_000_000]) {
      const at = (utilization: number) => ({ windows: [{ id: "five_hour", utilization, resetsAt, status: "allowed" }], at: 0 });
      let c = calibrate({}, at(0.3), 0, false);
      c = calibrate(c, at(0.31), 0.5, false);
      c = calibrate(c, at(0.1), 0.5, false);
      expect(c.five_hour).toMatchObject({ anchor: 0.1, cost: 0, samples: [] });
    }
  });

  it("waits for a result with no other turn in flight to take a sample, counting every cost meanwhile", () => {
    let c = calibrate({}, report(0.1), 0, false);
    c = calibrate(c, report(0.2), 0.01, true); // another thread's turn is still running
    expect(c.five_hour).toMatchObject({ anchor: 0.1, cost: 0.01, samples: [] });
    c = calibrate(c, report(0.24), 0.09, false); // that turn's own result
    expect(c.five_hour.anchor).toBe(0.24);
    expect(c.five_hour.samples.map((x) => x.toFixed(2))).toEqual(["1.40"]);
  });

  it("doesn't start counting at a result where another turn is in flight", () => {
    let c = calibrate({}, report(0.1), 0.01, true);
    expect(c.five_hour.anchor).toBeNull();
    c = calibrate(c, report(0.12), 0.01, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.12, cost: 0 });
  });

  it("drops the count at a turn of unknown cost and starts again at the next clear result", () => {
    let c = calibrate({}, report(0.1), 0, false);
    c = calibrate(c, report(0.12), null, false);
    expect(c.five_hour.anchor).toBeNull();
    c = calibrate(c, report(0.14), 0.01, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.14, cost: 0, samples: [] });
  });

  it("starts again at the next clear result after a turn cut off without one, keeping what it learned", () => {
    let c = calibrate({}, report(0.1), 0, false);
    c = calibrate(c, report(0.14), 0.1, false);
    c = taint(calibrate(c, report(0.15), 0.01, false));
    expect(c.five_hour).toMatchObject({ anchor: null, cost: 0 });
    c = calibrate(c, report(0.2), 0.5, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.2, cost: 0 });
    expect(c.five_hour.samples).toHaveLength(1);
  });

  it("takes no sample from a rise that cost nothing", () => {
    let c = calibrate({}, report(0.1), 0, false);
    c = calibrate(c, report(0.14), 0, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.14, samples: [] });
  });

  it("keeps counting when the reset time moves a little between reports", () => {
    let c = calibrate({}, report(0.1, 1_000_000), 0, false);
    c = calibrate(c, report(0.11, 1_060_000), 0.01, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.1, cost: 0.01, resetsAt: 1_060_000 });
  });

  it("starts counting again when a window gains or loses its reset time", () => {
    let c = calibrate({}, report(0.1, null), 0, false);
    c = calibrate(c, { windows: [{ id: "five_hour", utilization: 0.12, resetsAt: 1_000_000, status: "allowed" }], at: 0 }, 1, false);
    expect(c.five_hour).toMatchObject({ anchor: 0.12, resetsAt: 1_000_000, cost: 0 });
  });

  it("keeps the last ten samples and estimates from their median", () => {
    let c = calibrate({}, report(0), 0, false);
    // Twelve samples of 0.1, 0.2, … 1.2 per dollar, each from a 3-point rise.
    for (let i = 1; i <= 12; i++) c = calibrate(c, report(0.03 * i), 0.03 / (0.1 * i), false);
    expect(c.five_hour.samples.map((x) => x.toFixed(1))).toEqual(["0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "1.0", "1.1", "1.2"]);
    expect(estimateShares(c, 1).five_hour).toBeCloseTo(0.75); // even count: the mean of the middle two
    c = { five_hour: { ...c.five_hour, samples: [0.5, 0.1, 0.9] } };
    expect(estimateShares(c, 1).five_hour).toBeCloseTo(0.5); // odd count: the middle one
  });

  it("isn't thrown far off by one burst of usage from outside nimis", () => {
    let c = calibrate({}, report(0), 0, false);
    for (const u of [0.04, 0.08, 0.4, 0.44]) c = calibrate(c, report(u), 0.1, false);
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
