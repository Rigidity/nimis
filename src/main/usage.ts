import type { PlanUsageReport } from "./runner";
import { type PlanUsage, type UsageReading, type UsageWindow, usageWindowParts, windowHasReset, windowLength, windowStart } from "@shared/types";

/** A window whose reset time moved by more than this has started a new period. */
const RESET_TOLERANCE_MS = 10 * 60_000;

/** Reports are whole points and sessions' can differ by one, so only a fall of more than that is real. */
const WOBBLE = 0.015;
const fell = (from: number, to: number) => from - to > WOBBLE;

/** Whether `window` is in the same period as an earlier report of it: not reset, and not fallen. */
function samePeriod(earlier: Pick<UsageWindow, "utilization" | "resetsAt">, window: UsageWindow): boolean {
  return !fell(earlier.utilization, window.utilization) && Math.abs((earlier.resetsAt ?? 0) - (window.resetsAt ?? 0)) <= RESET_TOLERANCE_MS;
}

/** Whether two reports of a window give the same reset time, so are of the same period. */
const sameReset = (a: UsageWindow, b: UsageWindow) => a.resetsAt !== null && b.resetsAt !== null && Math.abs(a.resetsAt - b.resetsAt) <= RESET_TOLERANCE_MS;

/**
 * A fall to this or less, with the reset time unchanged, is taken for the provider resetting the limit
 * early, and to more for the limit itself changing (a plan upgrade, say). Reports come every few minutes
 * while there's work, so a reset is seen close to 0; a big upgrade while little is used can look the same.
 */
const EARLY_RESET_MAX = 0.02;

/** The oldest copy of usage Claude Code answers with when it can't reach the usage endpoint. */
const CLAUDE_COPY_MAX_AGE_MS = 3_600_000;

/** While utilization holds still, a reading is kept this often, so the span of steady use stays known. */
const READING_EVERY_MS = 5 * 60_000;

/**
 * `window`, as reported at `at`, with its readings: those of the same window last time (`previous`)
 * from as far back as the window is long, plus this report when utilization moved or READING_EVERY_MS
 * has gone by. A steady stretch keeps only its first and last reading. Use before a reset still tells
 * a weekly window's pace, so a reset adds a reading of 0 instead of dropping them. A limit that changed
 * size, or is another account's, drops them, as their points were worth something else.
 */
function withReadings(window: UsageWindow, previous: UsageWindow | undefined, at: number): UsageWindow {
  let kept: UsageReading[] = (previous?.readings ?? []).filter((r) => r.at <= at);
  let startedAt = previous?.startedAt;
  if (previous) {
    const last = kept.at(-1);
    const resetFrom = (start: number) => kept.push({ at: Math.max(start, last?.at ?? start), utilization: 0 });
    if (previous.resetsAt !== null && window.resetsAt !== null && !sameReset(previous, window)) {
      // A new period starts after the last one's readings, unless it's another account's.
      const start = Math.min(windowStart(window) ?? at, at);
      if (last && start < last.at - RESET_TOLERANCE_MS) kept = [];
      else resetFrom(start);
      startedAt = undefined;
    } else if (window.resetsAt === null && windowHasReset(previous, at)) {
      resetFrom(previous.resetsAt!);
      startedAt = undefined;
    } else if (fell(last?.utilization ?? previous.utilization, window.utilization)) {
      if (window.utilization > EARLY_RESET_MAX) kept = [];
      else if (startedAt !== undefined && at - startedAt <= 2 * CLAUDE_COPY_MAX_AGE_MS) {
        // Just after a reset, a read can bring back an old copy from before it (see claudeReadAgainst).
        const reset = startedAt;
        kept = kept.filter((r) => r.at <= reset);
      } else {
        resetFrom(at);
        startedAt = at;
      }
    }
  }
  const last = kept.at(-1);
  // Level through a wobble, so that a fall between readings is always a reset.
  const utilization = Math.max(last?.utilization ?? 0, window.utilization);
  const level = last?.utilization === utilization;
  // A wobble adds one too, so the last reading is as recent as claudeReadAgainst needs.
  if (!level || (last.at < at && (window.utilization !== previous?.utilization || at - last.at >= READING_EVERY_MS))) {
    if (level && kept.at(-2)?.utilization === utilization) kept.pop();
    kept.push({ at, utilization });
  }
  const since = at - (windowLength(window.id) ?? 0);
  return { ...window, ...(startedAt !== undefined ? { startedAt } : {}), readings: kept.filter((r) => r.at >= since) };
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
 * `anchor` is null only as saved by an older version, which sometimes had nothing to count from.
 */
export interface WindowCalibration {
  anchor: number | null;
  resetsAt: number | null;
  cost: number;
  samples: number[];
  /**
   * What was spent over each of `samples`, kept beside them so older versions can still read this.
   * Missing when an older version saved the samples; each is then taken to be over SAMPLE_SPAN.
   */
  sampleCosts?: number[];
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

/** What each of a window's samples cost. */
const sampleCosts = (c: WindowCalibration | undefined): number[] => c?.sampleCosts ?? (c?.samples ?? []).map((perDollar) => SAMPLE_SPAN / perDollar);

/**
 * Counts what a finished turn cost against every window in the latest usage report. Once a window
 * has risen by SAMPLE_SPAN since the anchor, its rise per dollar becomes a sample, and counting
 * starts again from there. A window that reset or fell starts again too, without one. A rise with
 * nothing spent yet belongs to turns still running, so it waits for their cost.
 *
 * Usage rises as a turn's requests are made, but its cost only arrives with its result, so a turn
 * running across either end of a count is only partly in its rise. Those at the start and those at the
 * end about cancel out over several samples, except for a costly turn that outlasts them all. Waiting
 * for a moment with nothing running instead can mean never learning.
 *
 * A turn whose cost is never known (cut off, say) still adds to the rise, so estimates come out a little
 * high. Starting again at each would be worse: mostly the counts that rose fastest would be left.
 */
export function calibrate(previous: Calibration, usage: PlanUsage, cost: number): Calibration {
  const next: Calibration = { ...previous };
  for (const w of usage.windows) {
    const c = previous[w.id];
    const samples = c?.samples ?? [];
    const kept = { samples, sampleCosts: sampleCosts(c) };
    const fromHere = { anchor: w.utilization, resetsAt: w.resetsAt, cost: 0 };
    if (!c || c.anchor === null || !samePeriod({ utilization: c.anchor, resetsAt: c.resetsAt }, w)) {
      next[w.id] = { ...fromHere, ...kept };
      continue;
    }
    const spent = c.cost + cost;
    const rise = w.utilization - c.anchor;
    if (rise < SAMPLE_SPAN - 1e-9 || spent <= 0) next[w.id] = { ...c, resetsAt: w.resetsAt, cost: spent };
    else {
      next[w.id] = {
        ...fromHere,
        samples: [...samples, rise / spent].slice(-MAX_SAMPLES),
        sampleCosts: [...kept.sampleCosts, spent].slice(-MAX_SAMPLES),
      };
    }
  }
  return next;
}

/**
 * Each calibrated window's estimated share of its limit used by a turn that cost `cost`: what the
 * limit rose over all the samples for what they cost in all, so that turns add up to the rise. A plain
 * mean or median of the samples wouldn't, as one ending just before a costly turn's result looks steep.
 * Usage from outside nimis (Claude Code in a terminal, claude.ai) counts as its turns' until the samples
 * it's in drop out.
 */
export function estimateShares(calibration: Calibration, cost: number): Record<string, number> {
  const shares: Record<string, number> = {};
  for (const [id, c] of Object.entries(calibration)) {
    if (c.samples.length < MIN_SAMPLES) continue;
    const costs = sampleCosts(c);
    const rise = c.samples.reduce((sum, perDollar, i) => sum + perDollar * costs[i], 0);
    shares[id] = (cost * rise) / costs.reduce((sum, spent) => sum + spent, 0);
  }
  return shares;
}
