import { describe, expect, it } from "vitest";
import type { UsageWindow } from "@shared/types";
import { describePace, windowLength, windowPace } from "./usagePace";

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

  it("doesn't tell the pace in the first tenth of a window", () => {
    const pace = windowPace(fiveHour(0.05, 0.09), now)!;
    expect(pace).toMatchObject({ state: "early", projected: null, untilLimitMs: null });
    expect(describePace(pace)).toBe("Too early in the window to tell the pace.");
    // One session early in the week isn't read as far over pace.
    const week = windowPace({ id: "seven_day", utilization: 0.03, resetsAt: now + 7 * day - 20 * minute, status: "allowed" }, now)!;
    expect(week.state).toBe("early");
    expect(windowPace(fiveHour(0.15, 0.11), now)!.state).toBe("deficit");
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
    expect(pace).toMatchObject({ elapsed: 0, state: "early", projected: null });
  });

  it("works for weekly windows", () => {
    // 3.5 days into the week with 30% used.
    const pace = windowPace({ id: "seven_day", utilization: 0.3, resetsAt: now + 3.5 * day, status: "allowed" }, now)!;
    expect(pace.state).toBe("reserve");
    expect(pace.projected).toBeCloseTo(0.6);
  });
});
