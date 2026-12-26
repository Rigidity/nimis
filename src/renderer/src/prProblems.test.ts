import { expect, it, vi } from "vitest";
import type { Settings } from "@shared/types";
import { PR_PROBLEMS, prProblemsChoice, prProblemsPatch } from "./prProblems";
import { Autosave, settingGroup } from "./settingsDraft";

it("offers all four combinations of fixing conflicts and telling threads, and shows the one that's set", () => {
  for (const resolveConflicts of [true, false]) for (const notifyPrActivity of [true, false]) {
    expect(prProblemsPatch(prProblemsChoice({ resolveConflicts, notifyPrActivity }))).toEqual({ resolveConflicts, notifyPrActivity });
  }
  const label = (resolveConflicts: boolean, notifyPrActivity: boolean) =>
    PR_PROBLEMS.find((o) => o.value === prProblemsChoice({ resolveConflicts, notifyPrActivity }))!.label;
  expect([label(true, true), label(true, false), label(false, true), label(false, false)])
    .toEqual(["Fix conflicts and tell threads", "Fix conflicts only", "Tell threads only", "Neither"]);
});

it("saves both settings of a choice in one write", async () => {
  const queue = new Autosave<Settings>();
  const write = vi.fn(async (_patch: Partial<Settings>) => {});
  const before = { resolveConflicts: true, notifyPrActivity: false };
  for (const key of ["resolveConflicts", "notifyPrActivity"] as const) queue.edit(before, key, prProblemsPatch("tell")[key], write, settingGroup(key), 0);
  await vi.waitFor(() => expect(queue.get().pending).toBe(false));
  expect(write.mock.calls.map(([patch]) => patch)).toEqual([{ resolveConflicts: false, notifyPrActivity: true }]);
});
