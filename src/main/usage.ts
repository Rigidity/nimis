import { type PlanUsage, USAGE_READINGS_MS, type UsageWindow } from "@shared/types";

/** Seconds since the epoch, as Claude Code sends them, to milliseconds; null if absent. */
function toMs(seconds: unknown): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : null;
}

function toWindow(id: string, raw: Record<string, unknown>): UsageWindow | null {
  if (typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) return null;
  return { id, utilization: raw.utilization, resetsAt: toMs(raw.resetsAt), status: typeof raw.status === "string" ? raw.status : "allowed" };
}

/** A window whose reset time moved by more than this has started a new period. */
const RESET_TOLERANCE_MS = 10 * 60_000;

/** Whether `window` is in the same period as an earlier report of it: not reset, and not fallen. */
function samePeriod(earlier: Pick<UsageWindow, "utilization" | "resetsAt">, window: UsageWindow): boolean {
  return window.utilization >= earlier.utilization && Math.abs((earlier.resetsAt ?? 0) - (window.resetsAt ?? 0)) <= RESET_TOLERANCE_MS;
}

/** While utilization holds still, a reading is kept this often, so the span of steady use stays known. */
const READING_EVERY_MS = 5 * 60_000;

/**
 * `window`, as reported at `at`, with its readings: those of the same window last time (`previous`)
 * from the past USAGE_READINGS_MS, plus this report when utilization moved or READING_EVERY_MS has
 * gone by. A window that reset or fell has started a new period, so its old readings are dropped.
 */
function withReadings(window: UsageWindow, previous: UsageWindow | undefined, at: number): UsageWindow {
  const kept = (previous && samePeriod(previous, window) ? (previous.readings ?? []) : []).filter((r) => r.at >= at - USAGE_READINGS_MS && r.at <= at);
  const last = kept.at(-1);
  const add = !last || last.utilization !== window.utilization || at - last.at >= READING_EVERY_MS;
  return { ...window, readings: add ? [...kept, { at, utilization: window.utilization }] : kept };
}

/** Usage without the windows' readings, for a copy that's only shown, such as a turn's usage event. */
export function withoutReadings(usage: PlanUsage): PlanUsage {
  return { ...usage, windows: usage.windows.map(({ readings: _, ...w }) => w) };
}

/**
 * Folds the `rate_limit_info` of a Claude Code `rate_limit_event` into the last known usage.
 * Recent CLIs list every window in `unifiedWindows`, which replaces what was known; older ones
 * report only the window that matters most, which updates that one window. Returns null when
 * the event says nothing about utilization (API key sessions, for example). Each window keeps its
 * recent readings (see withReadings).
 */
export function applyRateLimitInfo(previous: PlanUsage | null, info: unknown, at: number): PlanUsage | null {
  if (!info || typeof info !== "object") return null;
  const i = info as Record<string, unknown>;
  if (i.unifiedWindows && typeof i.unifiedWindows === "object") {
    const windows = Object.entries(i.unifiedWindows as Record<string, unknown>)
      .map(([id, w]) => (w && typeof w === "object" ? toWindow(id, w as Record<string, unknown>) : null))
      .filter((w) => w !== null);
    if (windows.length) return { windows: windows.map((w) => withReadings(w, previousWindow(previous, w.id), at)), at };
  }
  if (typeof i.rateLimitType !== "string") return null;
  const window = toWindow(i.rateLimitType, i);
  if (!window) return null;
  const rest = (previous?.windows ?? []).filter((w) => w.id !== window.id);
  return { windows: [...rest, withReadings(window, previousWindow(previous, window.id), at)], at };
}

const previousWindow = (usage: PlanUsage | null, id: string) => usage?.windows.find((w) => w.id === id);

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
 * `anchor` is null while there's nothing to count from: after the count was dropped, until a
 * result where counting can safely start (see `calibrate`).
 */
export interface WindowCalibration {
  anchor: number | null;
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
/**
 * Counts a finished turn's cost against every window in the latest usage report. Once a window
 * has risen by SAMPLE_SPAN since the anchor, its rise per dollar becomes a sample, and counting
 * starts again from there.
 *
 * Usage rises as a turn's requests are made, but its cost only arrives with its result. So the
 * count can only start or end (anchor or sample) at a result where no other turn is in flight
 * (`overlapped`): then every rise so far has its cost counted. Turns overlapping in between are
 * fine, since both their costs land inside the count. If the span is reached at an overlapped
 * result, counting goes on and the sample waits for the next clear one. A turn of unknown cost
 * (`cost` null) drops the count, as does a window that reset or fell; counting starts again at
 * the next clear result.
 */
export function calibrate(previous: Calibration, usage: PlanUsage, cost: number | null, overlapped: boolean): Calibration {
  const next: Calibration = { ...previous };
  const clear = !overlapped && cost !== null;
  for (const w of usage.windows) {
    const c = previous[w.id];
    const samples = c?.samples ?? [];
    const startHere = (kept: number[]): WindowCalibration => ({ anchor: clear ? w.utilization : null, resetsAt: w.resetsAt, cost: 0, samples: kept });
    if (!c || c.anchor === null || cost === null || !samePeriod({ utilization: c.anchor, resetsAt: c.resetsAt }, w)) {
      next[w.id] = startHere(samples);
      continue;
    }
    const spent = c.cost + cost;
    const rise = w.utilization - c.anchor;
    if (rise < SAMPLE_SPAN - 1e-9 || overlapped) next[w.id] = { ...c, resetsAt: w.resetsAt, cost: spent };
    else next[w.id] = startHere(spent > 0 ? [...samples, rise / spent].slice(-MAX_SAMPLES) : samples);
  }
  return next;
}

/**
 * Drops every window's current count, for a turn that ended without a result (a crash, a delete,
 * a quit): its requests raised usage, but its cost will never be counted. Counting starts again
 * at the next clear result.
 */
export function taint(calibration: Calibration): Calibration {
  return Object.fromEntries(Object.entries(calibration).map(([id, c]) => [id, { ...c, anchor: null, cost: 0 }]));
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
