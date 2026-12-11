// Whether the plan's usage is running ahead of or behind its windows, from how much of each limit is
// used and how much of the window has gone by. Kept free of React so it can be unit tested.

import { formatPercent, USAGE_READINGS_MS, type UsageWindow, windowHasReset } from "@shared/types";
import { formatDuration } from "./time";

const HOUR = 3_600_000;

/** How long each window lasts, by Claude Code's name for it. Windows not listed have no pace. */
export function windowLength(id: string): number | null {
  if (id === "five_hour") return 5 * HOUR;
  if (id === "seven_day" || id.startsWith("seven_day_")) return 7 * 24 * HOUR;
  return null;
}

/** Within this much of the elapsed share, usage counts as on pace rather than ahead or behind. */
const ON_PACE = 0.02;
/**
 * Before this share of a window has gone by, its pace says too little: one session early in the
 * week would otherwise read as far over pace. A tenth is 30 minutes of a 5-hour window, 17 hours of a week.
 */
const TOO_EARLY = 0.1;
/**
 * The recent rate is told from readings this far apart at least: over less, one big turn would
 * read as a pace that can't be kept up.
 */
const MIN_RECENT_SPAN = 20 * 60_000;
/**
 * And from a rise of at least this much. Claude Code reports utilization to about a point, so a
 * smaller rise is mostly rounding; usage that slow falls back to the window's average rate.
 */
const MIN_RECENT_RISE = 0.02;

/**
 * Usage per millisecond over the past USAGE_READINGS_MS, from the oldest reading in that span to
 * now, so a pause since brings it down; null when the readings span too little time or rise too
 * little to tell (see MIN_RECENT_SPAN and MIN_RECENT_RISE).
 */
export function recentRate(w: UsageWindow, now: number): number | null {
  const base = w.readings?.find((r) => r.at >= now - USAGE_READINGS_MS && r.at <= now);
  if (!base) return null;
  const span = now - base.at;
  const rise = w.utilization - base.utilization;
  if (span < MIN_RECENT_SPAN || rise < MIN_RECENT_RISE - 1e-9) return null;
  return rise / span;
}

export interface Pace {
  /** How much of the window has gone by, from 0 to 1: where usage would be at an even pace. */
  elapsed: number;
  /** How much of the limit is used, from 0 to 1. */
  used: number;
  /**
   * "reserve" when usage is behind the elapsed share, "deficit" when ahead, "even" within ON_PACE,
   * and "early" while too little of the window has gone by to tell.
   */
  state: "reserve" | "deficit" | "even" | "early";
  /** How far usage is from the elapsed share, as a share of the limit (always positive). */
  gap: number;
  /**
   * Usage at the reset if it carries on as it has; null too early in the window. That's the recent
   * rate for as long as it has been measured over (USAGE_READINGS_MS), then the window's average
   * rate so far; just the average when there's no recent rate.
   */
  projected: number | null;
  /** The projection starts from the recent rate rather than only the window's average. */
  recent: boolean;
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
  if (length === null || w.resetsAt === null || windowHasReset(w, now)) return null;
  const elapsedMs = Math.min(length, Math.max(0, now - (w.resetsAt - length)));
  const elapsed = elapsedMs / length;
  const used = Math.min(1, Math.max(0, w.utilization));
  const diff = elapsed - used;
  const early = elapsed < TOO_EARLY;
  const state = early ? "early" : Math.abs(diff) < ON_PACE ? "even" : diff > 0 ? "reserve" : "deficit";
  // Recent use is the better guide to the next few hours, but a burst can't be assumed to last for
  // days, so the recent rate holds for as long as it was measured over and the average after that.
  const average = used / elapsedMs;
  const rate = early ? null : recentRate(w, now);
  const burst = rate === null ? 0 : USAGE_READINGS_MS;
  const recentRise = (rate ?? 0) * burst;
  const remaining = w.resetsAt - now;
  const usedAfter = (ms: number) => used + (rate ?? 0) * Math.min(ms, burst) + average * Math.max(0, ms - burst);
  const projected = early ? null : usedAfter(remaining);
  // Time from now until the limit at those rates, if that comes before the reset.
  const left = 1 - used;
  const untilLimit = early || used <= 0 ? null : rate !== null && recentRise >= left ? left / rate : burst + (left - recentRise) / average;
  const untilLimitMs = untilLimit !== null && untilLimit < remaining ? untilLimit : null;
  const limitReached = w.status === "rejected" || used >= 1;
  return { elapsed, used, state, gap: Math.abs(diff), projected, recent: rate !== null, limitReached, untilLimitMs };
}

/** The pace in a sentence, for the hover card. */
export function describePace(pace: Pace): string {
  if (pace.limitReached) return "Limit reached.";
  if (pace.state === "early" || pace.projected === null) return "Too early in the window to tell the pace.";
  const head =
    pace.state === "even" ? "On pace" : pace.state === "reserve" ? `${formatPercent(pace.gap)} in reserve` : `${formatPercent(pace.gap)} over pace`;
  const atPace = pace.recent ? "at your recent pace" : "at this pace";
  if (pace.untilLimitMs !== null) return `${head} — ${atPace} you'll hit the limit in ~${formatDuration(pace.untilLimitMs)}.`;
  return `${head} — ${atPace} you'll use ~${formatPercent(Math.min(1, pace.projected))} by reset.`;
}
