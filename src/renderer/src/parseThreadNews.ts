// Watch notes are stored as ordinary user text. Only fold complete notes from
// main/watches.ts, leaving edits and unrecognized formats visible as written.
import { watchNoteLines } from "@shared/watchNote";

export interface ThreadUpdate {
  id: string;
  title: string;
  project?: string;
  status: string;
  /** Includes details omitted from the row, such as the final reply and settlement. */
  body: string;
  request?: string;
  pr?: string;
}

function parseLine(line: string): ThreadUpdate | null {
  const match = /^- (?:In "(.+?)", thread )?"(.+?)" \(([^()\s]+)\)(?= (?:finished|failed|was stopped|is waiting)|: its PR)(.*)$/.exec(line);
  if (!match) return null;
  const [, project, title, id, body] = match;
  const linked = /(?<=[".]) Linked PRs: (.+)\.$/.exec(body);
  const event = linked ? body.slice(0, linked.index) : body;
  const thread = { project, title, id, body, pr: linked?.[1] };
  const approval = /^ is waiting for approval \S+ to use (.+)$/.exec(event);
  if (approval) return { ...thread, status: "Needs approval", request: approval[1] };
  const question = /^ is waiting for an answer to its question \S+: "(.+)"$/.exec(event);
  if (question) return { ...thread, status: "Needs answer", request: question[1] };
  const status = /^: its PR (\S+ at \S+) — ((?:CI rollup|Review decision) .+)\.$/.exec(event);
  if (status) return { ...thread, pr: status[1], status: status[2] };
  const pr = /^: its PR (.+) (was merged|was closed|now conflicts with its base branch)\.$/.exec(event);
  if (pr) return { ...thread, pr: pr[1], status: pr[2] === "was merged" ? "Merged" : pr[2] === "was closed" ? "Closed" : "Conflicts" };

  const action = event.replace(/ It has been settled since\.$/, "");
  if (/^ finished its turn\.( It ended with: ".*")?$/.test(action)) return { ...thread, status: "Finished" };
  if (/^ failed(\.|: ".*")$/.test(action)) return { ...thread, status: "Failed" };
  if (action === " was stopped partway through its turn.") return { ...thread, status: "Stopped" };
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
  const routine = new Map<string, UpdateRowData>();
  for (const update of updates) {
    if (update.request || update.status === "Failed" || update.status === "Conflicts") {
      urgent.push({ ...update, count: 1 });
      continue;
    }
    const key = JSON.stringify([update.id, update.body]);
    const row = routine.get(key);
    if (row) row.count++;
    else routine.set(key, { ...update, count: 1 });
  }
  const rows = [...routine.values()];
  return { urgent, visible: [...urgent, ...rows.slice(0, 3)], rest: rows.slice(3) };
}
