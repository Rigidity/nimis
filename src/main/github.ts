// What nimis asks GitHub about the issues and PRs linked to threads: their state, title and kind, and
// the PRs opened from a thread's branch. The backend takes a GitHub (like it takes a Titler); GhCli
// asks through the user's own `gh`, and the sandbox and tests use a fake.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { BranchPr, ChecksState, FailedCheck, GitHubState, PrStatus, ReviewState } from "@shared/types";
import { MAX_REVIEW_IMAGE, reviewContent, reviewPair, TOO_LARGE, type ReviewSide } from "./reviewContent";
import { findCommand } from "./commands";
import type { Issue, IssuePage } from "@shared/issues";
import { buildIssueQuery, buildIssuesQuery, type IssuesQuery, parseIssue, parseIssues } from "./githubIssues";
import { githubFields } from "./links";

export interface GitHubItem {
  kind: "github-issue" | "github-pr";
  number: number;
  title: string;
  state: GitHubState;
  /** A PR's checks and reviews: set while it's open or a draft, null once it's merged or closed, left out for an issue. */
  pr?: PrStatus | null;
}

/** What's left of the gh user's GraphQL rate limit, and when it resets (ms since the epoch). */
export interface Quota {
  remaining: number;
  resetAt: number;
}

/** What to ask about one repository ("owner/repo"). */
export interface GitHubQuery {
  repo: string;
  /** Issues and PRs by number (GitHub numbers them together). */
  numbers: number[];
  /** Branches whose PRs to find. */
  heads: string[];
  /** Commits whose checks to read, as git names them: "refs/heads/main" or a SHA. */
  commits?: string[];
}

/** A commit's checks, without runs a newer one replaced. */
export interface CommitChecks {
  /** Only when this commit uniquely identifies an open PR head in this repository. */
  pull?: number;
  oid: string;
  checks: ChecksState | null;
  /** The names of the checks that failed, and of those that were cancelled, which GitHub counts as failed too. */
  failed: string[];
  cancelled: string[];
  running: number;
  /** Set when GitHub lists more checks than were read. */
  more?: true;
  uncertain?: true;
}

export interface GitHubAnswer {
  /** How much of the gh user's GraphQL rate limit is left, and when it resets (ms since the epoch), if GitHub said. */
  rateLimit?: { remaining: number; resetAt: number };
  /** By number; a number GitHub doesn't know is left out. */
  items: Record<number, GitHubItem>;
  /**
   * The numbers GitHub said it has no issue or PR for (a NOT_FOUND error). One left out of `items`
   * for another reason (a timeout on its checks, say) isn't here.
   */
  missing?: number[];
  /** The PRs opened from each branch in `heads`, newest first: only ones from the repository itself or the gh user's fork. */
  heads: Record<string, GitHubItem[]>;
  /** By the name asked for: null when there's no such commit, and left out when GitHub failed to read it. */
  commits?: Record<string, CommitChecks | null>;
}

import type { FileChange, ReviewList, ReviewFile } from "@shared/types";
export interface PullReview extends ReviewList {
  read(file: FileChange): Promise<ReviewFile>;
}

export interface GitHub {
  description?(repo: string, number: number, signal: AbortSignal): Promise<{ pull: LivePull; rateLimit?: Quota }>;
  review?(repo:string,number:number):Promise<PullReview>;
  /** Rejects with GitHubUnavailable when gh can't be used at all (not installed, not logged in). */
  query(query: GitHubQuery, cwd: string, signal: AbortSignal): Promise<GitHubAnswer>;
  /**
   * The open PR from `branch` in gh's repository for `cwd`, or null (see Backend.draftCommitPr). With
   * `owner`, only one whose head is in that owner's repository, so a fork's branch isn't taken for another's.
   */
  branchPr?(cwd: string, branch: string, owner: string | null, signal: AbortSignal): Promise<BranchPr | null>;
  /** Opens a PR from `pr.head` and resolves with what gh printed, the new PR's URL last. Rejects with gh's whole complaint. */
  createPr?(cwd: string, pr: NewPr, signal: AbortSignal): Promise<string>;
  /** A page of a repository's issues, and one with its text (see githubIssues.ts). Reject like query. */
  issues?(query: IssuesQuery, signal: AbortSignal): Promise<Omit<IssuePage, "checkedAt"> & { rateLimit?: Quota }>;
  issue?(repo: string, number: number, signal: AbortSignal): Promise<{ issue: Issue; rateLimit?: Quota }>;
}

/** A PR to open from a pushed branch. */
export interface NewPr {
  /** The branch, or "owner:branch" for one in a fork. */
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/** gh can't be used at all, for any repository, until the user does something about it. */
export class GitHubUnavailable extends Error {}

/** Whether GitHub could have an issue or PR with this number (GraphQL numbers are 32-bit). */
export function isIssueNumber(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
}

/** How long a repository GitHub couldn't be asked about is left alone, the first time; it doubles each time after. */
const RETRY_MS = 300_000;
const RETRY_MAX_MS = 3_600_000;

/**
 * Below this many points of the hourly GraphQL rate limit, nimis asks GitHub less often (see
 * GitHubAsker.lowOnQuota): the limit is shared with the user's own gh and their agents' gh calls.
 */
export const LOW_QUOTA = 1000;

/** How long nothing is asked of GitHub after gh turned out to be missing or logged out. */
const UNAVAILABLE_MS = 900_000;

/** The most issue numbers and branches asked about in one gh call. */
const MAX_NUMBERS = 50;
const MAX_HEADS = 20;

/**
 * Asks a GitHub about repositories, a few dozen issues and branches per call, quietly: a repository
 * it couldn't ask about is left alone for a while (5 minutes, doubling to an hour), everything is for
 * 15 minutes when gh can't be used at all, and each of those is logged once when it starts.
 */
export class GitHubAsker {
  private abort = new AbortController();
  /** Repositories it couldn't ask about lately, by lowercase "owner/repo", and until when they're left alone. */
  private retry = new Map<string, { failures: number; until: number }>();
  /** Until when nothing is asked, because gh is missing or logged out; 0 when it was fine last time. */
  private unavailableUntil = 0;
  /** What GitHub last said is left of the rate limit, if it said. */
  private quota: { remaining: number; resetAt: number } | null = null;

  constructor(
    private github: GitHub,
    private now: () => number,
  ) {}

  /**
   * Whether little of the gh user's GraphQL rate limit is left (under LOW_QUOTA points) until it
   * resets, as GitHub last said, so nimis should leave the rest to the user and their agents. The
   * reset time is GitHub's (wall clock), compared with the asker's clock.
   */
  get lowOnQuota(): boolean {
    return this.quota !== null && this.quota.remaining < LOW_QUOTA && this.now() < this.quota.resetAt;
  }

  /** Whether gh can't be used right now, so asking would only fail. */
  get unavailable(): boolean {
    return this.now() < this.unavailableUntil;
  }

  /** What GitHub says about a repository, or null if it couldn't be asked (or was left alone). Never rejects. */
  async ask(repo: string, cwd: string, numbers: number[], heads: string[], commits: string[] = []): Promise<GitHubAnswer | null> {
    const key = repo.toLowerCase();
    const retry = this.retry.get(key);
    if (this.unavailable || this.abort.signal.aborted || (retry && this.now() < retry.until)) return null;
    try {
      const answer: GitHubAnswer = { items: {}, heads: {} };
      const [n, h, c] = [[...numbers], [...heads], [...commits]];
      while (n.length || h.length || c.length) {
        const part = await this.github.query({ repo, numbers: n.splice(0, MAX_NUMBERS), heads: h.splice(0, MAX_HEADS), ...(c.length && { commits: c.splice(0, MAX_HEADS) }) }, cwd, this.abort.signal);
        Object.assign(answer.items, part.items);
        if (part.missing) answer.missing = [...(answer.missing ?? []), ...part.missing];
        Object.assign(answer.heads, part.heads);
        if (part.commits) answer.commits = { ...answer.commits, ...part.commits };
        if (part.rateLimit) this.noteQuota(part.rateLimit);
      }
      this.retry.delete(key);
      this.unavailableUntil = 0;
      return answer;
    } catch (err) {
      if (this.abort.signal.aborted) return null;
      if (err instanceof GitHubUnavailable) {
        if (this.unavailableUntil === 0) console.warn(`[nimis] ${err.message}`);
        this.unavailableUntil = this.now() + UNAVAILABLE_MS;
        return null;
      }
      const failures = (retry?.failures ?? 0) + 1;
      this.retry.set(key, { failures, until: this.now() + Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS) });
      if (failures === 1) console.warn(`[nimis] Couldn't check issues and PRs in ${repo}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * A look the user is waiting for: rejects with the reason instead of going quiet. It asks even while
   * the others are paused for gh, since the user may just have fixed it, but not once the limit is used up.
   */
  async lookUp<T extends { rateLimit?: Quota }>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.quota?.remaining === 0 && this.now() < this.quota.resetAt) {
      throw new Error("API rate limit exceeded.");
    }
    try {
      const answer = await ask(this.abort.signal);
      if (answer.rateLimit) this.noteQuota(answer.rateLimit);
      this.unavailableUntil = 0;
      return answer;
    } catch (err) {
      if (err instanceof GitHubUnavailable) this.unavailableUntil = this.now() + UNAVAILABLE_MS;
      throw err;
    }
  }

  private noteQuota(quota: { remaining: number; resetAt: number }): void {
    const wasLow = this.lowOnQuota;
    this.quota = quota;
    if (this.lowOnQuota && !wasLow) {
      console.warn(`[nimis] Only ${quota.remaining} points of GitHub's GraphQL rate limit are left until ${new Date(quota.resetAt).toLocaleTimeString()}; checking linked PRs less often until then.`);
    }
  }

  /** Cancels calls in progress and asks nothing more; for when nimis quits. */
  stop(): void {
    this.abort.abort();
  }
}

/** How many PRs per branch to look at; a branch rarely has more than one or two. */
const PRS_PER_HEAD = 5;

/** How long one gh call may take. */
const GH_TIMEOUT_MS = 30_000;

/** How many checks, review threads and PRs from its base branch to look at per PR. */
const PER_PR = 100;

/**
 * A PR's CI and review status: whether it conflicts with its base, the review decision, its review threads, and the checks on its latest
 * commit (check runs from GitHub Actions and apps, and commit statuses from older CI).
 */
const CHECK_ROLLUP_FIELDS =
  `statusCheckRollup { state contexts(first: ${PER_PR}) { pageInfo { hasNextPage } nodes { __typename ` +
  `... on CheckRun { databaseId name status conclusion title summary detailsUrl checkSuite { databaseId conclusion app { slug } workflowRun { runNumber event workflow { databaseId } } } } ` +
  `... on StatusContext { context state description targetUrl createdAt } } } } ` +
  `checkSuites(first: ${PER_PR}) { pageInfo { hasNextPage } nodes { status workflowRun { __typename } } }`;
const PR_STATUS_FIELDS =
  `headRefOid headRefName headRepository { nameWithOwner } baseRefName baseRefOid baseRepository { nameWithOwner defaultBranchRef { name } } baseRef { associatedPullRequests(first: ${PER_PR}, states: OPEN) { nodes { number repository { nameWithOwner } } } } mergeable reviewDecision reviewThreads(last: ${PER_PR}) { nodes { isResolved } } ` +
  `commits(last: 1) { nodes { commit { oid ${CHECK_ROLLUP_FIELDS} } } }`;
const ITEM_FIELDS = `__typename ... on Issue { number title state } ... on PullRequest { number title state isDraft ${PR_STATUS_FIELDS} }`;
const PR_FIELDS = `number title state isDraft headRepositoryOwner { login } ${PR_STATUS_FIELDS}`;

/**
 * The GraphQL query for one repository, and its variables. Numbers are written into the query (they're
 * integers); the repository and branch names are passed as variables, so no name can change the query.
 */
export function buildQuery(q: GitHubQuery): { query: string; variables: Record<string, string> } {
  const [owner, name] = q.repo.split("/");
  const variables: Record<string, string> = { owner, name };
  const params = ["$owner: String!", "$name: String!"];
  const fields: string[] = [];
  for (const n of q.numbers) {
    if (!isIssueNumber(n)) throw new Error(`Not an issue number: ${n}`);
    fields.push(`n${n}: issueOrPullRequest(number: ${n}) { ${ITEM_FIELDS} }`);
  }
  q.heads.forEach((head, i) => {
    variables[`h${i}`] = head;
    params.push(`$h${i}: String!`);
    fields.push(`h${i}: pullRequests(headRefName: $h${i}, first: ${PRS_PER_HEAD}, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${PR_FIELDS} } }`);
  });
  q.commits?.forEach((commit, i) => {
    variables[`c${i}`] = commit;
    params.push(`$c${i}: String!`);
    const pulls = commit.startsWith("refs/heads/") ? "" : " associatedPullRequests(first: 2) { nodes { number state headRefOid repository { nameWithOwner } } }";
    fields.push(`c${i}: object(expression: $c${i}) { ... on Commit { oid ${CHECK_ROLLUP_FIELDS}${pulls} } }`);
  });
  // rateLimit costs nothing extra; it says how much of the hourly limit is left (see GitHubAsker.lowOnQuota).
  return { query: `query(${params.join(", ")}) { rateLimit { remaining resetAt } viewer { login } repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, variables };
}

type Node = Record<string, unknown>;

function itemFrom(node: Node | null | undefined): GitHubItem | null {
  if (!node || typeof node.number !== "number") return null;
  const { title, state } = githubFields(node);
  if (title === undefined || state === undefined) return null;
  if (node.__typename !== "PullRequest") return { kind: "github-issue", number: node.number, title, state };
  return { kind: "github-pr", number: node.number, title, state, pr: state === "open" || state === "draft" ? prStatusFrom(node) : null };
}

const ROLLUP_STATE: Record<string, ChecksState> = { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing", PENDING: "pending", EXPECTED: "pending" };
const REVIEW_STATE: Record<string, ReviewState> = { APPROVED: "approved", CHANGES_REQUESTED: "changes-requested", REVIEW_REQUIRED: "review-required" };
/** Check run conclusions GitHub counts as a failure in the rollup. */
const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** How much of what a failed check said is kept. */
const SUMMARY_MAX = 300;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
export const nodesOf = (v: unknown): Node[] => {
  const nodes = (v as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(nodes) ? nodes.filter((n): n is Node => !!n && typeof n === "object") : [];
};

/** A failed check run or commit status, or null for one that didn't fail. */
function failedCheck(node: Node): FailedCheck | null {
  let check: FailedCheck | null = null;
  if (node.__typename === "CheckRun" && FAILED_CONCLUSIONS.has(String(node.conclusion))) {
    const said = [text(node.title), text(node.summary)].filter(Boolean).join(": ");
    check = { ...(node.conclusion === "CANCELLED" && { cancelled: true as const }), name: text(node.name) ?? "check", url: text(node.detailsUrl), summary: said || null };
  } else if (node.__typename === "StatusContext" && (node.state === "FAILURE" || node.state === "ERROR")) {
    check = { name: text(node.context) ?? "status", url: text(node.targetUrl), summary: text(node.description) };
  }
  if (check?.summary && check.summary.length > SUMMARY_MAX) check.summary = `${check.summary.slice(0, SUMMARY_MAX - 1).trimEnd()}…`;
  return check;
}

/**
 * Whether a check run or commit status is still working. One waiting on something that may never come
 * (a deployment's approval, a required status nothing has reported) isn't, so failures around it are told.
 */
function isRunning(node: Node): boolean {
  // PENDING is a job held by a concurrency group, which will run; WAITING waits on someone's approval.
  if (node.__typename === "CheckRun") return node.status === "QUEUED" || node.status === "IN_PROGRESS" || node.status === "REQUESTED" || node.status === "PENDING";
  return node.__typename === "StatusContext" && node.state === "PENDING";
}

/**
 * What makes two entries the same check (a check run's name within its app, workflow and event, as
 * `gh pr checks` groups them), which run each is from, and which is newer. Null if GitHub didn't say
 * enough to tell, so that check is kept.
 */
function checkVersion(node: Node) {
  if (node.__typename === "StatusContext") {
    const order = Date.parse(String(node.createdAt));
    return Number.isFinite(order) ? { key: JSON.stringify(["status", node.context]), run: order, order } : null;
  }
  const suite = node.checkSuite as { databaseId?: unknown; conclusion?: unknown; app?: { slug?: unknown } | null; workflowRun?: { runNumber?: unknown; event?: unknown; workflow?: { databaseId?: unknown } | null } | null } | null | undefined;
  const app = suite?.app?.slug;
  const workflow = suite?.workflowRun?.workflow?.databaseId;
  // Without its workflow, an Actions job could be mistaken for another workflow's job of the same name.
  if (typeof node.databaseId !== "number" || typeof suite?.databaseId !== "number" || !app || (app === "github-actions" && !workflow)) return null;
  // Each workflow run has its own suite. Suites of runs created together can be numbered out of order,
  // and re-running one keeps its number, so the check runs' own numbers say which is newer.
  const event = suite.workflowRun?.event;
  const number = suite.workflowRun?.runNumber;
  const actions = app === "github-actions" && typeof event === "string" && event && typeof number === "number"
    ? { workflow: JSON.stringify([workflow, event]), number, conclusion: suite.conclusion } : undefined;
  return { key: JSON.stringify([app, workflow, event, node.name]), run: suite.databaseId, order: node.databaseId, actions };
}

const matrixVariable = /\$\{\{\s*matrix\.[\w.-]+\s*\}\}/;

function matchesMatrix(parts: string[], candidate: string): boolean {
  if (!candidate.startsWith(parts[0])) return false;
  let end = parts[0].length;
  for (const part of parts.slice(1)) {
    const value = /^[\w.-]+/.exec(candidate.slice(end))?.[0];
    if (!value || !candidate.startsWith(part, end + value.length)) return false;
    end += value.length + part.length;
  }
  return end === candidate.length;
}

// Cancellation before matrix expansion leaves the literal template in the rollup. Only discard
// it when one later successful run supplies multiple new variants absent from the cancelled suite.
function replacedMatrix(nodes: Node[], versions: ReturnType<typeof checkVersion>[], i: number): boolean {
  const old = versions[i];
  const name = nodes[i].name;
  if (old?.actions?.conclusion !== "CANCELLED" || nodes[i].conclusion !== "CANCELLED" || typeof name !== "string") return false;
  const parts = name.split(matrixVariable);
  if (parts.length < 2 || !parts[0].trim()) return false;
  const existing = new Set(nodes.filter((_, j) => versions[j]?.run === old.run).map(c => c.name));
  // A more specific template (e.g. fixed Linux target, variable Node version) owns its variants.
  const siblings = [...existing].filter((n): n is string => typeof n === "string" && n !== name)
    .map(n => n.split(matrixVariable)).filter(other => other.length > 1 && other.length <= parts.length);
  const matches = new Map<number, string>();
  for (const [j, v] of versions.entries()) {
    const candidate = nodes[j].name;
    if (!v?.actions || v.actions.workflow !== old.actions.workflow || v.actions.number <= old.actions.number ||
        v.actions.conclusion !== "SUCCESS" || v.order <= old.order || nodes[j].conclusion !== "SUCCESS" ||
        typeof candidate !== "string" || candidate.includes("${{") || existing.has(candidate)) continue;
    if (!matchesMatrix(parts, candidate) || siblings.some(other => matchesMatrix(other, candidate))) continue;
    if (matches.has(v.run) && matches.get(v.run) !== candidate) return true;
    matches.set(v.run, candidate);
  }
  return false;
}

/** The checks without those a newer run of the same check replaced, which GitHub still lists and counts. */
function currentChecks(nodes: Node[]): Node[] {
  const versions = nodes.map(checkVersion);
  const newest = new Map<string, { run: number; order: number }>();
  for (const v of versions) if (v && v.order > (newest.get(v.key)?.order ?? -1)) newest.set(v.key, v);
  // By run, so jobs that share a name within the newest one all count.
  return nodes.filter((_, i) => {
    const v = versions[i];
    return !v || (v.run === newest.get(v.key)?.run && !replacedMatrix(nodes, versions, i));
  });
}

const isPassed = (node: Node) =>
  node.__typename === "StatusContext" ? node.state === "SUCCESS" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(node.conclusion));

/** Whether there are more than were read. */
const hasMore = (connection: unknown) => (connection as { pageInfo?: { hasNextPage?: unknown } } | undefined)?.pageInfo?.hasNextPage === true;

/** A commit's checks, from the CHECK_ROLLUP_FIELDS of a GraphQL answer. */
function checksFrom(commit: Node | null): Pick<PrStatus, "checks" | "failed" | "running" | "incompleteChecks"> {
  const rollup = (commit?.statusCheckRollup ?? null) as Node | null;
  const all = nodesOf(rollup?.contexts);
  const current = currentChecks(all);
  const failed = current.flatMap((c) => failedCheck(c) ?? []);
  const running = current.filter(isRunning).length;
  let checks = (rollup && ROLLUP_STATE[String(rollup.state)]) ?? null;
  // GitHub's state counts replaced runs too, so work it out again without them. If there are more
  // checks than were read, one of those may have failed: then only GitHub's state can be trusted to not pass.
  if (current.length < all.length) {
    const state = running ? "pending" : failed.length ? "failing" : current.every(isPassed) ? "passing" : "pending";
    if (state !== "passing" || !hasMore(rollup?.contexts)) checks = state;
  }
  // Actions can wait on concurrency before creating any jobs in the rollup. Other apps
  // can leave empty suites queued indefinitely. Unseen suites can't confirm a pass,
  // but don't hide known failures behind an approval wait (see isRunning).
  const suites = nodesOf(commit?.checkSuites);
  const waiting = hasMore(commit?.checkSuites) || suites.some(s => s.workflowRun && s.status !== "COMPLETED");
  const incomplete = hasMore(commit?.checkSuites) || hasMore(rollup?.contexts) || current.some(c => !isPassed(c) && !failedCheck(c) && !isRunning(c));
  const rerunning = failed.length && failed.every(c => c.cancelled) && suites.some(s => s.workflowRun && s.status !== "WAITING" && s.status !== "COMPLETED");
  return { checks: (waiting && checks !== "failing") || rerunning ? "pending" : checks, failed, running,
    ...(incomplete && { incompleteChecks: true }) };
}

function commitChecks(node: Node, repo: string): CommitChecks | null {
  const oid = text(node.oid);
  if (!oid) return null;
  const { checks, running, failed, incompleteChecks } = checksFrom(node);
  const names = (cancelled: boolean) => failed.filter(c => !!c.cancelled === cancelled).map(c => c.name);
  const more = hasMore((node.statusCheckRollup as Node | null)?.contexts);
  const pulls = nodesOf(node.associatedPullRequests);
  const pr = pulls.length === 1 && pulls[0];
  const pull = pr && pr.state === "OPEN" && pr.headRefOid === oid &&
    text((pr.repository as Node)?.nameWithOwner)?.toLowerCase() === repo.toLowerCase() && typeof pr.number === "number" && pr.number;
  return { oid, checks, failed: names(false), cancelled: names(true), running,
    ...(more ? { more: true } : incompleteChecks && { uncertain: true }), ...(pull && { pull }) };
}

/** A PR's checks and reviews from the PR_STATUS_FIELDS of a GraphQL answer. */
function prStatusFrom(node: Node): PrStatus {
  const commit = (nodesOf(node.commits)[0]?.commit ?? null) as Node | null;
  const head = text(node.headRefOid);
  const oid = text(commit?.oid);
  return {
    head,
    ...prTarget(node),
    ...prBelow(node),
    // Just after a push the commits can lag behind the head. The last one's checks say nothing about it.
    ...(oid && head && oid !== head ? { checks: "pending" as const, failed: [], running: 0 } : checksFrom(commit)),
    review: REVIEW_STATE[String(node.reviewDecision)] ?? null,
    unresolved: nodesOf(node.reviewThreads).filter((t) => t.isResolved === false).length,
    // UNKNOWN while GitHub works it out: not known yet, rather than no conflicts.
    conflicts: node.mergeable === "CONFLICTING" ? true : node.mergeable === "MERGEABLE" ? false : null,
  };
}

function prTarget(node: Node): Pick<PrStatus, "target"> {
  const branch = text(node.headRefName);
  const repo = text((node.headRepository as Node | null)?.nameWithOwner);
  const base = text(node.baseRefName);
  const baseHead = text(node.baseRefOid);
  return branch && repo && base && baseHead ? { target: { branch, repo, base, baseHead } } : {};
}

/** The open PR whose branch this one merges into. The default branch can have one too, for a release, but that's no stack. */
function prBelow(node: Node): Pick<PrStatus, "below" | "into"> {
  const base = text(node.baseRefName);
  const repo = node.baseRepository as Node | null | undefined;
  if (!base || !repo) return {};
  if (base === (repo.defaultBranchRef as Node | null)?.name) return { below: null };
  // The branch can also have PRs in other repositories, as between a fork and its original.
  const below = nodesOf((node.baseRef as Node | null)?.associatedPullRequests).find((pr) => (pr.repository as Node | null)?.nameWithOwner === repo.nameWithOwner);
  return { below: typeof below?.number === "number" ? below.number : null, into: base };
}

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

/**
 * Reads gh's answer to buildQuery's query. gh prints the response even when it exits with an error,
 * which it does when any one number isn't found; those numbers are just missing. Throws if the
 * repository itself couldn't be read.
 */
export function parseAnswer(q: GitHubQuery, output: string): GitHubAnswer {
  const body = parseJson<{ data?: { rateLimit?: { remaining?: unknown; resetAt?: unknown } | null; viewer?: { login?: unknown }; repository?: Record<string, Node | null> | null }; errors?: { message?: unknown; type?: unknown; path?: unknown }[] }>(output);
  const repository = body.data?.repository;
  if (!repository) throw new Error(String(body.errors?.[0]?.message ?? `Couldn't read ${q.repo}.`));
  const owners = new Set([q.repo.split("/")[0].toLowerCase()]);
  if (typeof body.data?.viewer?.login === "string") owners.add(body.data.viewer.login.toLowerCase());
  const answer: GitHubAnswer = { items: {}, heads: {} };
  const rateLimit = rateLimitOf(body.data?.rateLimit);
  if (rateLimit) answer.rateLimit = rateLimit;
  for (const n of q.numbers) {
    const item = itemFrom(repository[`n${n}`]);
    if (item) answer.items[n] = item;
  }
  // Only GitHub's own word that a number doesn't exist, not any number missing from the answer.
  const notFound = new Set(
    (body.errors ?? []).flatMap((e) => (e.type === "NOT_FOUND" && Array.isArray(e.path) && e.path[0] === "repository" && typeof e.path[1] === "string" ? [e.path[1]] : [])),
  );
  const missing = q.numbers.filter((n) => !answer.items[n] && notFound.has(`n${n}`));
  if (missing.length) answer.missing = missing;
  q.heads.forEach((head, i) => {
    const nodes = nodesOf(repository[`h${i}`]);
    answer.heads[head] = nodes.flatMap((node) => {
      // A branch of the same name in a stranger's fork isn't this thread's.
      const owner = (node.headRepositoryOwner as { login?: unknown } | null)?.login;
      const item = typeof owner === "string" && owners.has(owner.toLowerCase()) ? itemFrom({ ...node, __typename: "PullRequest" }) : null;
      return item ? [item] : [];
    });
  });
  q.commits?.forEach((commit, i) => {
    if (body.errors?.some((e) => Array.isArray(e.path) && e.path[1] === `c${i}`)) return;
    const node = repository[`c${i}`];
    (answer.commits ??= {})[commit] = node ? commitChecks(node, q.repo) : null;
  });
  return answer;
}

/** Asks GitHub through the user's own gh, logged in as they are. */
export class GhCli implements GitHub {
  private path: string | null;

  /** `gh` is the gh to run; by default the one on the PATH, or in one of the usual places. */
  constructor(readonly gh?: string) {
    this.path = gh ?? null;
  }

  async description(repo: string, number: number, signal: AbortSignal) {
    const { pull, limit } = parseDescription(repo, number, await this.graphql(descriptionQuery(repo, number), homedir(), signal));
    return { pull, rateLimit: rateLimitOf(limit) };
  }

  async review(repo: string, number: number): Promise<PullReview> {
    const api = async (path: string) => {
      const { stdout, error } = await this.run(["api", "--hostname", "github.com", `repos/${repo}/${path}`], homedir(), new AbortController().signal);
      if (error) throw error;
      return JSON.parse(stdout);
    };
    const pr = await api("pulls/" + number);
    const revision: string = pr.head.sha;
    const comparison = await api(`compare/${pr.base.sha}...${revision}?per_page=1`);
    const base: string = comparison.merge_base_commit.sha;
    const files: FileChange[] = comparison.files.map(
      (f: { filename: string; previous_filename?: string; status: string; additions: number; deletions: number }) => ({
        path: f.filename,
        oldPath: f.previous_filename ?? null,
        added: f.additions,
        removed: f.deletions,
        status: f.status === "removed" ? "deleted" : f.status === "added" || f.status === "copied" ? "added" : f.status === "renamed" ? "renamed" : "modified",
      }),
    );
    const [owner, name] = repo.split("/");
    const blob = async (sha: string, path: string): Promise<ReviewSide> => {
      const result = JSON.parse(
        await this.graphql(
          {
            query: `query($owner:String!,$name:String!,$expression:String!,$directory:String!){
        repository(owner:$owner,name:$name){
          object(expression:$expression){... on Blob {oid byteSize text isBinary isTruncated}}
          tree:object(expression:$directory){... on Tree {entries {name mode}}}
        }
      }`,
            variables: { owner, name, directory: sha + ":" + path.slice(0, Math.max(0, path.lastIndexOf("/"))), expression: sha + ":" + path },
          },
          homedir(),
          new AbortController().signal,
        ),
      );
      const object = result.data?.repository?.object;
      const completeText = typeof object?.text === "string" && !object.isTruncated;
      // GitHub can leave isBinary unknown. Try a bounded blob for it only
      // when the text is unavailable, and never accept truncated text.
      const unknown = object?.isBinary === null && !completeText;
      const incomplete = "GitHub didn't return the complete file.";
      if (!object?.isBinary && !completeText && (!unknown || object.byteSize > MAX_REVIEW_IMAGE)) throw Error(incomplete);
      const entry = result.data.repository.tree?.entries?.find((e: {name: string}) => e.name === path.split("/").at(-1));
      if (!Number.isInteger(entry?.mode)) throw Error("GitHub didn't return the file mode.");
      const mode = entry.mode.toString(8) as string;
      if (!object.isBinary && completeText) return { text: object.text, mode };
      if (object.byteSize > MAX_REVIEW_IMAGE) return { mode, text: "", preview: TOO_LARGE };
      // Only fetch the immutable blob named by this comparison, never a download URL.
      if (mode.startsWith("100") && /^[0-9a-f]{40}$/.test(object.oid) && Number.isSafeInteger(object.byteSize)) {
        const data = await api("git/blobs/" + object.oid).catch(() => null);
        if (data?.encoding === "base64" && typeof data.content === "string" && data.sha === object.oid) {
          const bytes = Buffer.from(data.content, "base64");
          if (bytes.length === object.byteSize) {
            const side = reviewContent(mode, bytes, true);
            if (!unknown || side.preview?.startsWith("data:")) return side;
          }
        }
      }
      if (unknown) throw Error(incomplete);
      return { mode, text: "", preview: "GitHub image unavailable." };
    };
    return {
      files,
      revision: revision + "." + base,
      warning: pr.changed_files > files.length ? "GitHub returned only the first " + files.length + " files." : undefined,
      async read(file) {
        const absent = Promise.resolve({ text: "", mode: "000000" });
        return reviewPair(
          file.status === "added" ? absent : blob(base, file.oldPath ?? file.path),
          file.status === "deleted" ? absent : blob(revision, file.path),
        );
      },
    };
  }

  async query(q: GitHubQuery, cwd: string, signal: AbortSignal): Promise<GitHubAnswer> {
    return parseAnswer(q, await this.graphql(buildQuery(q), cwd, signal));
  }

  async issues(q: IssuesQuery, signal: AbortSignal) {
    return parseIssues(q, await this.graphql(buildIssuesQuery(q), homedir(), signal));
  }

  async issue(repo: string, number: number, signal: AbortSignal) {
    return parseIssue(repo, number, await this.graphql(buildIssueQuery(repo, number), homedir(), signal));
  }

  async branchPr(cwd: string, branch: string, owner: string | null, signal: AbortSignal): Promise<BranchPr | null> {
    const { stdout, error } = await this.runForPr(["pr", "list", "--head", branch, "--state", "open", "--limit", "30", "--json", "number,url,title,headRepositoryOwner"], cwd, signal);
    if (error) throw error;
    const prs = JSON.parse(stdout || "[]") as (BranchPr & { headRepositoryOwner?: { login?: string } })[];
    const pr = prs.find((p) => !owner || p.headRepositoryOwner?.login?.toLowerCase() === owner.toLowerCase());
    return pr ? { number: pr.number, url: pr.url, title: pr.title } : null;
  }

  async createPr(cwd: string, pr: NewPr, signal: AbortSignal): Promise<string> {
    const args = ["pr", "create", "--head", pr.head, "--base", pr.base, "--title", pr.title, "--body", pr.body, ...(pr.draft ? ["--draft"] : [])];
    const { stdout, stderr, error } = await this.runForPr(args, cwd, signal);
    if (error) throw new Error([stderr.trim() || error.message, stdout.trim()].filter(Boolean).join("\n"));
    return `${stderr.trim()}\n${stdout.trim()}`.trim();
  }

  /** Like run, but saying what a missing or logged-out gh means for Commit & PR. */
  private runForPr(args: string[], cwd: string, signal: AbortSignal) {
    return this.run(args, cwd, signal).catch((err: unknown) => {
      if (!(err instanceof GitHubUnavailable)) throw err;
      throw new GitHubUnavailable(/logged in/.test(err.message) ? "gh isn't logged in. Run `gh auth login`, then try again." : "gh isn't installed, so Nimis can't open PRs.");
    });
  }

  /** gh's output for a GraphQL query, even when it exits with an error (see parseAnswer); throws if there's none. */
  private async graphql({ query, variables }: { query: string; variables: Record<string, string> }, cwd: string, signal: AbortSignal): Promise<string> {
    // -f passes each value as a plain string (-F would read "@file" values from disk).
    // Links are only ever github.com's, whatever host GH_HOST or gh's own config would pick.
    const args = ["api", "--hostname", "github.com", "graphql", "-f", `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) => ["-f", `${k}=${v}`])];
    const { stdout, error } = await this.run(args, cwd, signal);
    if (error && !stdout.trim()) throw error;
    return stdout;
  }

  private run(args: string[], cwd: string, signal: AbortSignal): Promise<{ stdout: string; stderr: string; error: Error | null }> {
    const gh = this.ghPath();
    return new Promise((resolve, reject) => {
      execFile(
        gh,
        args,
        {
          // The query names its host and repository, so where gh runs doesn't change the answer; a
          // project folder that's gone mustn't look like gh missing (both are ENOENT).
          cwd: existsSync(cwd) ? cwd : homedir(),
          signal,
          timeout: GH_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          // Never stop to ask anything, and keep the output plain.
          env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ stdout, stderr, error: null });
          const code: unknown = (err as { code?: unknown }).code;
          if (code === "ENOENT") {
            this.path = this.gh ?? null;
            return reject(new GitHubUnavailable("gh isn't installed, so Nimis can't check the state of linked issues and PRs."));
          }
          // gh exits with 4 when it needs `gh auth login`.
          if (code === 4 || /gh auth login/.test(stderr)) {
            return reject(new GitHubUnavailable("gh isn't logged in (run `gh auth login`), so Nimis can't check the state of linked issues and PRs."));
          }
          const reason = stderr.trim().split("\n")[0] || err.message;
          resolve({ stdout, stderr, error: new Error(reason) });
        },
      );
    });
  }

  /**
   * gh on the PATH, or where it's usually installed, as an absolute path: spawning a bare name
   * searches the PATH on the main thread (see `command`).
   */
  private ghPath(): string {
    this.path ??= findCommand("gh") ?? "gh";
    return this.path;
  }
}

/** Separate from polling. A description is untrusted, and no agent is sent it. */
function descriptionQuery(repo: string, number: number) {
  if (!isIssueNumber(number)) throw Error("Invalid PR number.");
  const [owner, name] = repo.split("/");
  return {
    query: `query($owner: String!, $name: String!) { rateLimit { remaining resetAt }
      repository(owner: $owner, name: $name) { nameWithOwner pullRequest(number: ${number}) {
        number state headRefOid baseRefOid headRefName baseRefName headRepository { nameWithOwner } body } } }`,
    variables: { owner, name },
  };
}

export interface LivePull {
  number: number;
  state: string;
  headRefOid: string;
  baseRefOid: string;
  headRefName: string;
  baseRefName: string;
  headRepository: { nameWithOwner: string } | null;
  body?: string;
}

function parseDescription(repo: string, number: number, output: string) {
  const { data, errors } = JSON.parse(output);
  const repository = data?.repository;
  if (errors?.length || repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) throw Error("Incomplete GitHub response.");
  const pull: LivePull = repository.pullRequest;
  if (pull?.number !== number) throw Error("PR unavailable.");
  return { pull, limit: data.rateLimit };
}
