import { watchNoteLines } from "@shared/watchNote";
import { parseWatchLine, type WorkerUpdate } from "@shared/watchUpdate";

export type ThreadUpdate = (WorkerUpdate & { goal?: false }) | (Omit<WorkerUpdate, "id"> & {
  goal: true;
  goalId?: string;
  id?: never;
});

function parseLine(line: string): ThreadUpdate | null {
  const goal = parseWatchLine(line);
  if (!goal || !("goal" in goal)) return goal;
  const { state, jobs } = goal;
  const entries = jobs.split(", ");
  const summary = entries.includes("waiting for approval") ? ["Waiting for approval"] : [];
  for (const outcome of ["blocked", "decision", "review", "verified"]) {
    const ids = entries.filter(job => job.endsWith(" " + outcome)).map(job => "#" + job.split(" ")[0]);
    if (!ids.length) continue;
    const label = outcome === "decision" ? "need a decision" : outcome === "review" ? "for review" : outcome;
    summary.push(ids.length > 4 ? `${ids.length} ${label}` : `${ids.join(", ")} ${outcome === "decision" && ids.length === 1 ? "needs a decision" : label}`);
  }
  return {
    goal: true, goalId: goal.id, body: line, status: "Goal " + state,
    title: summary.join(" · "),
    warning: state !== "active" || /approval|blocked|decision/.test(jobs),
  };
}

export function parseThreadNews(text: string): ThreadUpdate[] | null {
  const lines = watchNoteLines(text);
  if (!lines) return null;
  const updates: ThreadUpdate[] = [];
  for (const line of lines) {
    const update = parseLine(line);
    if (!update) return null;
    updates.push(update);
  }
  return updates;
}

export type UpdateRowData = ThreadUpdate & { count: number };

/** Keep every urgent event and count matching routine outcomes before limiting the preview. */
export function groupThreadUpdates(updates: ThreadUpdate[]) {
  const urgent: UpdateRowData[] = [];
  const rows: UpdateRowData[] = [];
  // A different outcome on the same thread breaks a run, even if the old status returns.
  const latest = new Map<string, UpdateRowData>();
  // Keep CI and review transitions in order. Promoting just the failing
  // row would make passing → failing look identical to failing → passing.
  const subject = (u: ThreadUpdate) => u.rollup && JSON.stringify([u.id, u.rollup.ref, u.rollup.kind]);
  const priority = new Set(updates.filter(u => u.warning && u.rollup).map(subject));
  // Each goal line is a complete snapshot. Showing older ones next to it
  // would make resolved blockers look current. Keep the history in Details.
  const legacyGoals = updates.filter(update => update.goal && !update.goalId);
  for (const update of updates) {
    if (update.goal) {
      if (update.goalId || update === legacyGoals.at(-1)) {
        (update.warning ? urgent : rows).unshift({ ...update, count: update.goalId ? 1 : legacyGoals.length });
      }
      continue;
    }
    if (update.warning || update.request || (update.rollup && priority.has(subject(update)))) {
      latest.delete(update.id);
      urgent.push({ ...update, count: 1 });
      continue;
    }
    const previous = latest.get(update.id);
    if (previous?.body === update.body) {
      previous.count++;
    } else {
      const row = { ...update, count: 1 };
      latest.set(update.id, row);
      rows.push(row);
    }
  }
  return { urgent, visible: [...urgent, ...rows.slice(0, 3)], rest: rows.slice(3) };
}
