import { expect, it } from "vitest";
import { PR_PROBLEMS, prProblemsChoice, prProblemsPatch } from "./prProblems";

it("offers all four combinations of fixing conflicts and telling threads, and shows the one that's set", () => {
  for (const resolveConflicts of [true, false]) for (const notifyPrActivity of [true, false]) {
    expect(prProblemsPatch(prProblemsChoice({ resolveConflicts, notifyPrActivity }))).toEqual({ resolveConflicts, notifyPrActivity });
  }
  expect(new Set(PR_PROBLEMS.map((o) => o.value)).size).toBe(4);
});
