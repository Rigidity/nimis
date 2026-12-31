/** `github` is a line about something other than a thread: checks one asked about or, in history, an update from GitHub. */
export type WatchDisplay = WorkerUpdate | { github: string; warning: boolean };

/** Whether a line is one of the updates from GitHub that older versions sent the assistant by themselves. */
export const isGithubUpdate = (line: string) => /^GitHub(?: [\w.-]+\/[\w.-]+)?: /.test(line);

// The queue and timeline must agree on which rows are generated reports.
export interface WorkerUpdate {
  id: string;
  /** Scope of a delivered report. Null for the whole worker, absent in older history. */
  targetPr?: string | null;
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
  approvalId?: string;
  error?: string;
  pr?: string;
}

/** A historical goal report line (goals were removed; old timelines still show them). */
function goalSnapshot(line: string) {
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
  const label = /(?:"\d+" )?(?:[\w.-]+(?:\/[\w.-]+)?#\d+|\[[\w.-]+\/[\w.-]+#\d+\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\))(?=, |$)/y;
  for (let i = 0; i < 3; i++) {
    if (!label.test(list)) return false;
    if (label.lastIndex === list.length) return true;
    label.lastIndex += 2;
  }
  return /^plus \d+ more$/.test(list.slice(label.lastIndex));
}

function workerUpdate(line: string): WorkerUpdate | null {
  // New lines use JSON strings. Older writers left embedded quotes raw.
  // Parse only the structure outside quoted fields, never the fields themselves.
  const current = line.startsWith("- Thread ");
  // Legacy titles were not escaped. Never infer which ID was intended
  // when the original text contains more than one possible boundary.
  if (!current && line.match(/" \([^()\s]+\)/g)?.length !== 1) return null;
  const fields: string[] = [];
  const quoted = current ? /"(?:[^"\\]|\\.)*"/g : /"[^"]*"/g;
  let structure: string;
  try {
    structure = line.replace(quoted, value => {
      fields.push(current ? JSON.parse(value) : value.slice(1, -1));
      return `"${fields.length - 1}"`;
    });
  } catch {
    return null;
  }
  const who = current
    ? /^- Thread "(\d+)"(?: in "(\d+)")? \(([^()"\s]+)\)(.*)$/.exec(structure)
    : /^- (?:In "(\d+)", thread )?"(\d+)" \(([^()"\s]+)\)(.*)$/.exec(structure);
  if (!who) return null;
  const [, first, second, id, body] = who;
  const title = fields[Number(current ? first : second)];
  const projectIndex = current ? second : first;
  const project = projectIndex === undefined ? undefined : fields[Number(projectIndex)];
  const restore = (s: string) => s.replace(/"(\d+)"/g, (_, index) => `"${fields[index]}"`);
  const linked = /(?<=[".]) Linked PRs: (.+)\.$/.exec(body);
  if (linked && !validPrList(linked[1])) return null;
  const event = linked ? body.slice(0, linked.index) : body;
  const thread = { id, title, project, body: restore(body), pr: linked ? restore(linked[1]) : undefined };
  const approval = /^ is waiting for approval (\S+) to use ([\w.-]+(?: · [\w.-]+(?: [\w.-]+)*)*(?:\.|: "\d+"))$/.exec(event);
  if (approval) return { ...thread, status: "Needs approval", approvalId: approval[1], request: restore(approval[2]) };
  const question = /^ (?:asks|is waiting for an answer to its question) (\S+): "(\d+)"$/.exec(event);
  if (question) {
    const request = fields[Number(question[2])];
    return request ? { ...thread, status: "Needs answer", approvalId: question[1], request } : null;
  }
  const status = /^: its PR (\S+) at (\S+) — (.+)\.$/.exec(body);
  if (status) {
    const [, ref, head, detail] = status;
    const ci = /^CI rollup (passing|failing|success|failure|cancelled)(?: \((?:\d+ failed|incomplete details)\))?$/.test(detail);
    if (!ci && !/^Review decision (approved|changes-requested|review-required|none), \d+ unresolved$/.test(detail)) return null;
    return {
      ...thread, status: detail,
      rollup: { ref, head, kind: ci ? "ci" : "review" },
      warning: /CI rollup (fail|cancelled)|changes-requested|[1-9]\d* (unresolved|failed)/.test(detail),
    };
  }
  const pr = /^: its PR (.+) (was merged|was closed|needs follow-up|now conflicts with its base branch)\.$/.exec(event);
  if (pr && validPrList(pr[1])) return { ...thread, pr: restore(pr[1]), warning: pr[2] === "needs follow-up" || pr[2] === "now conflicts with its base branch", status: pr[2] === "needs follow-up" ? "Needs follow-up" : pr[2] === "was merged" ? "Merged" : pr[2] === "was closed" ? "Closed" : "Conflicts" };

  const action = event.replace(/ (?:Settled|It has been settled since)\.$/, "").replace(/ A background command is still running\.$/, "");
  if (/^ finished(?:\.|: "\d+"(?: Read the full report with get_thread\.)?)$/.test(action)) return { ...thread, status: "Finished", routine: true };
  if (/^ finished its turn\.( It ended with: "\d+")?$/.test(action)) return { ...thread, status: "Finished" };
  const failure = /^ failed(?:\.|: "(\d+)")$/.exec(action);
  if (failure) return { ...thread, status: "Failed", warning: true, error: fields[Number(failure[1])] };
  if (action === " stopped.") return { ...thread, status: "Stopped", routine: true };
  if (action === " was stopped partway through its turn.") return { ...thread, status: "Stopped" };
  return null;
}
