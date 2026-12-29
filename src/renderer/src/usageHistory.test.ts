import { describe, expect, it } from "vitest";
import type { TurnUsage } from "@shared/types";
import { accountHistory, codexDays, dayStart, formatMeasure, summarizeUsage, TOP_THREADS, usageMeasures } from "./usageHistory";

const NOW = new Date(2026, 11, 11, 15, 0).getTime();
const HOUR = 3_600_000;

function turn(patch: Partial<TurnUsage>): TurnUsage {
  return { threadId: "t1", projectId: "p1", threadTitle: "Thread", threadExists: true, projectName: "Project", at: NOW, costUsd: 0.1, shares: {}, provider: "claude", account: "claude", ...patch };
}

describe("usageMeasures", () => {
  it("offers the weekly limits first, then the others, then cost", () => {
    const turns = [turn({ shares: { five_hour: 0.01, seven_day_opus: 0.01 } }), turn({ shares: { seven_day: 0.01 } }), turn({ shares: null })];
    expect(usageMeasures(turns)).toEqual([
      { kind: "share", windowId: "seven_day" },
      { kind: "share", windowId: "seven_day_opus" },
      { kind: "share", windowId: "five_hour" },
      { kind: "cost" },
    ]);
  });

  it("offers only cost before any turn has an estimate, or with an API key", () => {
    expect(usageMeasures([turn({ shares: {} }), turn({ shares: null })])).toEqual([{ kind: "cost" }]);
    expect(usageMeasures([])).toEqual([{ kind: "cost" }]);
  });
});

it("shows one account's turns, or every account's by cost alone", () => {
  const [own, work] = [turn({ shares: { seven_day: 0.01 } }), turn({ shares: { seven_day: 0.02 }, account: "claude:work" })];
  const week = { kind: "share", windowId: "seven_day" };
  expect(accountHistory([own], undefined)).toMatchObject({ turns: [own], measures: [week, { kind: "cost" }] });
  // Shares of two accounts' limits don't add up.
  expect(accountHistory([own, work], undefined)).toEqual({ used: ["claude", "claude:work"], account: undefined, turns: [own, work], limits: true, measures: [{ kind: "cost" }] });
  expect(accountHistory([own, work], "claude:work")).toMatchObject({ account: "claude:work", turns: [work], measures: [week, { kind: "cost" }] });
  // Without estimates, there's no account to pick to see one.
  expect(accountHistory([turn({ shares: null }), turn({ shares: null, account: "claude:work" })], undefined)).toMatchObject({ limits: false });
  // One that has nothing in the range isn't picked.
  expect(accountHistory([own], "claude:work")).toMatchObject({ account: undefined, turns: [own] });
});

describe("summarizeUsage", () => {
  it("adds up each local day of the range, with empty days as zero", () => {
    const turns = [
      turn({ at: dayStart(NOW, 7) + HOUR, costUsd: 5 }), // before the range
      turn({ at: dayStart(NOW, 6), costUsd: 1 }), // the first day's first moment
      turn({ at: dayStart(NOW, 1) - 1, costUsd: 0.5 }), // the last moment of two days ago
      turn({ at: dayStart(NOW) + HOUR, costUsd: 0.25 }),
      turn({ at: NOW, costUsd: 0.25 }),
    ];
    const s = summarizeUsage(turns, { kind: "cost" }, 7, NOW);
    expect(s.days.map((d) => [d.value, d.turns])).toEqual([[1, 1], [0, 0], [0, 0], [0, 0], [0.5, 1], [0, 0], [0.5, 2]]);
    expect(s.days.map((d) => d.start)).toEqual([6, 5, 4, 3, 2, 1, 0].map((n) => dayStart(NOW, n)));
    expect(s.total).toEqual({ value: 2, turns: 4 });
  });

  it("counts only turns with an estimate for the limit, and says how many it left out", () => {
    const turns = [turn({ shares: { seven_day: 0.02 } }), turn({ shares: {} }), turn({ shares: null })];
    const s = summarizeUsage(turns, { kind: "share", windowId: "seven_day" }, 7, NOW);
    expect(s.total).toEqual({ value: 0.02, turns: 1 });
    expect(s.unestimated).toBe(2);
  });

  it("ranks projects and threads by what they used", () => {
    const turns = [
      turn({ threadId: "a", threadTitle: "A", costUsd: 0.5 }),
      turn({ threadId: "b", threadTitle: "B", projectId: "p2", projectName: null, threadExists: false, costUsd: 2 }),
      turn({ threadId: "a", threadTitle: "A", costUsd: 1 }),
    ];
    const s = summarizeUsage(turns, { kind: "cost" }, 7, NOW);
    expect(s.projects.map((p) => [p.projectId, p.name, p.value, p.turns])).toEqual([
      ["p2", null, 2, 1],
      ["p1", "Project", 1.5, 2],
    ]);
    expect(s.threads.map((t) => [t.threadId, t.title, t.exists, t.value])).toEqual([
      ["b", "B", false, 2],
      ["a", "A", true, 1.5],
    ]);
  });

  it(`lists only the top ${TOP_THREADS} threads`, () => {
    const turns = Array.from({ length: TOP_THREADS + 3 }, (_, i) => turn({ threadId: `t${i}`, costUsd: i }));
    const s = summarizeUsage(turns, { kind: "cost" }, 7, NOW);
    expect(s.threads).toHaveLength(TOP_THREADS);
    expect(s.threads[0].threadId).toBe(`t${TOP_THREADS + 2}`);
  });
});

describe("formatMeasure", () => {
  it("shows cost in dollars and shares as estimated percentages", () => {
    expect(formatMeasure(1.234, { kind: "cost" })).toBe("$1.23");
    expect(formatMeasure(0.001, { kind: "cost" })).toBe("<$0.01");
    expect(formatMeasure(0, { kind: "cost" })).toBe("$0.00");
    const share = { kind: "share", windowId: "seven_day" } as const;
    expect(formatMeasure(0.006, share)).toBe("~0.6%");
    expect(formatMeasure(0.234, share)).toBe("~23%");
    expect(formatMeasure(0.0005, share)).toBe("<0.1%");
    expect(formatMeasure(0, share)).toBe("0%");
  });
});

describe("codexDays", () => {
  const sample = { threadId: "t", threadTitle: "Search", projectName: "demo", turnId: "one", input: 20, output: 5, cached: 12, reasoning: 2 };

  it("groups requests by thread and turn within each local day, preserving missing subsets", () => {
    const tokens = [
      { ...sample, at: dayStart(NOW) - 1 },
      { ...sample, at: NOW - HOUR },
      { ...sample, at: NOW, threadId: "other" },
      { ...sample, at: NOW, cached: null },
    ];
    const { rows } = codexDays({ tokens, snapshots: [] }, 2, NOW);
    expect([...rows[0].turns.values()]).toMatchObject([
      { at: NOW, input: 40, output: 10, cached: null, reasoning: 4 },
      { threadId: "other", input: 20, output: 5, cached: 12, reasoning: 2 },
    ]);
    expect(rows[1].turns.size).toBe(1);
    expect(tokens[1].input).toBe(20);
  });
  it("keeps missing days, observed zeroes and resets distinct and never adds snapshots", () => {
    const before = { source: "report" as const, account: "codex" as const, at: NOW - HOUR, windowId: "five_hour", utilization: 0.96, resetsAt: NOW - 1 };
    const after = { source: "report" as const, account: "codex" as const, at: NOW, windowId: "five_hour", utilization: 0, resetsAt: NOW + 5 * HOUR };
    const weekly = { ...after, windowId: "seven_day", utilization: 0.45, resetsAt: null };
    const legacy = { ...weekly, source: "summary" as const, utilization: 0.95 };
    const { rows, windows } = codexDays({
      tokens: [{ ...sample, at: dayStart(NOW, 2) - 1, input: 100, output: 500 }, { ...sample, at: dayStart(NOW, 2) }],
      snapshots: [{ ...before, at: dayStart(NOW, 3), windowId: "old" }, before, after, weekly, legacy],
    }, 3, NOW);
    expect(windows.map((w) => w.key)).toEqual(["five_hour", "seven_day", "summary:seven_day"]);
    expect(rows[0].snapshots.get("summary:seven_day")).toEqual([legacy]);
    expect(rows.map((r) => [r.input, r.output])).toEqual([[0, 0], [0, 0], [20, 5]]);
    expect(rows[0].snapshots.get("five_hour")).toEqual([before, after]);
    expect(rows[0].snapshots.get("seven_day")).toEqual([weekly]);
    expect(rows[1].snapshots.size).toBe(0);
    expect(codexDays({ snapshots: [], tokens: [] }, 7, NOW).windows).toEqual([]);
    // Each account has its own limits.
    const work = { ...weekly, account: "codex:work" as const, utilization: 0.1 };
    const both = codexDays({ tokens: [], snapshots: [weekly, work] }, 1, NOW);
    expect(both.windows.map((w) => [w.key, w.account])).toEqual([["seven_day", "codex"], ["seven_day@codex:work", "codex:work"]]);
    expect(both.rows[0].snapshots.get("seven_day@codex:work")).toEqual([work]);
  });
});
