import type { PlanUsage, UsageWindow } from "@shared/types";

/** Seconds since the epoch, as Claude Code sends them, to milliseconds; null if absent. */
function toMs(seconds: unknown): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : null;
}

function toWindow(id: string, raw: Record<string, unknown>): UsageWindow | null {
  if (typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) return null;
  return { id, utilization: raw.utilization, resetsAt: toMs(raw.resetsAt), status: typeof raw.status === "string" ? raw.status : "allowed" };
}

/**
 * Folds the `rate_limit_info` of a Claude Code `rate_limit_event` into the last known usage.
 * Recent CLIs list every window in `unifiedWindows`, which replaces what was known; older ones
 * report only the window that matters most, which updates that one window. Returns null when
 * the event says nothing about utilization (API key sessions, for example).
 */
export function applyRateLimitInfo(previous: PlanUsage | null, info: unknown, at: number): PlanUsage | null {
  if (!info || typeof info !== "object") return null;
  const i = info as Record<string, unknown>;
  if (i.unifiedWindows && typeof i.unifiedWindows === "object") {
    const windows = Object.entries(i.unifiedWindows as Record<string, unknown>)
      .map(([id, w]) => (w && typeof w === "object" ? toWindow(id, w as Record<string, unknown>) : null))
      .filter((w) => w !== null);
    if (windows.length) return { windows, at };
  }
  if (typeof i.rateLimitType !== "string") return null;
  const window = toWindow(i.rateLimitType, i);
  if (!window) return null;
  const rest = (previous?.windows ?? []).filter((w) => w.id !== window.id);
  return { windows: [...rest, window], at };
}

/**
 * What one turn cost at API list prices. Recent CLIs report it directly; otherwise it's the rise
 * in the session's running total since the last result (`previousTotal`). Null when that can't be
 * trusted: a running total that went down was reset, by a crash result or a fresh session.
 */
export function turnCost(result: Record<string, unknown>, previousTotal: number): number | null {
  const since = result.model_usage_since_last_result;
  if (since && typeof since === "object") {
    const costs = Object.values(since as Record<string, { costUSD?: unknown }>).map((m) => m?.costUSD);
    if (costs.length && costs.every((c) => typeof c === "number" && Number.isFinite(c))) return (costs as number[]).reduce((a, b) => a + b, 0);
  }
  const total = result.total_cost_usd;
  if (typeof total !== "number" || !Number.isFinite(total) || total < previousTotal) return null;
  return total - previousTotal;
}

/**
 * How one usage window has tracked what nimis spent: the utilization it was at when counting
 * started (the anchor), what turns have cost since, and past samples of utilization per dollar.
 */
export interface WindowCalibration {
  anchor: number;
  resetsAt: number | null;
  cost: number;
  samples: number[];
}

/** Per window id. Kept across restarts. */
export type Calibration = Record<string, WindowCalibration>;

/**
 * A sample is taken once utilization has risen this much since the anchor. Claude Code reports
 * utilization to about a percentage point, so a span of several points keeps rounding small.
 */
const SAMPLE_SPAN = 0.03;
/** Samples kept per window; older ones drop out so the ratio follows changes in the plan. */
const MAX_SAMPLES = 10;
/** Samples needed before estimating; fewer give too much weight to usage from outside nimis. */
const MIN_SAMPLES = 2;
/** A window whose reset time moved by more than this has started a new period. */
const RESET_TOLERANCE_MS = 10 * 60_000;

/**
 * Counts a finished turn's cost against every window in the latest usage report. Once a window
 * has risen by SAMPLE_SPAN, its rise per dollar becomes a sample. A window that reset, or fell,
 * starts counting again from where it is now; the turn that saw that isn't counted, because the
 * new anchor already includes it.
 */
export function calibrate(previous: Calibration, usage: PlanUsage, cost: number): Calibration {
  const next: Calibration = { ...previous };
  for (const w of usage.windows) {
    const c = previous[w.id];
    const newPeriod =
      !c || w.utilization < c.anchor || (c.resetsAt === null) !== (w.resetsAt === null) || Math.abs((c.resetsAt ?? 0) - (w.resetsAt ?? 0)) > RESET_TOLERANCE_MS;
    if (newPeriod) {
      next[w.id] = { anchor: w.utilization, resetsAt: w.resetsAt, cost: 0, samples: c?.samples ?? [] };
      continue;
    }
    const spent = c.cost + cost;
    const rise = w.utilization - c.anchor;
    next[w.id] =
      rise >= SAMPLE_SPAN - 1e-9 && spent > 0
        ? { anchor: w.utilization, resetsAt: w.resetsAt, cost: 0, samples: [...c.samples, rise / spent].slice(-MAX_SAMPLES) }
        : { ...c, resetsAt: w.resetsAt, cost: spent };
  }
  return next;
}

/**
 * Each calibrated window's estimated share of its limit used by a turn that cost `cost`, from
 * the median sample. The median keeps a burst of usage from outside nimis (Claude Code in a
 * terminal, claude.ai) from skewing it.
 */
export function estimateShares(calibration: Calibration, cost: number): Record<string, number> {
  const shares: Record<string, number> = {};
  for (const [id, c] of Object.entries(calibration)) {
    if (c.samples.length < MIN_SAMPLES) continue;
    const sorted = [...c.samples].sort((a, b) => a - b);
    const mid = sorted.length / 2;
    const median = sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
    shares[id] = cost * median;
  }
  return shares;
}
