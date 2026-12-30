import { type AccountKey, isExisting } from "@shared/accounts";
import { type CodexHistory, formatShare, type TurnUsage, usageWindowLabel } from "@shared/types";

/**
 * What the usage history adds up: what turns cost at API list prices, or on a plan, their
 * estimated share of one of its limits.
 */
export type UsageMeasure = { kind: "cost" } | { kind: "share"; windowId: string };

/** How many days back the history can show, today included. */
export const HISTORY_RANGES = [7, 30, 90] as const;

/** How many of the threads that used the most the history lists. */
export const TOP_THREADS = 10;

/** Weekly limits first (the overall one, then models'), then the rest, as the meter names them. */
function windowOrder(id: string): number {
  if (id === "seven_day") return 0;
  if (id.startsWith("seven_day")) return 1;
  return 2;
}

/**
 * The measures `turns` can be added up by: cost always, and every limit some turn has an
 * estimated share of.
 */
export function usageMeasures(turns: readonly TurnUsage[]): UsageMeasure[] {
  const ids = new Set(turns.flatMap((t) => Object.keys(t.shares ?? {})));
  const windows = [...ids].sort((a, b) => windowOrder(a) - windowOrder(b) || a.localeCompare(b));
  return [...windows.map((windowId): UsageMeasure => ({ kind: "share", windowId })), { kind: "cost" }];
}

/** The turns of the `picked` account, or of all that have some, and what those can be added up by. `limits`: some used a plan's limits. */
export function accountHistory(all: readonly TurnUsage[], picked: AccountKey | undefined) {
  const used = [...new Set(all.map((t) => t.account))];
  const account = used.find((key) => key === picked);
  const turns = account ? all.filter((t) => t.account === account) : all;
  const every = usageMeasures(turns);
  // Shares of different accounts' limits don't add up.
  return { used, account, turns, limits: every.length > 1, measures: every.filter((m) => m.kind === "cost" || account || used.length < 2) };
}

export const measureKey = (m: UsageMeasure) => (m.kind === "cost" ? "cost" : `share:${m.windowId}`);

/** The limit a share measure is of, as "weekly limit". */
export const limitName = (windowId: string) => `${usageWindowLabel(windowId).toLowerCase()} limit`;

export function measureLabel(m: UsageMeasure): string {
  return m.kind === "cost" ? "Cost at API prices" : `Share of ${limitName(m.windowId)}`;
}

/** What a turn adds to `measure`, or null when it has no estimate for that limit. */
export function turnValue(turn: TurnUsage, measure: UsageMeasure): number | null {
  return measure.kind === "cost" ? turn.costUsd : (turn.shares?.[measure.windowId] ?? null);
}

/** A total of `measure`: dollars and cents, or an estimated percentage of the limit. */
export function formatMeasure(value: number, measure: UsageMeasure): string {
  if (measure.kind === "share") return value === 0 ? "0%" : formatShare(value);
  return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** Midnight, local time, `days` days before the day `now` is in (0 for today's). */
export function dayStart(now: number, days = 0): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

export interface UsageTotal {
  value: number;
  turns: number;
}

export interface DayUsage extends UsageTotal {
  /** Local midnight the day starts at. */
  start: number;
}

export interface ProjectUsage extends UsageTotal {
  projectId: string;
  /** Null once the project is removed. */
  name: string | null;
}

export interface ThreadUsage extends UsageTotal {
  threadId: string;
  title: string;
  exists: boolean;
  projectName: string | null;
}

export interface UsageSummary {
  total: UsageTotal;
  /** One per day of the range, oldest first, today last; days without turns are zero. */
  days: DayUsage[];
  /** Projects that used anything, most first. */
  projects: ProjectUsage[];
  /** The TOP_THREADS threads that used the most, most first. */
  threads: ThreadUsage[];
  /**
   * Turns with no estimate for the measure's limit, left out of every total: those before nimis
   * had learned enough to estimate, and any off a plan.
   */
  unestimated: number;
}

/** Most first; ties by name, so the order holds still between refreshes. */
const byValue = <T extends UsageTotal>(name: (x: T) => string) => (a: T, b: T) => b.value - a.value || b.turns - a.turns || name(a).localeCompare(name(b));

/**
 * Adds up the turns of the last `days` days (today included) by `measure`: in total, per day, per
 * project and per thread. Turns from before the range are ignored.
 */
export function summarizeUsage(turns: readonly TurnUsage[], measure: UsageMeasure, days: number, now: number): UsageSummary {
  const dayList: DayUsage[] = Array.from({ length: days }, (_, i) => ({ start: dayStart(now, days - 1 - i), value: 0, turns: 0 }));
  const from = dayList[0]?.start ?? now;
  const projects = new Map<string, ProjectUsage>();
  const threads = new Map<string, ThreadUsage>();
  const total: UsageTotal = { value: 0, turns: 0 };
  let unestimated = 0;
  for (const turn of turns) {
    if (turn.at < from) continue;
    const value = turnValue(turn, measure);
    if (value === null) {
      unestimated++;
      continue;
    }
    // The last day that starts at or before the turn; a turn from a later clock lands on today.
    let day = dayList.length - 1;
    while (day > 0 && dayList[day].start > turn.at) day--;
    for (const sum of [total, dayList[day]]) {
      sum.value += value;
      sum.turns++;
    }
    const project = projects.get(turn.projectId) ?? { projectId: turn.projectId, name: turn.projectName, value: 0, turns: 0 };
    project.value += value;
    project.turns++;
    projects.set(turn.projectId, project);
    const thread = threads.get(turn.threadId) ?? { threadId: turn.threadId, title: turn.threadTitle, exists: turn.threadExists, projectName: turn.projectName, value: 0, turns: 0 };
    thread.value += value;
    thread.turns++;
    threads.set(turn.threadId, thread);
  }
  return {
    total,
    days: dayList,
    projects: [...projects.values()].sort(byValue((p) => p.name ?? "")),
    threads: [...threads.values()].sort(byValue((t) => t.title)).slice(0, TOP_THREADS),
    unestimated,
  };
}

/** Group by local calendar day, including days across a daylight-saving change. */
export function codexDays(history: CodexHistory, days: number, now: number) {
  const rows = Array.from({ length: days }, (_, index) => ({
    start: dayStart(now, index),
    input: 0,
    output: 0,
    turns: new Map<string, CodexHistory["tokens"][number]>(),
    snapshots: new Map<string, CodexHistory["snapshots"]>(),
  }));
  const byDay = new Map(rows.map((row) => [row.start, row]));
  const windows = new Map<string, { key: string; id: string; summary: boolean; account: AccountKey }>();
  for (const sample of history.tokens) {
    const { at, input, output, cached, reasoning } = sample;
    const day = byDay.get(dayStart(at));
    if (!day) continue;
    day.input += input;
    day.output += output;
    const key = JSON.stringify([sample.threadId, sample.turnId]);
    const turn = day.turns.get(key);
    if (!turn) day.turns.set(key, { ...sample });
    else {
      turn.at = at;
      turn.input += input;
      turn.output += output;
      turn.cached = turn.cached === null || cached === null ? null : turn.cached + cached;
      turn.reasoning = turn.reasoning === null || reasoning === null ? null : turn.reasoning + reasoning;
    }
  }
  // The store returns observations oldest first. Keep both sides of a reset, never sum them.
  for (const snapshot of history.snapshots) {
    const day = byDay.get(dayStart(snapshot.at));
    if (!day) continue;
    // Older summaries merged separate limits of the same duration. Never mix those
    // values with direct readings of the main subscription.
    const summary = snapshot.source === "summary";
    const { account } = snapshot;
    const key = (summary ? "summary:" : "") + snapshot.windowId + (isExisting(account) ? "" : `@${account}`);
    windows.set(key, { key, id: snapshot.windowId, summary, account });
    const samples = day.snapshots.get(key) ?? [];
    samples.push(snapshot);
    day.snapshots.set(key, samples);
  }
  const options = [...windows.values()].sort((a, b) => Number(a.summary) - Number(b.summary) || a.id.localeCompare(b.id) || a.account.localeCompare(b.account));
  return { rows, windows: options };
}
