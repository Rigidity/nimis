import { expect, it } from "vitest";
import { PR_PROBLEMS, prProblemsChoice, prProblemsPatch } from "./prProblems";

it("offers all four combinations of fixing conflicts and telling threads, and shows the one that's set", () => {
  for (const resolveConflicts of [true, false]) for (const notifyPrActivity of [true, false]) {
    expect(prProblemsPatch(prProblemsChoice({ resolveConflicts, notifyPrActivity }))).toEqual({ resolveConflicts, notifyPrActivity });
  }
  const label = (resolveConflicts: boolean, notifyPrActivity: boolean) =>
    PR_PROBLEMS.find((o) => o.value === prProblemsChoice({ resolveConflicts, notifyPrActivity }))!.label;
  expect([label(true, true), label(true, false), label(false, true), label(false, false)])
    .toEqual(["Fix conflicts and tell threads", "Fix conflicts only", "Tell threads only", "Neither"]);
});
