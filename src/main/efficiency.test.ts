import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { efficiency } from "./efficiency";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, assistant INTEGER, provider TEXT);
    INSERT INTO threads VALUES ('a',1,'claude'), ('w',0,'codex'), ('c',0,'claude');
    CREATE TABLE events (thread_id TEXT, seq INTEGER, at INTEGER, json TEXT, PRIMARY KEY(thread_id,seq));
  `);
});
afterEach(() => db.close());

function event(id: string, at: number, data: object) {
  db.prepare("INSERT INTO events SELECT ?,count(*)+1,?,? FROM events WHERE thread_id=?").run(id, at, JSON.stringify(data), id);
}

function usage(id: string, at: number, utilization: number, resetsAt: number | null = 1000, reported = at) {
  event(id, at, { kind: "usage", usage: { at: reported, windows: [{ id: "seven_day", utilization, resetsAt }] } });
}
const result = { kind: "turn-end", turns: 4, durationMs: 10, ok: true };
const pr = { kind: "github-pr", role: "implementing", ref: "private/repo#1", state: "merged" };

test("counts both sides of concurrency, interrupted snapshots and assistant provider changes", () => {
  event("a", 1, result);
  event("a", 2, { kind: "session", model: "gpt-6-luna" });
  usage("a", 20, 0.1);
  event("a", 20, { kind: "interrupted" });
  event("a", 20, { ...result, ok: false });
  usage("w", 25, 0.14);
  event("w", 25, result);
  event("a", 30, { kind: "new-session", provider: "claude" });
  event("a", 40, { ...result, turnCostUsd: 2 });
  event("a", 50, { kind: "usage", shares: { seven_day: 0.005 } });
  event("a", 50, { ...result, turnCostUsd: 1 });
  const report = efficiency(db);
  expect(report.unknown.assistant.results).toBe(1);
  expect(report.codex.assistant).toMatchObject({ results: 1, overlappingResults: 1, withoutPlanSnapshot: 0, directListUsd: null, estimatedWeeklyPoints: null });
  expect(report.codex.assistantPercentOfReportedSteps).toBe(50);
  expect(report.codex.workers.overlappingResults).toBe(1);
  expect(report.claude.assistant).toMatchObject({ results: 2, reportedSteps: 8, estimatedWeeklyPoints: 0.5, estimatedResults: 1, directListUsd: 3, ofWhichWithoutPlanUsd: 2 });
});

test("splits changed reset, falling meter, expired, absent and stale observations and suppresses small ratios", () => {
  for (const [at, value, reset, reported] of [
    [10, 0.1, 100], [20, 0.1, 100], [30, 0.15, 200], [40, 0.16, 200], [50, 0.01, 200],
    [60, 0.2, 60], [70, 0.3, 200], [80, 0.4, 200, 30], [90, 0.5, 200],
  ]) {
    usage("w", at, value, reset, reported);
    event("w", at, result);
  }
  usage("w", 100, 0.7, null);
  event("w", 100, result);
  const { missingWeekly, spans } = efficiency(db).codex;
  expect(missingWeekly).toBe(3);
  expect(spans?.map((s) => s.reason)).toEqual(["first reading", "reset time changed", "meter fell", "data gap", "data gap"]);
  expect(spans?.map((s) => s.sharedPlanPoints)).toEqual([0, 1, 0, 0, 0]);
  expect(spans?.every((s) => s.mergesPerPoint === null)).toBe(true);
});

test("counts only distinct observed implementation merges within the metered interval", () => {
  usage("w", 10, 0.1);
  event("w", 10, result);
  event("w", 10, { kind: "auto-settled", links: [{ ...pr, ref: "org/repo#2" }] });
  usage("w", 15, 0.11);
  event("w", 15, result);
  event("w", 20, { kind: "auto-settled", links: [pr, { ...pr, ref: "org/repo#3", state: "closed" }, { ...pr, ref: "org/repo#4", role: "reviewing" }] });
  event("w", 21, { kind: "auto-settled", links: [{ ...pr, ref: pr.ref.toUpperCase() }] });
  event("c", 22, { kind: "auto-settled", links: [{ ...pr, ref: "org/repo#2" }] });
  db.exec("INSERT INTO threads VALUES ('api',0,'codex')");
  event("api", 5, { ...result, turnCostUsd: 1 });
  event("api", 23, { kind: "auto-settled", links: [{ ...pr, ref: "org/repo#6" }] });
  usage("w", 30, 0.14);
  event("w", 30, result);
  event("w", 31, { kind: "auto-settled", links: [{ ...pr, ref: "org/repo#5" }] });
  const report = efficiency(db);
  expect(report.unknown.retainedMergedPRs).toBe(1);
  expect(report.codex.retainedMergedPRs).toBe(3);
  expect(report.codex.spans?.at(-1)).toMatchObject({ sharedPlanPoints: 4, observedMerges: 2, eligibleMerges: 1, mergesPerPoint: 0.25 });
  expect(JSON.stringify(report)).not.toContain("private");
});

test("a cached snapshot predating a gap cannot anchor the next interval", () => {
  usage("w", 10, 0.1);
  event("w", 10, result);
  event("w", 30, result);
  usage("w", 40, 0.2, 1000, 20);
  event("w", 40, result);
  usage("w", 50, 0.3);
  event("w", 50, result);
  expect(efficiency(db).codex.spans?.map((s) => s.sharedPlanPoints)).toEqual([0, 0]);
});

test("a later result at the same time cannot qualify an earlier settlement", () => {
  usage("w", 10, 0.1);
  event("w", 10, result);
  event("w", 15, { kind: "auto-settled", links: [pr] });
  usage("w", 15, 0.15);
  event("w", 15, result);
  expect(efficiency(db).codex.spans).toMatchObject([{ observedMerges: 1, eligibleMerges: 0 }]);
});

test("ambiguous weekly windows count the turn once and leave the meter unknown", () => {
  const window = { id: "seven_day", utilization: 0.2, resetsAt: 1000 };
  event("w", 10, { kind: "usage", usage: { at: 10, windows: [window, window] } });
  event("w", 10, { ...result, turnCostUsd: 1 });
  expect(efficiency(db).codex).toMatchObject({ workers: { results: 1, directListUsd: 1 }, missingWeekly: 1, spans: [] });
});

test("counts a thread that moved between providers for whichever did each turn, and its merge for neither", () => {
  const moved = (provider: string, from: string, resumed?: true) => ({ kind: "provider-switched", from: { provider: from }, provider, ...(resumed && { resumed }) });
  // On Claude, then Codex, where it is now.
  event("w", 10, { ...result, turnCostUsd: 1 });
  event("w", 11, moved("codex", "claude"));
  event("w", 20, { ...result, turnCostUsd: 2 });
  event("w", 21, { kind: "auto-settled", links: [pr] });
  // To Codex, which couldn't start, and back.
  event("c", 30, { ...result, turnCostUsd: 4 });
  event("c", 31, moved("codex", "claude"));
  event("c", 32, moved("claude", "codex", true));
  event("c", 40, { ...result, turnCostUsd: 8 });
  event("c", 41, { kind: "auto-settled", links: [{ ...pr, ref: "org/repo#9" }] });
  const report = efficiency(db);
  expect(report.claude.workers).toMatchObject({ results: 3, directListUsd: 13 });
  expect(report.codex.workers).toMatchObject({ results: 1, directListUsd: 2 });
  expect([report.claude.retainedMergedPRs, report.codex.retainedMergedPRs, report.unknown.retainedMergedPRs]).toEqual([1, 0, 1]);
});

test("counts a turn that was rolled back for the provider that ran it", () => {
  event("w", 10, { ...result, turnCostUsd: 1 });
  event("w", 11, { kind: "provider-switched", from: { provider: "claude" }, provider: "codex" });
  event("w", 20, { ...result, turnCostUsd: 2 });
  // Back to Claude, and then within it. Codex, where the thread is now, ran what follows the last switch.
  event("w", 21, { kind: "rolled-back", to: 1, from: { provider: "codex" }, provider: "claude" });
  event("w", 30, { ...result, turnCostUsd: 4 });
  event("w", 31, { kind: "rolled-back", to: 5 });
  event("w", 40, { ...result, turnCostUsd: 8 });
  event("w", 41, { kind: "provider-switched", from: { provider: "claude" }, provider: "codex" });
  const report = efficiency(db);
  expect(report.claude.workers).toMatchObject({ results: 3, directListUsd: 13 });
  expect(report.codex.workers).toMatchObject({ results: 1, directListUsd: 2 });
});
