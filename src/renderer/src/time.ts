import { useEffect, useState } from "react";
import { DELIVERY_DELAY_NOTED_MS } from "@shared/types";

/** How long ago `ms` was, compactly: "now", "5m", "3h", "2d", or a date after a week. */
export function timeAgo(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** How long ago `ms` was, as words that read in a sentence: "just now", "5m ago", "on Dec 3". */
export function timeAgoPhrase(ms: number): string {
  const ago = timeAgo(ms);
  if (ago === "now") return "just now";
  // Past a week timeAgo gives a date, which reads as "on Dec 3" (or "on 3 Dec").
  return Date.now() - ms < 7 * 86_400_000 ? `${ago} ago` : `on ${ago}`;
}

/** How long until `ms`: "45m", "2h 30m", "3d 4h". */
export function timeUntil(ms: number): string {
  return formatDuration(ms - Date.now());
}

/** A span of time, compactly: "45m", "2h 30m", "3d 4h". */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Re-renders every minute so relative times stay current. */
export function useMinuteTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);
  return tick;
}

/**
 * A moment coming up, as a clock time that reads after "until": "3:00 PM" today, "tomorrow 9:30 AM",
 * "Fri 3:00 PM" within a week, "Dec 18, 3:00 PM" after that. `now` is for tests.
 */
export function clockTime(ms: number, now = Date.now()): string {
  const time = timeOfDay(ms);
  const days = Math.round((startOfDay(ms) - startOfDay(now)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `tomorrow ${time}`;
  if (days < 7) return `${new Date(ms).toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return timeOnDay(ms);
}

/** A time with its date: "Dec 16, 3:42 PM". */
export function timeOnDay(ms: number): string {
  return `${new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${timeOfDay(ms)}`;
}

/** A past moment as it reads after "since": "8:10 AM", "yesterday evening", "Monday", "Dec 3". */
export function sinceLabel(ms: number, now = Date.now()): string {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000);
  const at = new Date(ms);
  if (days <= 0) return timeOfDay(ms);
  if (days === 1) return `yesterday ${at.getHours() < 12 ? "morning" : at.getHours() < 17 ? "afternoon" : "evening"}`;
  if (days < 7) return at.toLocaleDateString(undefined, { weekday: "long" });
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The current time, updated every `intervalMs` (a second by default) while `active`. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

/**
 * Formats with a formatter kept between calls: making one takes far longer than using it, and an open
 * chat formats every row's time as each event comes in. A formatter keeps the zone it was made in, so
 * a new one is made when the computer's offset from UTC changes.
 */
function dateFormat(options: Intl.DateTimeFormatOptions): (ms: number) => string {
  let offset: number | undefined;
  let format: Intl.DateTimeFormat;
  return (ms) => {
    const now = new Date().getTimezoneOffset();
    if (now !== offset) {
      offset = now;
      format = new Intl.DateTimeFormat(undefined, options);
    }
    return format.format(ms);
  };
}

/** A clock time, as a chat row shows when it happened: "3:42 PM". */
export const timeOfDay = dateFormat({ hour: "numeric", minute: "2-digit" });

/** The full date and time, for a hover title: "Friday, December 18, 2026 at 3:42:10 PM". */
export const fullDateTime = dateFormat({ dateStyle: "full", timeStyle: "medium" });

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whether two moments fall on the same local day. */
export function sameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

/**
 * A day separator's label: "Today", "Yesterday", "Wednesday, December 16", and the year too when it
 * isn't this one. `now` is for tests.
 */
export function dayLabel(ms: number, now = Date.now()): string {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const thisYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", ...(!thisYear && { year: "numeric" }) });
}

/**
 * When a message that waited a minute or more before delivery at `at` was sent: "Sent 4:54 PM", or
 * "Sent Dec 16, 4:54 PM" from another day. Nothing for one delivered as it was sent.
 */
export function sentLabel(at: number, sentAt: number | undefined): string | undefined {
  if (sentAt === undefined || at - sentAt < DELIVERY_DELAY_NOTED_MS) return undefined;
  return `Sent ${sameDay(sentAt, at) ? timeOfDay(sentAt) : timeOnDay(sentAt)}`;
}
