import { describe, expect, it } from "vitest";
import { applyRateLimitInfo, calibrate, estimateShares, turnCost } from "./usage";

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
        { id: "five_hour", utilization: 0.42, resetsAt: 100_000, status: "allowed" },
        { id: "seven_day", utilization: 0.15, resetsAt: 200_000, status: "allowed" },
      ],
      at: 5,
    });
  });

  it("updates the one window an older CLI reports and keeps the others", () => {
    const previous = { windows: [{ id: "five_hour", utilization: 0.4, resetsAt: null, status: "allowed" }, { id: "seven_day", utilization: 0.1, resetsAt: null, status: "allowed" }], at: 1 };
    const usage = applyRateLimitInfo(previous, { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.8, resetsAt: 10 }, 2);
    expect(usage?.windows).toEqual([
      { id: "five_hour", utilization: 0.4, resetsAt: null, status: "allowed" },
      { id: "seven_day", utilization: 0.8, resetsAt: 10_000, status: "allowed_warning" },
    ]);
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

  it("gives up when the running total went down", () => {
    expect(turnCost({ total_cost_usd: 0 }, 1)).toBeNull();
  });
});

describe("calibrate and estimateShares", () => {
  const report = (utilization: number, resetsAt = 1_000_000) => ({ windows: [{ id: "five_hour", utilization, resetsAt, status: "allowed" }], at: 0 });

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

  it("isn't thrown far off by one burst of usage from outside nimis", () => {
    let c = calibrate({}, report(0), 0);
    for (const u of [0.04, 0.08, 0.4, 0.44]) c = calibrate(c, report(u), 0.1);
    expect(estimateShares(c, 0.1).five_hour).toBeCloseTo(0.04);
  });
});
