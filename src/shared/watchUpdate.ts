// The queue and timeline must agree on which rows are generated reports.
export interface WorkerUpdate {
  id: string;
  warning?: boolean;
  /** Eligible for exact repeat suppression while queued. */
  routine?: boolean;
  rollup?: { ref: string; head: string; kind: "ci" | "review" };
  title: string;
  project?: string;
  status: string;
  /** Includes details omitted from the row, such as the final reply and settlement. */
  body: string;
  request?: string;
  error?: string;
  pr?: string;
}

export function goalSnapshot(line: string) {
  const match = /^Goal ([\w-]+): (active|paused|exhausted)((?:, waiting for approval)?(?:, \d+ (?:decision|review|blocked|verified))*)$/.exec(line);
  if (match) return { id: match[1], state: match[2], jobs: match[3] };
}

export function parseWatchLine(line: string) {
  const legacy = /^- Assistant goal: (active|paused|exhausted)((?:, waiting for approval)?(?:, \d+ (?:decision|review|blocked|verified))*)\. Inspect get_goal for current details\. Report only, no authorization to act or ship\.$/.exec(line);
  const goal = goalSnapshot(line.slice(2)) ?? (legacy && { id: undefined, state: legacy[1], jobs: legacy[2] });
  if (goal) return { goal: true as const, ...goal };
  return workerUpdate(line);
}

// Match the bounded list written by watchLine, including optional quoted
// titles, rather than swallowing prose appended to a saved queue entry.
function validPrList(list: string): boolean {
  const label = /(?:"[^\n]{1,160}?" )?(?:[\w.-]+(?:\/[\w.-]+)?#\d+|\[[\w.-]+\/[\w.-]+#\d+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\))(?=, |$)/y;
  for (let i = 0; i < 3; i++) {
    if (!label.test(list)) return false;
    if (label.lastIndex === list.length) return true;
    label.lastIndex += 2;
  }
  return /^plus \d+ more$/.test(list.slice(label.lastIndex));
}

function workerUpdate(line: string): WorkerUpdate | null {
  // Titles and excerpts are quoted without escaping. Only an ID followed
  // by an event can be the boundary. Keep ambiguous reports in full.
  let update: WorkerUpdate | null = null;
  for (const boundary of line.matchAll(/" \(([^()\s]+)\)/g)) {
    const body = line.slice(boundary.index + boundary[0].length);
    const event = workerEvent(body);
    if (!event) continue;
    if (update) return null;
    const who = /^- (?:In "(.+?)", thread )?"(.+)$/.exec(line.slice(0, boundary.index));
    if (!who) return null;
    update = { ...event, project: who[1], title: who[2], id: boundary[1] };
  }
  return update;
}

function workerEvent(body: string): Omit<WorkerUpdate, "project" | "title" | "id"> | null {
  const linked = /(?<=[".]) Linked PRs: (.+)\.$/.exec(body);
  if (linked && !validPrList(linked[1])) return null;
  const event = linked ? body.slice(0, linked.index) : body;
  const thread = { body, pr: linked?.[1] };
  const approval = /^ is waiting for approval \S+ to use ([\w.-]+(?: · [\w.-]+(?: [\w.-]+)*)*(?:\.|: ".*"))$/.exec(event);
  if (approval) return { ...thread, status: "Needs approval", request: approval[1] };
  const question = /^ (?:asks|is waiting for an answer to its question) \S+: "(.+)"$/.exec(event);
  if (question) return { ...thread, status: "Needs answer", request: question[1] };
  const status = /^: its PR (\S+) at (\S+) — (.+)\.$/.exec(body);
  if (status) {
    const [, ref, head, detail] = status;
    const ci = /^CI rollup (passing|failing|success|failure)(?: \(\d+ failed\))?$/.test(detail);
    if (!ci && !/^Review decision (approved|changes-requested|review-required|none), \d+ unresolved$/.test(detail)) return null;
    return {
      ...thread, status: detail,
      rollup: { ref, head, kind: ci ? "ci" : "review" },
      warning: /CI rollup fail|changes-requested|[1-9]\d* (unresolved|failed)/.test(detail),
    };
  }
  const pr = /^: its PR (.+) (was merged|was closed|now conflicts with its base branch)\.$/.exec(event);
  if (pr && validPrList(pr[1])) return { ...thread, pr: pr[1], warning: pr[2] === "now conflicts with its base branch", status: pr[2] === "was merged" ? "Merged" : pr[2] === "was closed" ? "Closed" : "Conflicts" };

  const action = event.replace(/ (?:Settled|It has been settled since)\.$/, "");
  if (/^ finished(?:\.|: ".*")$/.test(action)) return { ...thread, status: "Finished", routine: true };
  if (/^ finished its turn\.( It ended with: ".*")?$/.test(action)) return { ...thread, status: "Finished" };
  const failure = /^ failed(?:\.|: "(.*)")$/.exec(action);
  if (failure) return { ...thread, status: "Failed", warning: true, error: failure[1] };
  if (action === " stopped.") return { ...thread, status: "Stopped", routine: true };
  if (action === " was stopped partway through its turn.") return { ...thread, status: "Stopped" };
  return null;
}
