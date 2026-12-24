// Whether the plan's usage is running ahead of or behind its windows, from how much of each limit is
// used and how much of the window has gone by. Kept free of React so it can be unit tested.

import { formatPercent, type UsageWindow, windowHasReset, windowLength, windowStart } from "@shared/types";
import { formatDuration } from "./time";

/** Within this much of the elapsed share, usage counts as on pace rather than ahead or behind. */
const ON_PACE = 0.02;
/**
 * Before this share of a window shorter than a day has gone by (30 minutes of 5 hours), the rate so
 * far says too little to project from. Usage is still compared with the elapsed share, as headroom
 * or as how long until it's back on pace.
 */
const TOO_EARLY = 0.1;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * How much of the limit was used over the past `lookback`, and the time that covers: up to a little
 * more when the nearest reading is older, or less when readings and the period don't go back that
 * far. Counts across resets, which are where readings fall.
 */
export function pastUse(w: UsageWindow, now: number, lookback: number): { used: number; spanMs: number } {
  const points = (w.readings ?? []).filter((r) => r.at <= now);
  const start = windowStart(w);
  // Nothing was used when the period began, which can be before the first reading.
  if (start !== null && start <= now && (!points.length || points[0].at > start)) points.unshift({ at: start, utilization: 0 });
  const last = points.at(-1);
  if (!last) return { used: 0, spanMs: 0 };
  points.push({ at: now, utilization: Math.max(last.utilization, w.utilization) });
  const target = now - lookback;
  const from = Math.max(0, points.findLastIndex((r) => r.at <= target));
  // Level between two readings, usage is known at the target itself.
  const at = points[from].utilization === points[from + 1]?.utilization ? Math.max(points[from].at, target) : points[from].at;
  let used = 0;
  for (let i = from + 1; i < points.length; i++) {
    const before = points[i - 1].utilization;
    const { utilization } = points[i];
    used += utilization < before ? utilization : utilization - before;
  }
  return { used, spanMs: now - at };
}

export interface Pace {
  /** How much of the window has gone by, from 0 to 1: where usage would be at an even pace. */
  elapsed: number;
  /** How much of the limit is used, from 0 to 1. */
  used: number;
  /** "reserve" when usage is behind the elapsed share, "deficit" when ahead, "even" within ON_PACE. */
  state: "reserve" | "deficit" | "even";
  /** How far usage is from the elapsed share, as a share of the limit (always positive). */
  gap: number;
  /** There's too little to project from yet. */
  early: boolean;
  /** When over pace, how long until the elapsed share catches up with usage if no more is used. */
  backOnPaceMs: number | null;
  /** Usage at the reset if the time left goes like the past `measuredMs`; null when early. */
  projected: number | null;
  /** How far back the rate was measured. */
  measuredMs: number;
  /** The limit has been hit. */
  limitReached: boolean;
  /** How long until the limit is hit at that rate, if before the reset; null otherwise. */
  untilLimitMs: number | null;
}

/**
 * The window's pace at `now`: null when its length or reset time isn't known, or it has reset since
 * it was reported (its usage is then unknown).
 */
export function windowPace(w: UsageWindow, now: number): Pace | null {
  const length = windowLength(w.id);
  const start = windowStart(w);
  if (length === null || start === null || w.resetsAt === null || windowHasReset(w, now)) return null;
  const period = w.resetsAt - start;
  const elapsedMs = Math.min(period, Math.max(0, now - start));
  const elapsed = elapsedMs / period;
  const used = Math.min(1, Math.max(0, w.utilization));
  const diff = elapsed - used;
  const state = Math.abs(diff) < ON_PACE ? "even" : diff > 0 ? "reserve" : "deficit";
  const backOnPaceMs = state === "deficit" ? -diff * period : null;
  const remaining = w.resetsAt - now;
  // A short window is projected from its own average. A longer one from as long as is left to go, and
  // at least a day, so nights and idle stretches count as they fall and a burst isn't taken to last.
  // Replayed against recorded use, that was the closest simple rule from 3 to 12 hours ahead.
  const short = length < DAY;
  const past = short ? { used, spanMs: elapsedMs } : pastUse(w, now, Math.max(DAY, remaining));
  const early = short ? elapsed < TOO_EARLY : past.spanMs < Math.min(DAY, remaining);
  const rate = past.spanMs > 0 ? past.used / past.spanMs : 0;
  const projected = early ? null : used + rate * remaining;
  const untilLimitMs = projected !== null && projected > 1 ? (1 - used) / rate : null;
  const limitReached = w.status === "rejected" || used >= 1;
  return { elapsed, used, state, gap: Math.abs(diff), early, backOnPaceMs, projected, measuredMs: past.spanMs, limitReached, untilLimitMs };
}

/** A span to about the precision a forecast has: ten minutes under 3 hours, hours under 3 days, then days. */
function roughly(ms: number): string {
  if (ms < 3 * HOUR) return formatDuration(Math.max(1, Math.round(ms / 600_000)) * 600_000).replace(" 0m", "");
  if (ms < 3 * DAY) return `${Math.round(ms / HOUR)}h`;
  return `${Math.round(ms / DAY)} days`;
}

/** The pace in a sentence, for the hover card. */
export function describePace(pace: Pace): string {
  if (pace.limitReached) return "Limit reached.";
  const head =
    pace.state === "even" ? "On pace" : pace.state === "reserve" ? `${formatPercent(pace.gap)} in reserve` : `${formatPercent(pace.gap)} over pace`;
  if (pace.projected === null) {
    if (pace.backOnPaceMs !== null) return `${head} — back on pace in ~${formatDuration(pace.backOnPaceMs)} if you stop now.`;
    if (pace.state === "reserve") return `${head} — you can use ${formatPercent(pace.gap)} more before you're over pace.`;
    return `${head}.`;
  }
  const like = `if the rest goes like the past ${roughly(pace.measuredMs)}`;
  if (pace.untilLimitMs !== null) return `${head} — ${like}, you'll hit the limit in about ${roughly(pace.untilLimitMs)}.`;
  // To the nearest 5%, but never less than is already used.
  return `${head} — ${like}, you'll use about ${formatPercent(Math.max(pace.used, Math.round(pace.projected * 20) / 20))} by reset.`;
}
