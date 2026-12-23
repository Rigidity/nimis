// Reading GitHub's GraphQL answers: the parts every query has, and which checks (check runs and commit
// statuses) are current, still running, or failed.

import type { FailedCheck, ReviewState } from "@shared/types";

/** An object in a GraphQL answer. */
export type Node = Record<string, unknown>;

/** Check run conclusions GitHub counts as a failure in the rollup. */
const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** How much of what a failed check said is kept. */
const SUMMARY_MAX = 300;

export const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
export const nodesOf = (v: unknown): Node[] => {
  const nodes = (v as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(nodes) ? nodes.filter((n): n is Node => !!n && typeof n === "object") : [];
};

export const REVIEW_STATE: Record<string, ReviewState> = { APPROVED: "approved", CHANGES_REQUESTED: "changes-requested", REVIEW_REQUIRED: "review-required" };

/** What to ask of a check run and of a commit status, for currentChecks, failedCheck and isRunning to go by. */
export const CHECK_FIELDS = {
  run: "databaseId name status conclusion title summary detailsUrl checkSuite { databaseId app { slug } workflowRun { event workflow { databaseId } } }",
  status: "context state description targetUrl createdAt",
};

/** A query about one PR, with the repository's name only ever in variables. */
export function pullQuery(repo: string, number: number, fields: string, repositoryFields = ""): { query: string; variables: Record<string, string> } {
  const [owner, name] = repo.split("/");
  if (!Number.isSafeInteger(number)) throw new Error(`Not a PR number: ${number}`);
  return {
    query: `query($owner: String!, $name: String!) { rateLimit { remaining resetAt } repository(owner: $owner, name: $name) { ${repositoryFields} pullRequest(number: ${number}) { ${fields} } } }`,
    variables: { owner, name },
  };
}

/** The checks on a PR's latest commit, from `commits(last: 1) { … contexts }`. */
export const checkContexts = (pr: Node) => ((nodesOf(pr.commits)[0]?.commit as Node | null | undefined)?.statusCheckRollup as Node | null | undefined)?.contexts;

/** Whether a PR is set to merge by itself, from `isInMergeQueue` and `autoMergeRequest`. */
export const autoOf = (pr: Node) => (pr.isInMergeQueue === true ? ("queued" as const) : pr.autoMergeRequest ? ("auto-merge" as const) : null);

/** gh's output as JSON. */
export function parseJson<T>(output: string): T {
  try {
    return JSON.parse(output) as T;
  } catch {
    throw new Error("gh didn't answer with JSON.");
  }
}

/** What GitHub said is left of the rate limit, from an answer's `rateLimit { remaining resetAt }`. */
export function rateLimitOf(limit: { remaining?: unknown; resetAt?: unknown } | null | undefined): { remaining: number; resetAt: number } | undefined {
  const resetAt = typeof limit?.resetAt === "string" ? Date.parse(limit.resetAt) : NaN;
  return typeof limit?.remaining === "number" && Number.isFinite(resetAt) ? { remaining: limit.remaining, resetAt } : undefined;
}

/** A failed check run or commit status, or null for one that didn't fail. */
export function failedCheck(node: Node): FailedCheck | null {
  let check: FailedCheck | null = null;
  if (node.__typename === "CheckRun" && FAILED_CONCLUSIONS.has(String(node.conclusion))) {
    const said = [text(node.title), text(node.summary)].filter(Boolean).join(": ");
    check = { name: text(node.name) ?? "check", url: text(node.detailsUrl), summary: said || null };
  } else if (node.__typename === "StatusContext" && (node.state === "FAILURE" || node.state === "ERROR")) {
    check = { name: text(node.context) ?? "status", url: text(node.targetUrl), summary: text(node.description) };
  }
  if (check?.summary && check.summary.length > SUMMARY_MAX) check.summary = `${check.summary.slice(0, SUMMARY_MAX - 1).trimEnd()}…`;
  return check;
}

/** Whether a check run or commit status finished without failing. */
export const isPassed = (node: Node): boolean =>
  node.__typename === "StatusContext" ? node.state === "SUCCESS" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(node.conclusion));

/**
 * Whether a check run or commit status is still working. One waiting on something that may never come
 * (a deployment's approval, a required status nothing has reported) isn't, so failures around it are told.
 */
export function isRunning(node: Node): boolean {
  // PENDING is a job held by a concurrency group, which will run; WAITING waits on someone's approval.
  if (node.__typename === "CheckRun") return node.status === "QUEUED" || node.status === "IN_PROGRESS" || node.status === "REQUESTED" || node.status === "PENDING";
  return node.__typename === "StatusContext" && node.state === "PENDING";
}

/**
 * What makes two entries the same check (a check run's name within its app, workflow and event, as
 * `gh pr checks` groups them), which run each is from, and which is newer. Null if GitHub didn't say
 * enough to tell, so that check is kept.
 */
function checkVersion(node: Node): { key: string; run: number; order: number } | null {
  if (node.__typename === "StatusContext") {
    const order = Date.parse(String(node.createdAt));
    return Number.isFinite(order) ? { key: JSON.stringify(["status", node.context]), run: order, order } : null;
  }
  const suite = node.checkSuite as { databaseId?: unknown; app?: { slug?: unknown } | null; workflowRun?: { event?: unknown; workflow?: { databaseId?: unknown } | null } | null } | null | undefined;
  const app = suite?.app?.slug;
  const workflow = suite?.workflowRun?.workflow?.databaseId;
  // Without its workflow, an Actions job could be mistaken for another workflow's job of the same name.
  if (typeof node.databaseId !== "number" || typeof suite?.databaseId !== "number" || !app || (app === "github-actions" && !workflow)) return null;
  // Each workflow run has its own suite. Suites of runs created together can be numbered out of order,
  // and re-running one keeps its number, so the check runs' own numbers say which is newer.
  return { key: JSON.stringify([app, workflow, suite.workflowRun?.event, node.name]), run: suite.databaseId, order: node.databaseId };
}

/** The checks without those a newer run of the same check replaced, which GitHub still lists and counts. */
export function currentChecks(nodes: Node[]): Node[] {
  const versions = nodes.map(checkVersion);
  const newest = new Map<string, { run: number; order: number }>();
  for (const v of versions) if (v && v.order > (newest.get(v.key)?.order ?? -1)) newest.set(v.key, v);
  // By run, so jobs that share a name within the newest one all count.
  return nodes.filter((_, i) => !versions[i] || versions[i].run === newest.get(versions[i].key)?.run);
}
