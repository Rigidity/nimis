// Whether the plan's usage is running ahead of or behind its windows, from how much of each limit is
// used and how much of the window has gone by. Kept free of React so it can be unit tested.

import { formatPercent, USAGE_READINGS_MS, type UsageWindow, usageWindowParts, windowHasReset } from "@shared/types";
import { formatDuration } from "./time";

const HOUR = 3_600_000;

/** How long each window lasts, by Claude Code's name for it. Windows not listed have no pace. */
export function windowLength(id: string): number | null {
  id = usageWindowParts(id).duration;
  if (id === "five_hour") return 5 * HOUR;
  if (id === "seven_day" || id.startsWith("seven_day_")) return 7 * 24 * HOUR;
  return null;
}

/** Within this much of the elapsed share, usage counts as on pace rather than ahead or behind. */
const ON_PACE = 0.02;
/**
 * Before this share of a window has gone by, the rate so far says too little to project from: one
 * session early in the week would otherwise read as heading far past the limit. Usage is still
 * compared with the elapsed share, as headroom or as how long until it's back on pace. A tenth is
 * 30 minutes of a 5-hour window, 17 hours of a week.
 */
const TOO_EARLY = 0.1;
/**
 * The recent rate is told from readings this far apart at least: over less, one big turn would
 * read as a pace that can't be kept up.
 */
const MIN_RECENT_SPAN = 20 * 60_000;
/**
 * Claude Code reports utilization to about a point, so a rise smaller than this is mostly rounding.
 * It still says the rate was at most this much over the span, which bounds it instead.
 */
const MIN_RECENT_RISE = 0.02;

export interface RecentRate {
  /** Usage per millisecond. */
  rate: number;
  /** How long it was measured over, up to now. */
  spanMs: number;
}

/**
 * The window's rate over the past USAGE_READINGS_MS, from the oldest reading in that span up to now,
 * so a pause since brings it down; null when the readings span too little time to tell, or the rate
 * is no faster than the window's `average` so far. A rise under MIN_RECENT_RISE counts as that much,
 * the most it can be, so using a little more never reads as a slower pace than using a little less.
 */
export function recentRate(w: UsageWindow, now: number, average: number): RecentRate | null {
  const base = w.readings?.find((r) => r.at >= now - USAGE_READINGS_MS && r.at <= now);
  if (!base) return null;
  const spanMs = now - base.at;
  if (spanMs < MIN_RECENT_SPAN) return null;
  const rise = w.utilization - base.utilization;
  if (rise >= MIN_RECENT_RISE - 1e-9) return { rate: rise / spanMs, spanMs };
  const bound = MIN_RECENT_RISE / spanMs;
  return bound < average ? { rate: bound, spanMs } : null;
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
  /** Too little of the window has gone by to project from (see TOO_EARLY). */
  early: boolean;
  /** When over pace, how long until the elapsed share catches up with usage if no more is used. */
  backOnPaceMs: number | null;
  /**
   * Usage at the reset if it carries on as it has; null too early in the window. That's the recent
   * rate for as long as it was measured over (see recentRate), then the window's average rate so
   * far; just the average when there's no recent rate.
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
  const state = Math.abs(diff) < ON_PACE ? "even" : diff > 0 ? "reserve" : "deficit";
  const backOnPaceMs = state === "deficit" ? -diff * length : null;
  // Recent use is the better guide to the next few hours, but a burst can't be assumed to last for
  // days, so the recent rate holds for as long as it was measured over and the average after that.
  const average = elapsedMs > 0 ? used / elapsedMs : 0;
  const recent = early ? null : recentRate(w, now, average);
  const rate = recent?.rate ?? 0;
  const burst = recent?.spanMs ?? 0;
  const remaining = w.resetsAt - now;
  const projected = early ? null : used + rate * Math.min(remaining, burst) + average * Math.max(0, remaining - burst);
  // Time from now until the limit at those rates, if that comes before the reset.
  const left = 1 - used;
  const untilLimit = early || used <= 0 ? null : rate * burst >= left ? left / rate : burst + (left - rate * burst) / average;
  const untilLimitMs = untilLimit !== null && untilLimit < remaining ? untilLimit : null;
  const limitReached = w.status === "rejected" || used >= 1;
  return { elapsed, used, state, gap: Math.abs(diff), early, backOnPaceMs, projected, recent: recent !== null, limitReached, untilLimitMs };
}

/** The pace in a sentence, for the hover card. */
export function describePace(pace: Pace): string {
  if (pace.limitReached) return "Limit reached.";
  const head =
    pace.state === "even" ? "On pace" : pace.state === "reserve" ? `${formatPercent(pace.gap)} in reserve` : `${formatPercent(pace.gap)} over pace`;
  if (pace.early || pace.projected === null) {
    if (pace.backOnPaceMs !== null) return `${head} — back on pace in ~${formatDuration(pace.backOnPaceMs)} if you stop now.`;
    if (pace.state === "reserve") return `${head} — you can use ${formatPercent(pace.gap)} more before you're over pace.`;
    return `${head}.`;
  }
  const atPace = pace.recent ? "at your recent pace" : "at this pace";
  if (pace.untilLimitMs !== null) return `${head} — ${atPace} you'll hit the limit in ~${formatDuration(pace.untilLimitMs)}.`;
  return `${head} — ${atPace} you'll use ~${formatPercent(Math.min(1, pace.projected))} by reset.`;
}
