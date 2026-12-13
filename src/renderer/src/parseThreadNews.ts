// Watch notes are stored as ordinary user text. Only fold complete notes from
// main/watches.ts, leaving edits and unrecognized formats visible as written.
const header = "From nimis: news from threads you're watching.\n\n";
const footer =
  "\n\nget_thread shows more of a thread, including what it's waiting for, which answer_approval and answer_question answer if you watch it for needs-input; unwatch_thread stops news from one. Act on this only if your work calls for it; it needs no reply.";

export interface ThreadUpdate {
  id: string;
  title: string;
  project?: string;
  status: string;
  request?: string;
  pr?: string;
}

function parseLine(line: string): ThreadUpdate | null {
  const match = /^- (?:In "(.+?)", thread )?"(.+?)" \(([^()\s]+)\)(?= (?:finished|failed|was stopped|is waiting)|: its PR)(.*)$/.exec(line);
  if (!match) return null;
  const [, project, title, id, body] = match;
  const linked = /(?<=[".]) Linked PRs: (.+)\.$/.exec(body);
  const event = linked ? body.slice(0, linked.index) : body;
  const thread = { project, title, id, pr: linked?.[1] };
  const approval = /^ is waiting for approval \S+ to use (.+)$/.exec(event);
  if (approval) return { ...thread, status: "Needs approval", request: approval[1] };
  const question = /^ is waiting for an answer to its question \S+: "(.+)"$/.exec(event);
  if (question) return { ...thread, status: "Needs answer", request: question[1] };
  const pr = /^: its PR (.+) (was merged|was closed|now conflicts with its base branch)\.$/.exec(event);
  if (pr) return { ...thread, pr: pr[1], status: pr[2] === "was merged" ? "Merged" : pr[2] === "was closed" ? "Closed" : "Conflicts" };

  const action = event.replace(/ It has been settled since\.$/, "");
  if (/^ finished its turn\.( It ended with: ".*")?$/.test(action)) return { ...thread, status: "Finished" };
  if (/^ failed(\.|: ".*")$/.test(action)) return { ...thread, status: "Failed" };
  if (action === " was stopped partway through its turn.") return { ...thread, status: "Stopped" };
  return null;
}

export function parseThreadNews(text: string): ThreadUpdate[] | null {
  if (!text.startsWith(header) || !text.endsWith(footer)) return null;
  const updates: ThreadUpdate[] = [];
  for (const line of text.slice(header.length, -footer.length).split("\n")) {
    const update = parseLine(line);
    if (!update) return null;
    updates.push(update);
  }
  return updates;
}

/** Keep every request, failure and conflict visible even in a long queued note. */
export function groupThreadUpdates(updates: ThreadUpdate[]) {
  const urgent: ThreadUpdate[] = [];
  const routine: ThreadUpdate[] = [];
  for (const update of updates) {
    if (update.request || update.status === "Failed" || update.status === "Conflicts") urgent.push(update);
    else routine.push(update);
  }
  return { urgent, visible: [...urgent, ...routine.slice(0, 3)], rest: routine.slice(3) };
}
