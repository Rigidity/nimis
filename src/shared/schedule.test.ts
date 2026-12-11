import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cronPreset, describeCron, nextCronRun, nextRun, nextRunOrError, presetCron } from "./schedule";

/** A local time. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe("nextCronRun", () => {
  // Thursday, 10 December 2026, 08:30.
  const now = at(2026, 12, 10, 8, 30);

  it("finds the next matching minute, strictly after the moment given", () => {
    expect(nextCronRun("0 9 * * *", now)).toBe(at(2026, 12, 10, 9, 0));
    expect(nextCronRun("30 8 * * *", now)).toBe(at(2026, 12, 11, 8, 30));
    expect(nextCronRun("*/15 * * * *", now + 1000)).toBe(at(2026, 12, 10, 8, 45));
    expect(nextCronRun("0 * * * *", now)).toBe(at(2026, 12, 10, 9, 0));
  });

  it("skips to the right weekday, and reads day names and 7 as Sunday", () => {
    // Friday the 11th, then Monday the 14th.
    expect(nextCronRun("0 9 * * 1-5", at(2026, 12, 10, 10))).toBe(at(2026, 12, 11, 9));
    expect(nextCronRun("0 9 * * 1-5", at(2026, 12, 11, 10))).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun("0 9 * * mon", now)).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun("0 9 * * 7", now)).toBe(at(2026, 12, 13, 9));
    expect(nextCronRun("0 9 * * 0", now)).toBe(at(2026, 12, 13, 9));
  });

  it("matches either day field when both are restricted, as cron does", () => {
    // The 15th, or any Friday: Friday the 11th comes first.
    expect(nextCronRun("0 9 15 * 5", now)).toBe(at(2026, 12, 11, 9));
    expect(nextCronRun("0 9 15 * *", now)).toBe(at(2026, 12, 15, 9));
    // A field starting with "*" isn't restricted for that rule, as in Vixie cron: odd days that are Mondays.
    expect(nextCronRun("0 9 */2 * 1", now)).toBe(at(2026, 12, 21, 9));
  });

  it("crosses months and years, and finds a leap day", () => {
    expect(nextCronRun("0 0 1 jan *", now)).toBe(at(2027, 1, 1));
    expect(nextCronRun("@monthly", now)).toBe(at(2027, 1, 1));
    expect(nextCronRun("0 12 29 2 *", now)).toBe(at(2028, 2, 29, 12));
  });

  it("gives null for dates that never come, and throws for what isn't cron", () => {
    expect(nextCronRun("0 0 31 2 *", now)).toBeNull();
    expect(() => nextCronRun("0 9 * *", now)).toThrow(/five fields/);
    expect(() => nextCronRun("60 9 * * *", now)).toThrow(/outside the minutes/);
    expect(() => nextCronRun("0 9 * * funday", now)).toThrow(/isn't a day of week/);
    expect(() => nextCronRun("*/0 * * * *", now)).toThrow(/step of 0/);
  });
});

describe("across clock changes", () => {
  // Node reads TZ again whenever it's set.
  beforeEach(() => {
    vi.stubEnv("TZ", "America/New_York");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("never gives a time already past in the hour that repeats when clocks go back", () => {
    // 1 November 2026: 01:00–01:59 happens twice. 06:20Z is 01:20 EST, the second time round.
    const after = Date.UTC(2026, 10, 1, 6, 20);
    for (const cron of ["*/15 * * * *", "30 * * * *", "* * * * *"]) expect(nextCronRun(cron, after)).toBeGreaterThan(after);
    // Times in the repeat read as their first occurrence, which already ran: the next is after it.
    expect(nextCronRun("30 * * * *", after)).toBe(Date.UTC(2026, 10, 1, 7, 30));
    expect(nextCronRun("*/15 * * * *", after)).toBe(Date.UTC(2026, 10, 1, 7, 0));
    // 9 AM that day is still 9 AM local.
    expect(nextCronRun("0 9 * * *", after)).toBe(Date.UTC(2026, 10, 1, 14, 0));
  });

  it("runs once at a time the clocks skip, an hour later", () => {
    // 8 March 2026: 02:00–02:59 doesn't happen. 02:30 lands at 03:30 EDT (07:30Z).
    expect(nextCronRun("30 2 * * *", Date.UTC(2026, 2, 8, 5))).toBe(Date.UTC(2026, 2, 8, 7, 30));
  });
});

describe("nextRunOrError", () => {
  it("says what's wrong, or when", () => {
    expect(nextRunOrError({ kind: "cron", cron: "0 9 * * 1-5" }, Date.now())).toHaveProperty("at");
    expect(nextRunOrError({ kind: "cron", cron: "0 0 31 2 *" }, Date.now())).toEqual({ error: expect.stringMatching(/never matches/) });
    expect(nextRunOrError({ kind: "cron", cron: "nonsense" }, Date.now())).toEqual({ error: expect.stringMatching(/won't do: .*five fields/) });
    expect(nextRunOrError({ kind: "once", at: 1 }, 2)).toEqual({ error: expect.stringMatching(/has passed/) });
  });
});

describe("nextRun", () => {
  it("runs a one-off only while its time is still to come", () => {
    expect(nextRun({ kind: "once", at: 2000 }, 1000)).toBe(2000);
    expect(nextRun({ kind: "once", at: 2000 }, 2000)).toBeNull();
  });
});

describe("presets", () => {
  it("round-trips each preset through its cron expression", () => {
    for (const p of [
      { kind: "hourly", minute: 15 },
      { kind: "daily", hour: 9, minute: 5 },
      { kind: "weekdays", hour: 17, minute: 30 },
      { kind: "weekly", weekday: 3, hour: 8, minute: 0 },
    ] as const) {
      expect(cronPreset(presetCron(p))).toEqual(p);
    }
    expect(cronPreset("0 9 1 * *")).toEqual({ kind: "custom", cron: "0 9 1 * *" });
    expect(cronPreset("0 9 * * 7")).toEqual({ kind: "weekly", weekday: 0, hour: 9, minute: 0 });
  });

  it("describes each in words", () => {
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("15 * * * *")).toBe("Every hour at :15");
    expect(describeCron("0 9 * * 1-5")).toMatch(/^Weekdays at 9:00/);
    expect(describeCron("0 9 * * 1")).toMatch(/^Mondays at 9:00/);
    expect(describeCron("0 9 1 * *")).toBe("Cron 0 9 1 * *");
  });
});
