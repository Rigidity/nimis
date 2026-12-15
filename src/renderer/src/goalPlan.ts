import { heldBy, prerequisites, type AssistantGoal, type GoalJob } from "@shared/goals";

// The form writes prerequisites as "after 1, 2: task". Only this trusted form parses it; agents send structured needs.
// "after none:" keeps a task whose own text starts like a prefix intact through an edit.
const AFTER = /^after\s+(none|#?\d+(?:\s*,\s*#?\d+)*)\s*:\s*(.+)$/i;

export function parseTasks(lines: string[]) {
  const parsed = lines.map(line => {
    const match = AFTER.exec(line);
    if (!match) return { task: line, needs: [] };
    const needs = match[1].toLowerCase() === "none" ? [] : match[1].split(",").map(n => Number(n.trim().replace("#", "")));
    return { task: match[2].trim(), needs };
  });
  const tasks = parsed.map(p => p.task);
  return parsed.some(p => p.needs.length) ? { tasks, needs: parsed.map(p => p.needs) } : { tasks };
}

export function formatTask(task: string, needs: number[] | undefined) {
  return needs?.length ? `after ${needs.join(", ")}: ${task}` : AFTER.test(task) ? `after none: ${task}` : task;
}

/** Who has to act on a task next. Fixed wording, never worker text. */
export function taskOwner(goal: AssistantGoal, job: GoalJob): string {
  switch (job.state) {
    case "waiting": {
      const held = heldBy(goal, job.issue);
      return held.length ? `Waits for task ${held.join(", ")}` : "Next free worker";
    }
    case "claimed": case "working": return "Worker";
    case "decision": return "You · decision needed";
    case "review": return "You · check the evidence";
    case "blocked": return "You · inspect, retry or verify";
    case "verified": return "Done";
    case "excluded": return "Excluded";
  }
}

/** The owner line under a task. A held task already names what it waits for. */
export function taskLine(goal: AssistantGoal, job: GoalJob) {
  return taskOwner(goal, job) + (job.state === "waiting" && heldBy(goal, job.issue).length ? "" : afterText(goal, job.issue));
}

/** " · after 1, 2" for a task with prerequisites. */
export function afterText(goal: Pick<AssistantGoal, "general">, issue: number) {
  const needs = prerequisites(goal, issue);
  return needs.length ? ` · after ${needs.join(", ")}` : "";
}

/** The worker's question, from the last line of its reply. */
export function decisionText(job: GoalJob) {
  const last = job.detail?.trim().split("\n").at(-1) ?? "";
  return last.replace(/^DECISION:\s*/, "") || "See the worker's reply.";
}
