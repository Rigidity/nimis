import { describe, expect, it } from "vitest";
import type { UsageWindow } from "@shared/types";
import { windowLength } from "@shared/types";
import { describePace, recentRate, windowPace } from "./usagePace";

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
    expect(describePace(pace)).toBe("11% in reserve — at this pace you'll use ~78% by reset.");
  });

  it("is over pace when more is used than has gone by, with when the limit will be hit", () => {
    const pace = windowPace(fiveHour(0.69, 0.6), now)!;
    expect(pace.state).toBe("deficit");
    expect(pace.gap).toBeCloseTo(0.09);
    // 69% in 3 hours: the remaining 31% takes 31/69 of 3 hours, about 1h 21m.
    expect(pace.untilLimitMs).toBeCloseTo((0.31 / 0.69) * 3 * hour, -3);
    expect(describePace(pace)).toBe("9% over pace — at this pace you'll hit the limit in ~1h 21m.");
  });

  it("is on pace within two points of the elapsed share", () => {
    const pace = windowPace(fiveHour(0.51, 0.5), now)!;
    expect(pace.state).toBe("even");
    expect(describePace(pace)).toMatch(/^On pace — at this pace you'll hit the limit in ~/);
    expect(describePace(windowPace(fiveHour(0.49, 0.5), now)!)).toBe("On pace — at this pace you'll use ~98% by reset.");
  });

  it("compares usage with the elapsed share in the first tenth of a window, without projecting", () => {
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
    expect(describePace(pace)).toBe("50% in reserve — at this pace you'll use ~0% by reset.");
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

describe("the recent pace", () => {
  /** A weekly window `left` from its reset with `utilization` used, and readings `[minutes ago, utilization]`. */
  const week = (utilization: number, left: number, readings: [number, number][]): UsageWindow => ({
    id: "seven_day",
    utilization,
    resetsAt: now + left,
    status: "allowed",
    readings: readings.map(([ago, u]) => ({ at: now - ago * minute, utilization: u })),
  });

  it("projects from the recent rate near the end of the week, where the average says almost nothing", () => {
    // 30% used with 3.7 hours left: the week's average adds under a point, but 5 points went in the past 2 hours.
    const average = windowPace(week(0.3, 3.7 * hour, []), now)!;
    expect(average.projected).toBeCloseTo(0.307, 3);
    const pace = windowPace(week(0.3, 3.7 * hour, [[120, 0.25], [60, 0.28], [10, 0.3]]), now)!;
    expect(pace.recent).toBe(true);
    // 2 more hours at 2.5 points an hour, then 1.7 at the week's average.
    expect(pace.projected).toBeCloseTo(0.3 + 0.05 + 0.3 / (164.3 * hour) * 1.7 * hour, 4);
    expect(describePace(pace)).toBe("68% in reserve — at your recent pace you'll use ~35% by reset.");
  });

  it("holds a burst only for as long as it was measured over, then goes back to the average", () => {
    // Half way through the week at 20%, with 6 points in the past 2 hours.
    const pace = windowPace(week(0.2, 3.5 * day, [[120, 0.14]]), now)!;
    expect(pace.projected).toBeCloseTo(0.2 + 0.06 + (0.2 * (3.5 * day - 2 * hour)) / (3.5 * day), 4);
    expect(pace.untilLimitMs).toBeNull();
    // The same 6 points in the past half hour hold for half an hour, not two.
    const short = windowPace(week(0.2, 3.5 * day, [[30, 0.14]]), now)!;
    expect(short.projected).toBeCloseTo(0.2 + 0.06 + (0.2 * (3.5 * day - 30 * minute)) / (3.5 * day), 4);
  });

  it("never reads using a little more as a slower pace than using a little less", () => {
    // Half way through a 5-hour window at 50%, 20 points an hour on average.
    const at = (base: number) => windowPace({ ...fiveHour(0.5, 0.5), readings: [{ at: now - 110 * minute, utilization: base }] }, now)!.projected!;
    const rises = [0.5, 0.495, 0.49, 0.485, 0.48, 0.47, 0.45].map(at);
    for (let i = 1; i < rises.length; i++) expect(rises[i]).toBeGreaterThanOrEqual(rises[i - 1] - 1e-9);
    // A point in 110 minutes is at most 2, well under the average: the projection follows it, not the average.
    expect(at(0.49)).toBeCloseTo(0.5 + (0.02 / (110 * minute)) * 110 * minute + (0.5 / (2.5 * hour)) * 40 * minute, 4);
    expect(at(0.49)).toBeLessThan(windowPace(fiveHour(0.5, 0.5), now)!.projected!);
  });

  it("holds the recent rate only until the reset when that comes sooner", () => {
    // 40 minutes left, after 6 points in the past 2 hours: 3 points an hour for 40 minutes.
    const pace = windowPace(week(0.5, 40 * minute, [[120, 0.44]]), now)!;
    expect(pace.projected).toBeCloseTo(0.5 + 0.02, 4);
    expect(pace.untilLimitMs).toBeNull();
  });

  it("says when the limit is hit at the recent rate", () => {
    // 2 points left at 6 points an hour: 20 minutes.
    const pace = windowPace(week(0.98, 1 * day, [[60, 0.92]]), now)!;
    expect(pace.untilLimitMs).toBeCloseTo(20 * minute, -3);
    expect(describePace(pace)).toBe("12% over pace — at your recent pace you'll hit the limit in ~20m.");
    // Beyond what the recent rate reaches, the rest goes at the average: 1 point in 2 hours, then 9 more at the week's.
    const slow = windowPace({ ...week(0.9, 1 * day, [[120, 0.89], [100, 0.91]]), utilization: 0.91 }, now)!;
    expect(slow.recent).toBe(true);
    const average = 0.91 / (6 * day);
    expect(slow.untilLimitMs).toBeCloseTo(2 * hour + (0.09 - 0.02) / average, -3);
  });

  it("falls back to the average over a span too short to tell, or a rise no faster than it", () => {
    const average = 0.3 / (6 * day);
    // A point in 2 hours is somewhere under 2, which can't be told apart from the week's average of 0.3 in 6 days.
    expect(recentRate(week(0.3, day, [[120, 0.29]]), now, average)).toBeNull();
    expect(recentRate(week(0.3, day, [[15, 0.2]]), now, average)).toBeNull();
    expect(recentRate(week(0.3, day, []), now, average)).toBeNull();
    expect(windowPace(week(0.3, day, [[120, 0.29]]), now)).toMatchObject({ recent: false });
    expect(describePace(windowPace(week(0.3, day, [[120, 0.29]]), now)!)).toMatch(/at this pace/);
  });

  it("uses only the past two hours, measured up to now, so a pause brings the rate down", () => {
    // The reading from 3 hours ago is too old: the rate runs from the one 100 minutes ago.
    expect(recentRate(week(0.3, day, [[180, 0.1], [100, 0.26]]), now, 0)).toEqual({ rate: expect.closeTo(0.04 / (100 * minute)), spanMs: 100 * minute });
    // 4 points between an hour and 50 minutes ago is spread over the hour up to now, not the 10 minutes it took.
    expect(recentRate(week(0.3, day, [[60, 0.26], [50, 0.3]]), now, 0)?.rate).toBeCloseTo(0.04 / (60 * minute));
  });

  it("isn't used too early in the window", () => {
    const pace = windowPace(week(0.08, 7 * day - 5 * hour, [[60, 0.02]]), now)!;
    expect(pace).toMatchObject({ early: true, projected: null, recent: false });
  });
});
