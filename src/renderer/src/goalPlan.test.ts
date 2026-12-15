import { describe, expect, it } from "vitest";
import type { AssistantGoal } from "@shared/goals";
import { afterText, decisionText, formatTask, parseTasks, taskLine, taskOwner } from "./goalPlan";

describe("goal plan form", () => {
  it("reads prerequisites only from an after prefix and writes them back the same way", () => {
    expect(parseTasks(["Docs", "Tests"])).toEqual({ tasks: ["Docs", "Tests"] });
    const plan = parseTasks(["Docs", "Tests", "After #1, 2: Release notes", "Write after 1: here"]);
    expect(plan).toEqual({ tasks: ["Docs", "Tests", "Release notes", "Write after 1: here"], needs: [[], [], [1, 2], []] });
    expect(plan.tasks.map((t, i) => formatTask(t, plan.needs![i]))).toEqual(["Docs", "Tests", "after 1, 2: Release notes", "Write after 1: here"]);
    // An agent's task text that looks like a prefix survives an edit unchanged.
    expect(formatTask("After 1: write docs", [])).toBe("after none: After 1: write docs");
    expect(parseTasks(["after none: After 1: write docs"])).toEqual({ tasks: ["After 1: write docs"] });
  });

  it("names who acts next and the worker's question", () => {
    const goal = { general: { constraints: "", criteria: "", tasks: ["A", "B"], needs: [[], [1]] },
      jobs: [{ issue: 1, state: "decision", threadId: "t", detail: "Looked around.\nDECISION: Which branch?" }, { issue: 2, state: "waiting" }] } as unknown as AssistantGoal;
    expect(taskOwner(goal, goal.jobs[0])).toBe("You · decision needed");
    expect(taskOwner(goal, goal.jobs[1])).toBe("Waits for task 1");
    expect(decisionText(goal.jobs[0])).toBe("Which branch?");
    expect(taskOwner({ ...goal, jobs: [{ ...goal.jobs[0], state: "verified" }, goal.jobs[1]] }, goal.jobs[1])).toBe("Next free worker");
    const owners = (["claimed", "working", "review", "blocked", "verified", "excluded"] as const).map(state => taskOwner(goal, { issue: 1, state }));
    expect(owners).toEqual(["Worker", "Worker", "You · check the evidence", "You · inspect, retry or verify", "Done", "Excluded"]);
    expect(afterText(goal, 2)).toBe(" · after 1");
    expect(afterText(goal, 1)).toBe("");
    expect(taskLine(goal, goal.jobs[1])).toBe("Waits for task 1");
    expect(taskLine({ ...goal, jobs: [{ ...goal.jobs[0], state: "verified" }, goal.jobs[1]] }, goal.jobs[1])).toBe("Next free worker · after 1");
  });
});
