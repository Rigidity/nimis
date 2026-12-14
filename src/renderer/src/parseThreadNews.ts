// Watch notes are stored as ordinary user text. Only fold complete notes from
// main/watches.ts, leaving edits and unrecognized formats visible as written.
import { goalSnapshot, watchNoteLines } from "@shared/watchNote";

export type ThreadUpdate = ({ goal: true; goalId?: string; id?: never } | { goal?: false; id: string }) & {
  warning?: boolean;
  title: string;
  project?: string;
  status: string;
  /** Includes details omitted from the row, such as the final reply and settlement. */
  body: string;
  request?: string;
  error?: string;
  pr?: string;
};

function parseLine(line: string): ThreadUpdate | null {
  const legacy = /^- Assistant goal: (active|paused|exhausted)((?:, waiting for approval)?(?:, \d+ (?:decision|review|blocked|verified))*)\. Inspect get_goal for current details\. Report only, no authorization to act or ship\.$/.exec(line);
  const goal = goalSnapshot(line.slice(2)) ?? (legacy && { id: undefined, state: legacy[1], jobs: legacy[2] });
  if (goal) {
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
  const match = /^- (?:In "(.+?)", thread )?"(.+?)" \(([^()\s]+)\)(?= (?:finished|failed|stopped|was stopped|asks|is waiting)|: its PR)(.*)$/.exec(line);
  if (!match) return null;
  const [, project, title, id, body] = match;
  const linked = /(?<=[".]) Linked PRs: (.+)\.$/.exec(body);
  const event = linked ? body.slice(0, linked.index) : body;
  const thread = { project, title, id, body, pr: linked?.[1] };
  const approval = /^ is waiting for approval \S+ to use (.+)$/.exec(event);
  if (approval) return { ...thread, status: "Needs approval", request: approval[1] };
  const question = /^ (?:asks|is waiting for an answer to its question) \S+: "(.+)"$/.exec(event);
  if (question) return { ...thread, status: "Needs answer", request: question[1] };
  const status = /^: its PR (\S+ at \S+) — ((?:CI rollup|Review decision) .+)\.$/.exec(event);
  if (status) return {
    ...thread, pr: status[1], status: status[2],
    warning: /CI rollup failing|changes-requested|[1-9]\d* unresolved/.test(status[2]),
  };
  const pr = /^: its PR (.+) (was merged|was closed|now conflicts with its base branch)\.$/.exec(event);
  if (pr) return { ...thread, pr: pr[1], warning: pr[2] === "now conflicts with its base branch", status: pr[2] === "was merged" ? "Merged" : pr[2] === "was closed" ? "Closed" : "Conflicts" };

  const action = event.replace(/ (?:Settled|It has been settled since)\.$/, "");
  if (/^ finished(?:\.|: ".*")$/.test(action) || /^ finished its turn\.( It ended with: ".*")?$/.test(action)) return { ...thread, status: "Finished" };
  const failure = /^ failed(?:\.|: "(.*)")$/.exec(action);
  if (failure) return { ...thread, status: "Failed", warning: true, error: failure[1] };
  if (action === " stopped." || action === " was stopped partway through its turn.") return { ...thread, status: "Stopped" };
  return null;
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
    if (update.warning || update.request) {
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
