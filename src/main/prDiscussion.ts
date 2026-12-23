// Reading a linked PR's comments, reviews and checks from GitHub, and a check's log once it's opened.
// Nothing here polls: the Changes panel asks when it shows a PR, and again when the PR's link chip
// (which nimis keeps current anyway) says something changed.

import { stripVTControlCharacters } from "node:util";
import { CHECK_STATES, type CheckLog, LOG_ERROR, type PrCheck, type PrComment, type PrDiscussion, type PrRemark, type PrThread } from "@shared/prDiscussion";
import type { GitHub } from "./github";
import { currentChecks, failedCheck, isRunning, type Node, nodesOf, parseJson, rateLimitOf, REVIEW_STATE, text } from "./githubAnswers";
import { githubFields } from "./links";

export interface DiscussionAnswer extends PrDiscussion {
  rateLimit?: { remaining: number; resetAt: number };
}

/** How many threads, remarks and checks are read, and comments per thread; the latest ones when there are more. */
const PER_PR = 100;
const PER_THREAD = 50;

const COMMENT_FIELDS = "id body url isMinimized minimizedReason author { login }";

export function buildDiscussionQuery(repo: string, number: number): { query: string; variables: Record<string, string> } {
  const [owner, name] = repo.split("/");
  if (!Number.isSafeInteger(number)) throw new Error(`Not a PR number: ${number}`);
  const query = `query($owner: String!, $name: String!) { rateLimit { remaining resetAt } repository(owner: $owner, name: $name) { pullRequest(number: ${number}) {
    __typename title state isDraft headRefOid reviewDecision viewerDidAuthor isInMergeQueue autoMergeRequest { enabledAt }
    reviewThreads(last: ${PER_PR}) { totalCount nodes { id path line startLine originalLine diffSide startDiffSide subjectType isOutdated isResolved
      written: comments(first: 1) { nodes { diffHunk } }
      comments(last: ${PER_THREAD}) { totalCount nodes { ${COMMENT_FIELDS} createdAt state } } } }
    comments(last: ${PER_PR}) { totalCount nodes { ${COMMENT_FIELDS} createdAt } }
    reviews(last: ${PER_PR}) { totalCount nodes { ${COMMENT_FIELDS} submittedAt state } }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: ${PER_PR}) { totalCount nodes { __typename
      ... on CheckRun { databaseId name status conclusion title summary detailsUrl startedAt completedAt checkSuite { databaseId app { slug name } workflowRun { event workflow { databaseId name } } } }
      ... on StatusContext { context state description targetUrl createdAt } } } } } } }
  } } }`;
  return { query, variables: { owner, name } };
}

const REVIEW_VERDICT: Record<string, PrRemark["review"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes-requested", COMMENTED: "commented", DISMISSED: "dismissed" };

const lineOf = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** A link to github.com or another site, never another scheme. */
const webUrl = (v: unknown): string | null => {
  const url = text(v);
  return url && /^https?:\/\//i.test(url) ? url : null;
};

function commentFrom(node: Node, at: unknown): PrComment | null {
  const id = text(node.id);
  const createdAt = Date.parse(String(at));
  if (!id || !Number.isFinite(createdAt)) return null;
  const hidden = node.isMinimized === true ? (text(node.minimizedReason) ?? "hidden").toLowerCase() : undefined;
  return { id, author: text((node.author as Node | null)?.login), body: text(node.body) ?? "", url: webUrl(node.url) ?? "", createdAt, ...(hidden && { hidden }) };
}

function threadFrom(node: Node): PrThread | null {
  const [id, path] = [text(node.id), typeof node.path === "string" ? node.path : null];
  // The user's own review comments they haven't submitted yet are left for GitHub to show.
  const comments = nodesOf(node.comments).flatMap((c) => (c.state === "PENDING" ? [] : (commentFrom(c, c.createdAt) ?? [])));
  if (!id || !path || !comments.length) return null;
  const hunk = nodesOf(node.written)[0]?.diffHunk;
  return {
    id, path, comments,
    side: node.diffSide === "LEFT" ? "old" : "next",
    line: node.subjectType === "FILE" ? null : lineOf(node.line),
    startLine: node.startDiffSide === node.diffSide ? lineOf(node.startLine) : null,
    originalLine: lineOf(node.originalLine),
    wholeFile: node.subjectType === "FILE",
    outdated: node.isOutdated === true,
    resolved: node.isResolved === true,
    hunk: typeof hunk === "string" ? hunk : "",
  };
}

const JOB_URL = /\/actions\/runs\/\d+\/job\/\d+/;

function checkFrom(node: Node): PrCheck {
  const failed = failedCheck(node);
  if (node.__typename === "StatusContext") {
    const name = text(node.context) ?? "status";
    const state = failed ? "failed" : node.state === "SUCCESS" ? "passed" : node.state === "PENDING" ? "running" : "waiting";
    return { id: `status:${name}`, name, source: null, state, url: webUrl(node.targetUrl), summary: text(node.description), ms: null, detail: null };
  }
  const suite = node.checkSuite as { app?: Node | null; workflowRun?: { workflow?: Node | null } | null } | null | undefined;
  const done = node.status === "COMPLETED";
  const state = failed ? "failed" : isRunning(node) ? "running" : !done ? "waiting" : node.conclusion === "SKIPPED" || node.conclusion === "NEUTRAL" || node.conclusion === "STALE" ? "skipped" : "passed";
  const ms = Date.parse(String(node.completedAt)) - Date.parse(String(node.startedAt));
  return {
    id: String(node.databaseId),
    name: text(node.name) ?? "check",
    source: text(suite?.workflowRun?.workflow?.name) ?? text(suite?.app?.name),
    state,
    url: webUrl(node.detailsUrl),
    summary: failed?.summary ?? text(node.title),
    ms: done && ms >= 0 ? ms : null,
    // GitHub publishes a job's log once the job is over. A skipped one has none. Workflows can also
    // publish checks of their own (test reports, say), which aren't jobs and have a report instead.
    detail: !done || typeof node.databaseId !== "number" || node.conclusion === "SKIPPED" ? null : suite?.app?.slug === "github-actions" && JOB_URL.test(String(node.detailsUrl)) ? "log" : "output",
  };
}

export function parseDiscussion(output: string): DiscussionAnswer {
  const body = parseJson<{ data?: { rateLimit?: { remaining?: unknown; resetAt?: unknown } | null; repository?: { pullRequest?: Node | null } | null } | null; errors?: { message?: unknown }[] }>(output);
  const pr = body.data?.repository?.pullRequest;
  const problem = body.errors?.length ? String(body.errors[0].message) : null;
  const { title, state } = pr ? githubFields(pr) : {};
  const head = text(pr?.headRefOid);
  if (!pr || title === undefined || state === undefined || !head) throw new Error(problem ?? "GitHub didn’t return this PR.");

  const contexts = ((nodesOf(pr.commits)[0]?.commit as Node | null | undefined)?.statusCheckRollup as Node | null | undefined)?.contexts;
  const threads = nodesOf(pr.reviewThreads);
  const remarks: PrRemark[] = [
    ...nodesOf(pr.comments).flatMap((c) => commentFrom(c, c.createdAt) ?? []),
    ...nodesOf(pr.reviews).flatMap((r) => {
      const review = REVIEW_VERDICT[String(r.state)];
      const comment = review && commentFrom(r, r.submittedAt);
      // A review that only carries line comments says nothing itself.
      return comment && (comment.body || review !== "commented") ? [{ ...comment, review }] : [];
    }),
  ].sort((a, b) => a.createdAt - b.createdAt);

  const cut = (list: unknown, max: number) => Number((list as { totalCount?: unknown } | null | undefined)?.totalCount) > max;
  const left = [
    cut(pr.reviewThreads, PER_PR) && `older review threads than the last ${PER_PR}`,
    threads.some((t) => cut(t.comments, PER_THREAD)) && `older replies than the last ${PER_THREAD} in a thread`,
    (cut(pr.comments, PER_PR) || cut(pr.reviews, PER_PR)) && `older comments than the last ${PER_PR}`,
    cut(contexts, PER_PR) && `checks after the first ${PER_PR}`,
  ].filter(Boolean);
  const warning = [problem && `GitHub couldn’t read all of this PR: ${problem.replace(/\.?$/, ".")}`, left.length > 0 && `Not shown: ${left.join(", ")}.`].filter(Boolean).join(" ");
  const rateLimit = rateLimitOf(body.data?.rateLimit);
  return {
    title, state, head,
    review: REVIEW_STATE[String(pr.reviewDecision)] ?? null,
    threads: threads.flatMap((t) => threadFrom(t) ?? []),
    remarks,
    checks: currentChecks(nodesOf(contexts)).map(checkFrom).sort((a, b) => CHECK_STATES.indexOf(a.state) - CHECK_STATES.indexOf(b.state)),
    ...(pr.viewerDidAuthor === true && { own: true }),
    ...(pr.isInMergeQueue === true ? { auto: "queued" as const } : pr.autoMergeRequest ? { auto: "auto-merge" as const } : {}),
    ...(warning && { warning }),
    ...(rateLimit && { rateLimit }),
  };
}

const LOG_CHARS = 200_000;
/** How much of a long log is kept after its last error. */
const AFTER_ERROR_CHARS = 10_000;

/** An Actions log as plain text without its timestamps; of a long one, the part around its last error (or its end). */
export function cleanLog(raw: string): { text: string; cut: boolean } {
  const plain = stripVTControlCharacters(raw.replace(/^\uFEFF/, "")).replace(/\r\n?/g, "\n").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, "").trimEnd();
  if (plain.length <= LOG_CHARS) return { text: plain, cut: false };
  const error = plain.lastIndexOf(`\n${LOG_ERROR}`);
  const end = error < 0 ? plain.length : Math.min(plain.length, error + AFTER_ERROR_CHARS);
  const start = Math.max(0, end - LOG_CHARS);
  // From the start of a line, if one starts in there.
  const line = start ? plain.indexOf("\n", start) + 1 : 0;
  return { text: plain.slice(line && line < end ? line : start, end), cut: true };
}

/** The PRs last shown, so only their own checks' logs can be asked for, and the logs opened lately. */
export class PrDiscussions {
  private checks = new Map<string, PrCheck[]>();
  private logs = new Map<string, Promise<CheckLog>>();

  constructor(
    private github: GitHub,
    private noteQuota: (quota: { remaining: number; resetAt: number }) => void,
  ) {}

  async read(repo: string, number: number): Promise<PrDiscussion> {
    if (!this.github.discussion) throw new Error("GitHub unavailable.");
    const { rateLimit, ...discussion } = await this.github.discussion(repo, number);
    if (rateLimit) this.noteQuota(rateLimit);
    keep(this.checks, `${repo}#${number}`, discussion.checks, 32);
    return discussion;
  }

  async log(repo: string, number: number, id: string): Promise<CheckLog> {
    const check = this.checks.get(`${repo}#${number}`)?.find((c) => c.id === id);
    if (!check?.detail || !this.github.checkLog) throw new Error("Refresh this PR to load its checks.");
    // An app can change its report later. A finished job's log stays the same, and a rerun is another check.
    if (check.detail === "output") return this.github.checkLog(repo, check);
    const key = `${repo}/${id}`;
    const log = this.logs.get(key) ?? this.github.checkLog(repo, check);
    keep(this.logs, key, log, 8);
    log.catch(() => this.logs.delete(key));
    return log;
  }
}

function keep<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}
