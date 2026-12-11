// Whether the plan's usage is running ahead of or behind its windows, from how much of each limit is
// used and how much of the window has gone by. Kept free of React so it can be unit tested.

import { formatPercent, type UsageWindow, windowHasReset } from "@shared/types";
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
  /** Usage at the reset if it carries on at the window's average rate so far; null too early in it. */
  projected: number | null;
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
  const projected = early ? null : used / elapsed;
  // Time from now until the limit at the average rate so far, if that comes before the reset.
  const untilLimit = early || used <= 0 ? null : ((1 - used) / used) * elapsedMs;
  const untilLimitMs = untilLimit !== null && untilLimit < w.resetsAt - now ? untilLimit : null;
  const limitReached = w.status === "rejected" || used >= 1;
  return { elapsed, used, state, gap: Math.abs(diff), projected, limitReached, untilLimitMs };
}

/** The pace in a sentence, for the hover card. */
export function describePace(pace: Pace): string {
  if (pace.limitReached) return "Limit reached.";
  if (pace.state === "early" || pace.projected === null) return "Too early in the window to tell the pace.";
  const head =
    pace.state === "even" ? "On pace" : pace.state === "reserve" ? `${formatPercent(pace.gap)} in reserve` : `${formatPercent(pace.gap)} over pace`;
  if (pace.untilLimitMs !== null) return `${head} — at this pace you'll hit the limit in ~${formatDuration(pace.untilLimitMs)}.`;
  return `${head} — at this pace you'll use ~${formatPercent(Math.min(1, pace.projected))} by reset.`;
}
