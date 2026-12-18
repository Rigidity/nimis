import type { PlanUsageReport } from "./runner";
import { type PlanUsage, USAGE_READINGS_MS, type UsageWindow, usageWindowParts, windowHasReset } from "@shared/types";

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
 * Folds a report of plan usage into the last known usage. A `complete` report lists every window,
 * replacing what was known; otherwise each window it has replaces the one of the same id. Returns
 * null for a report with no windows. Each window keeps its recent readings (see withReadings).
 */
export function applyPlanUsage(previous: PlanUsage | null, report: PlanUsageReport, at: number): PlanUsage | null {
  if (!report.windows.length) return null;
  if (report.codex) {
    const { readAt } = report.codex;
    if (readAt !== undefined && previous?.snapshotAt !== undefined && readAt <= previous.snapshotAt) return null;
    const sampled = readAt ?? at;
    const prior = previous?.windows ?? [];
    const bucket = (w: UsageWindow) => usageWindowParts(w.id).limitId ?? "codex";
    // A late startup response or expired period must not undo a newer live stop.
    const protectedBuckets = new Set<string>();
    if (readAt !== undefined) {
      // Legacy windows without timestamps predate this read, even if another bucket just updated.
      for (const w of prior) if (w.reportedAt !== undefined && w.reportedAt >= sampled) protectedBuckets.add(bucket(w));
    }
    const expired = new Set<string>();
    const current = new Map<string, UsageWindow>();
    for (const w of report.windows) {
      if (protectedBuckets.has(bucket(w))) continue;
      if (windowHasReset(w, at)) expired.add(w.id);
      else if ((current.get(w.id)?.utilization ?? -1) < w.utilization) current.set(w.id, w);
    }
    const incoming = [...current.values()];
    const updated = new Set(incoming.map(bucket));
    const retained = prior.filter((w) => {
      if (protectedBuckets.has(bucket(w)) || (expired.has(w.id) && !current.has(w.id))) return true;
      if (updated.has(bucket(w))) return false;
      return !report.complete || bucket(w) === "codex";
    });
    // Even when live notifications superseded every value, a complete map retires absent limits.
    if (!incoming.length && (!report.complete || !retained.length)) return null;
    const fresh = incoming.map((w) => withReadings({ ...w, reportedAt: sampled }, previousWindow(previous, w.id), at));
    return { windows: [...retained, ...fresh], at, snapshotAt: report.complete ? sampled : previous?.snapshotAt };
  }
  const windows = report.windows.map((w) => withReadings(w, previousWindow(previous, w.id), at));
  if (report.complete) return { windows, at };
  const ids = new Set(windows.map((w) => w.id));
  return { windows: [...(previous?.windows ?? []).filter((w) => !ids.has(w.id)), ...windows], at };
}

const previousWindow = (usage: PlanUsage | null, id: string) => usage?.windows.find((w) => w.id === id);

/** The windows a Claude usage read between turns may add, besides those sessions already report. */
const READ_WINDOWS = new Set(["five_hour", "seven_day"]);

/** The oldest copy of usage Claude Code answers with when it can't reach the usage endpoint. */
const CLAUDE_COPY_MAX_AGE_MS = 3_600_000;

/** Whether two reports of a window give the same reset time, so are of the same period. */
const sameReset = (a: UsageWindow, b: UsageWindow) => a.resetsAt !== null && b.resetsAt !== null && Math.abs(a.resetsAt - b.resetsAt) <= RESET_TOLERANCE_MS;

/**
 * A Claude usage read between turns (at `now`), made to agree with what sessions report:
 * - It updates only the 5-hour and weekly windows and those sessions have reported. A session's
 *   report replaces every window, so one it leaves out would come and go with each read and turn,
 *   and a model's weekly limit among them would stop and restart work each time.
 * - A window lower than known in the same period, or past its reset, is left out: usage doesn't
 *   normally fall within a period, so it's an old copy (Claude Code answers from one, up to an hour
 *   old, when it can't reach the usage endpoint) and must not lift a usage stop. Once the window's
 *   last known reading is older than any such copy, a lower one is taken: usage really fell (a plan
 *   upgrade, say).
 *   A copy no lower than what's known can't be told from a fresh reading.
 * - A window a session found reached stays so until it resets or really falls, as the read's whole
 *   points can be just under the limit.
 */
export function claudeReadAgainst(previous: PlanUsage | null, report: PlanUsageReport, now: number): PlanUsageReport {
  const windows = report.windows.flatMap((w) => {
    const before = previousWindow(previous, w.id);
    if (!before && !READ_WINDOWS.has(w.id)) return [];
    if (windowHasReset(w, now)) return [];
    // Each window by itself: another window taken on every read mustn't keep this one's drop out for good.
    const takenAt = before?.readings?.at(-1)?.at ?? previous?.at ?? -Infinity;
    const recent = takenAt > now - CLAUDE_COPY_MAX_AGE_MS;
    if (recent && before && sameReset(before, w) && w.utilization < before.utilization) return [];
    const reached = before?.status === "rejected" && sameReset(before, w) && w.utilization >= before.utilization;
    return [reached ? { ...w, status: "rejected" } : w];
  });
  return { ...report, windows };
}

/**
 * What one turn cost at API list prices. Recent CLIs report it directly; otherwise it's the rise
 * in the session's running total since the last result (`previousTotal`). Null when that can't be
 * trusted: a running total that went down was reset, by a crash result or a fresh session.
 */
export function turnCost(end: { turnCostUsd?: number; sessionCostUsd: number | null }, previousTotal: number): number | null {
  if (typeof end.turnCostUsd === "number" && Number.isFinite(end.turnCostUsd)) return end.turnCostUsd;
  const total = end.sessionCostUsd;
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
