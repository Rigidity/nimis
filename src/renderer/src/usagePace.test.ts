import { describe, expect, it } from "vitest";
import type { UsageWindow } from "@shared/types";
import { windowLength } from "@shared/types";
import { describePace, pastUse, windowPace } from "./usagePace";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const now = new Date(2026, 11, 10, 12, 0).getTime();

/** A 5-hour window `elapsed` (0 to 1) of the way through, with `utilization` used. */
const fiveHour = (utilization: number, elapsed: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
  id: "five_hour",
  utilization,
  resetsAt: now + (1 - elapsed) * 5 * hour,
  status: "allowed",
  ...extra,
});

describe("windowLength", () => {
  it("knows the 5-hour and weekly windows, and no others", () => {
    expect(windowLength("five_hour")).toBe(5 * hour);
    expect(windowLength("five_hour:spark")).toBe(5 * hour);
    expect(windowLength("seven_day:spark")).toBe(7 * day);
    expect(windowLength("seven_day")).toBe(7 * day);
    expect(windowLength("seven_day_opus")).toBe(7 * day);
    expect(windowLength("overage")).toBeNull();
    expect(windowLength("seven_dayish")).toBeNull();
  });
});

describe("windowPace", () => {
  it("is in reserve when less is used than has gone by, projecting usage at the reset", () => {
    const pace = windowPace(fiveHour(0.39, 0.5), now)!;
    expect(pace).toMatchObject({ state: "reserve", elapsed: 0.5, used: 0.39, untilLimitMs: null });
    expect(pace.gap).toBeCloseTo(0.11);
    expect(pace.projected).toBeCloseTo(0.78);
    expect(describePace(windowPace(fiveHour(0.2, 0.4), now)!)).toMatch(/goes like the past 2h, you'll use about 50% by reset/);
    expect(describePace(pace)).toBe("11% in reserve — if the rest goes like the past 2h 30m, you'll use about 80% by reset.");
  });

  it("is over pace when more is used than has gone by, with when the limit will be hit", () => {
    const pace = windowPace(fiveHour(0.69, 0.6), now)!;
    expect(pace.state).toBe("deficit");
    expect(pace.gap).toBeCloseTo(0.09);
    // 69% in 3 hours: the remaining 31% takes 31/69 of 3 hours, about 1h 21m.
    expect(pace.untilLimitMs).toBeCloseTo((0.31 / 0.69) * 3 * hour, -3);
    expect(describePace(pace)).toBe("9% over pace — if the rest goes like the past 3h, you'll hit the limit in about 1h 20m.");
  });

  it("is on pace within two points of the elapsed share", () => {
    const pace = windowPace(fiveHour(0.51, 0.5), now)!;
    expect(pace.state).toBe("even");
    expect(describePace(pace)).toMatch(/^On pace — if the rest goes like the past 2h 30m, you'll hit the limit in about /);
    expect(describePace(windowPace(fiveHour(0.49, 0.5), now)!)).toBe("On pace — if the rest goes like the past 2h 30m, you'll use about 100% by reset.");
  });

  it("compares usage with the elapsed share early in a window, without projecting", () => {
    const pace = windowPace(fiveHour(0.05, 0.09), now)!;
    expect(pace).toMatchObject({ state: "reserve", early: true, projected: null, untilLimitMs: null, backOnPaceMs: null });
    expect(describePace(pace)).toBe("4% in reserve — you can use 4% more before you're over pace.");
    // One session early in the week reads as how long until it's back on pace, not as heading past the limit.
    const week = windowPace({ id: "seven_day", utilization: 0.15, resetsAt: now + 7 * day - 12 * hour, status: "allowed" }, now)!;
    expect(week).toMatchObject({ state: "deficit", early: true, projected: null, untilLimitMs: null });
    // 15% of a week is about 25.2 hours, 12 of which have gone by.
    expect(week.backOnPaceMs).toBeCloseTo(0.15 * 7 * day - 12 * hour, -3);
    expect(describePace(week)).toBe("8% over pace — back on pace in ~13h 12m if you stop now.");
    expect(describePace(windowPace(fiveHour(0.05, 0.06), now)!)).toBe("On pace.");
    expect(windowPace(fiveHour(0.15, 0.11), now)!).toMatchObject({ state: "deficit", early: false });
  });

  it("says when the limit is reached, used up or refused", () => {
    expect(describePace(windowPace(fiveHour(1, 0.5), now)!)).toBe("Limit reached.");
    expect(describePace(windowPace(fiveHour(0.97, 0.5, { status: "rejected" }), now)!)).toBe("Limit reached.");
    expect(windowPace(fiveHour(0.97, 0.5), now)!.limitReached).toBe(false);
  });

  it("projects nothing for an unused window", () => {
    const pace = windowPace(fiveHour(0, 0.5), now)!;
    expect(pace).toMatchObject({ state: "reserve", projected: 0, untilLimitMs: null });
    expect(describePace(pace)).toBe("50% in reserve — if the rest goes like the past 2h 30m, you'll use about 0% by reset.");
  });

  it("has no pace without a known length or reset time, or once the window has reset", () => {
    expect(windowPace({ id: "overage", utilization: 0.5, resetsAt: now + hour, status: "allowed" }, now)).toBeNull();
    expect(windowPace(fiveHour(0.5, 0.5, { resetsAt: null }), now)).toBeNull();
    expect(windowPace(fiveHour(0.5, 0.5, { resetsAt: now - minute }), now)).toBeNull();
  });

  it("keeps a reset time further off than the window's length at the window's start", () => {
    const pace = windowPace(fiveHour(0.1, 0, { resetsAt: now + 6 * hour }), now)!;
    expect(pace).toMatchObject({ elapsed: 0, state: "deficit", early: true, projected: null });
  });

  it("works for weekly windows", () => {
    // 3.5 days into the week with 30% used.
    const pace = windowPace({ id: "seven_day", utilization: 0.3, resetsAt: now + 3.5 * day, status: "allowed" }, now)!;
    expect(pace.state).toBe("reserve");
    expect(pace.projected).toBeCloseTo(0.6);
  });
});

describe("a weekly window's forecast", () => {
  /** A weekly window `left` from its reset with `utilization` used, and readings `[hours ago, utilization]`. */
  const week = (utilization: number, left: number, readings: [number, number][], extra: Partial<UsageWindow> = {}): UsageWindow => ({
    id: "seven_day",
    utilization,
    resetsAt: now + left,
    status: "allowed",
    readings: readings.map(([ago, u]) => ({ at: now - ago * hour, utilization: u })),
    ...extra,
  });

  it("measures pace and headroom from an early reset, not from the start of the week", () => {
    // Reset 20 hours ago with 30 hours to go: 40% of the time has gone, though 82% of the week has.
    const pace = windowPace(week(0.3, 30 * hour, [[48, 0.6], [20, 0.8], [20, 0], [0, 0.3]], { startedAt: now - 20 * hour }), now)!;
    expect(pace.elapsed).toBeCloseTo(0.4);
    expect(pace).toMatchObject({ state: "reserve", early: false });
    expect(pace.gap).toBeCloseTo(0.1);
    // The rate is from the past 30 hours or a little more, so it counts what was used before the reset too: 20 + 30 points in 48 hours.
    expect(pace.projected).toBeCloseTo(0.3 + (0.5 / 48) * 30);
    // Over pace, the time until it's back on pace is of the shorter period.
    const over = windowPace(week(0.5, 30 * hour, [], { startedAt: now - 20 * hour }), now)!;
    expect(over.backOnPaceMs).toBeCloseTo(0.1 * 50 * hour, -3);
  });

  it("carries on from use before a reset right after one", () => {
    // An hour after an early reset, with 40 hours left and 40 points used in the 40 hours before now.
    const pace = windowPace(week(0.01, 40 * hour, [[40, 0.4], [1, 0.79], [1, 0], [0, 0.01]], { startedAt: now - hour }), now)!;
    expect(pace.projected).toBeCloseTo(0.01 + 0.4);
    // The same at the start of an ordinary week.
    const fresh = windowPace(week(0.01, 7 * day - hour, [[167, 0.1], [1, 0.4], [1, 0], [0, 0.01]]), now)!;
    expect(fresh.early).toBe(false);
    expect(fresh.projected).toBeCloseTo(0.01 + 0.31);
  });

  it("spreads a burst over the day it was in", () => {
    // 12 points in the past 2 hours after an idle day: over 12 hours that's 6 more, not 72.
    const pace = windowPace(week(0.32, 12 * hour, [[30, 0.2], [2, 0.2], [0, 0.32]]), now)!;
    expect(pace.measuredMs).toBe(day);
    expect(pace.projected).toBeCloseTo(0.38);
    expect(describePace(pace)).toBe("61% in reserve — if the rest goes like the past 24h, you'll use about 40% by reset.");
  });

  it("counts a night and an idle day as they were", () => {
    // 16 working hours at a point an hour, then 8 idle: the day's average is what's projected.
    expect(windowPace(week(0.4, day, [[24, 0.24], [8, 0.4], [0, 0.4]]), now)!.projected).toBeCloseTo(0.56);
    // Nothing used for over a day: nothing more is.
    const idle = windowPace(week(0.4, day, [[60, 0.3], [30, 0.4], [0, 0.4]]), now)!;
    expect(idle.projected).toBeCloseTo(0.4);
    expect(describePace(idle)).toMatch(/if the rest goes like the past 24h, you'll use about 40% by reset\.$/);
  });

  it("looks back as far as there is to go when that's more than a day", () => {
    const pace = windowPace(week(0.4, 3 * day, [[96, 0.1], [72, 0.2], [24, 0.38], [0, 0.4]]), now)!;
    expect(pace.projected).toBeCloseTo(0.6);
    expect(describePace(pace)).toMatch(/if the rest goes like the past 3 days, you'll use about 60% by reset\.$/);
  });

  it("says when the limit would be hit", () => {
    const pace = windowPace(week(0.9, day, [[24, 0.42], [0, 0.9]]), now)!;
    expect(pace.untilLimitMs).toBeCloseTo(5 * hour, -3);
    expect(describePace(pace)).toBe("4% over pace — if the rest goes like the past 24h, you'll hit the limit in about 5h.");
  });

  it("doesn't take a report a point under the last reading for a reset", () => {
    const pace = windowPace(week(0.39, day, [[24, 0.3], [0.05, 0.4]]), now)!;
    expect(pace.projected).toBeCloseTo(0.49);
  });

  it("rounds to 5% and gives spans in hours up to 3 days", () => {
    const pace = windowPace(week(0.45, 60 * hour, [[60, 0.25], [0, 0.45]]), now)!;
    expect(describePace(pace)).toMatch(/like the past 60h, you'll use about 65% by reset\.$/);
  });

  it("projects nothing from the first half hour of a 5-hour window, even one reset early near its end", () => {
    const at = (ago: number) => windowPace(fiveHour(0.04, 0.9, { startedAt: now - ago * minute }), now)!;
    expect(at(8)).toMatchObject({ early: true, projected: null });
    expect(at(31).projected).toBeCloseTo(0.04 + (0.04 / 31) * 30);
  });

  it("doesn't put the limit after the reset when it's minutes away", () => {
    const pace = windowPace(fiveHour(0.99, 0.98), now)!;
    expect(describePace(pace)).toMatch(/you'll hit the limit in under 10m\.$/);
  });

  it("never forecasts less than is used once rounded", () => {
    const pace = windowPace(week(0.42, 2 * hour, [[24, 0.42], [0, 0.42]]), now)!;
    expect(describePace(pace)).toMatch(/you'll use about 42% by reset\.$/);
  });

  it("projects nothing from less than a day, unless less than that is left", () => {
    expect(windowPace(week(0.05, 7 * day - 20 * hour, [[20, 0], [0, 0.05]]), now)).toMatchObject({ early: true, projected: null });
    expect(windowPace(week(0.05, 7 * day - 25 * hour, [[25, 0], [0, 0.05]]), now)).toMatchObject({ early: false });
    // Reset early with nothing known from before it: 12 hours tell the last 10, but 5 don't tell the last 17.
    expect(windowPace(week(0.12, 10 * hour, [[12, 0]], { startedAt: now - 12 * hour }), now)!.projected).toBeCloseTo(0.22);
    expect(windowPace(week(0.12, 17 * hour, [[5, 0]], { startedAt: now - 5 * hour }), now)!.projected).toBeNull();
  });

  it("works from usage saved by an older Nimis, with two hours of readings or none", () => {
    // 3 days in at 30%: the average since the week began, said as such.
    for (const readings of [[], [[2, 0.29], [0, 0.3]]] as [number, number][][]) {
      const pace = windowPace(week(0.3, 4 * day, readings), now)!;
      expect(pace.projected).toBeCloseTo(0.7);
      expect(describePace(pace)).toMatch(/if the rest goes like the past 3 days, you'll use about 70% by reset\.$/);
    }
    const bare: UsageWindow = { id: "seven_day", utilization: 0.3, resetsAt: now + 4 * day, status: "allowed" };
    expect(windowPace(bare, now)!.projected).toBeCloseTo(0.7);
  });

  it("measures over the time its readings really cover", () => {
    // Nothing between 30 hours ago and an hour ago, when usage had moved: when it moved isn't known.
    expect(pastUse(week(0.4, 12 * hour, [[30, 0.1], [1, 0.4]]), now, day)).toEqual({ used: expect.closeTo(0.3), spanMs: 30 * hour });
    // It hadn't moved, so it's known a day ago.
    expect(pastUse(week(0.4, 12 * hour, [[30, 0.4], [1, 0.4]]), now, day)).toEqual({ used: 0, spanMs: day });
  });
});
