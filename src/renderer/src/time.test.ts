import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clockTime, dayLabel, fullDateTime, sameDay, sentLabel, sinceLabel, timeAgo, timeAgoPhrase, timeOfDay, timeUntil } from "./time";

const now = new Date(2026, 11, 10, 12, 0).getTime();
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe("timeAgo", () => {
  it("steps from now to minutes, hours, days and then a date", () => {
    expect(timeAgo(now - 59_000)).toBe("now");
    expect(timeAgo(now - minute)).toBe("1m");
    expect(timeAgo(now - hour)).toBe("1h");
    expect(timeAgo(now - day)).toBe("1d");
    expect(timeAgo(now - 7 * day)).toBe(new Date(now - 7 * day).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  });
});

describe("timeAgoPhrase", () => {
  it("reads in a sentence, including for a date", () => {
    expect(timeAgoPhrase(now)).toBe("just now");
    expect(timeAgoPhrase(now - 5 * minute)).toBe("5m ago");
    expect(timeAgoPhrase(now - 6 * day)).toBe("6d ago");
    expect(timeAgoPhrase(now - 8 * day)).toBe(`on ${timeAgo(now - 8 * day)}`);
  });
});

describe("timeUntil", () => {
  it("gives minutes, then hours and minutes, then days and hours", () => {
    expect(timeUntil(now + 45 * minute)).toBe("45m");
    expect(timeUntil(now + 2 * hour + 30 * minute)).toBe("2h 30m");
    expect(timeUntil(now + 3 * day + 4 * hour)).toBe("3d 4h");
    expect(timeUntil(now - hour)).toBe("0m");
  });
});

describe("clockTime", () => {
  const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

  it("gives just the time later today", () => {
    expect(clockTime(now + 3 * hour)).toBe(time(now + 3 * hour));
  });

  it("says tomorrow for the next calendar day, even under 24 hours away", () => {
    // 12:00 today plus 13 hours is 1:00 tomorrow.
    expect(clockTime(now + 13 * hour)).toBe(`tomorrow ${time(now + 13 * hour)}`);
  });

  it("names the weekday within a week and the date after that", () => {
    const fri = now + 3 * day; // Dec 10, 2026 is a Thursday
    expect(clockTime(fri)).toBe(`${new Date(fri).toLocaleDateString(undefined, { weekday: "short" })} ${time(fri)}`);
    const later = now + 8 * day;
    expect(clockTime(later)).toBe(`${new Date(later).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time(later)}`);
  });
});

describe("chat row times", () => {
  it("labels days relative to today, with the year only when it isn't this one", () => {
    expect(dayLabel(now - hour)).toBe("Today");
    expect(dayLabel(now - day)).toBe("Yesterday");
    const lastWeek = now - 6 * day;
    expect(dayLabel(lastWeek)).toBe(new Date(lastWeek).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }));
    const lastYear = new Date(2025, 11, 10, 12, 0).getTime();
    expect(dayLabel(lastYear)).toContain("2025");
  });

  it("tells local days apart at midnight", () => {
    const midnight = new Date(2026, 11, 11).getTime();
    expect(sameDay(midnight - 1, midnight)).toBe(false);
    expect(sameDay(midnight, midnight + day - 1)).toBe(true);
    expect(timeOfDay(now)).toBe(new Date(now).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
  });

  it("says when a message that waited a minute or more was sent", () => {
    expect(sentLabel(now, undefined)).toBeUndefined();
    expect(sentLabel(now, now - minute + 1)).toBeUndefined();
    expect(sentLabel(now, now - minute)).toBe(`Sent ${timeOfDay(now - minute)}`);
    // From another day, with the date.
    const midnight = new Date(2026, 11, 10).getTime();
    expect(sentLabel(midnight + minute, midnight - minute)).toBe(`Sent ${new Date(midnight - minute).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${timeOfDay(midnight - minute)}`);
  });
});

describe("timeOfDay and fullDateTime", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("follow the computer to another time zone", () => {
    const at = Date.UTC(2026, 11, 18, 20, 42, 10);
    for (const TZ of ["America/New_York", "Asia/Tokyo", "America/New_York"]) {
      process.env.TZ = TZ;
      expect(timeOfDay(at)).toBe(new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
      expect(fullDateTime(at)).toBe(new Date(at).toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium" }));
    }
  });
});

it("says when something was, to follow \"since\"", () => {
  const today = new Date(2026, 5, 18, 12).getTime();
  expect(sinceLabel(new Date(2026, 5, 18, 8, 10).getTime(), today)).toMatch(/8:10/);
  expect(sinceLabel(new Date(2026, 5, 17, 20).getTime(), today)).toBe("yesterday evening");
  expect(sinceLabel(new Date(2026, 5, 15, 9).getTime(), today)).toBe(new Date(2026, 5, 15).toLocaleDateString(undefined, { weekday: "long" }));
});
