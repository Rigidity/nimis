// Posting the user's review of a linked PR to GitHub, and merging it. Every action reads the PR first
// and acts only on the commit the user was looking at. One whose answer got lost is looked up before
// anything is sent again, so trying again can't post or merge twice.

import { type LineComment, MERGE_METHODS, type MergeMethod, type MergeOutcome, type MergeRequest, type PostedReview, type PrMergeStatus, type PrReview, type ReviewEvent, shortCommit } from "@shared/prActions";
import type { GitHub } from "./github";
import { CHECK_FIELDS, currentChecks, failedCheck, isRunning, type Node, nodesOf, parseJson, rateLimitOf, text } from "./githubAnswers";
import { githubFields } from "./links";

type RateLimit = { remaining: number; resetAt: number };

/** A review the user has submitted on a PR. */
export interface OwnReview {
  event: ReviewEvent;
  head: string | null;
  body: string;
  url: string | null;
  /** The first of its line comments, and how many there are. */
  comments: { path: string; line: number | null; body: string }[];
  total: number;
}

export interface OwnReviews {
  head: string;
  /** Whether the user opened the PR. */
  own: boolean;
  /** Whether they have a review of it on GitHub that isn't submitted yet. GitHub allows only one. */
  pending: boolean;
  /** Oldest first. */
  reviews: OwnReview[];
  rateLimit?: RateLimit;
}

export interface MergeAnswer extends PrMergeStatus {
  /** GitHub's node id for the PR. */
  id: string;
  /** GitHub is still working out whether it can merge. */
  unknown: boolean;
  rateLimit?: RateLimit;
}

type GraphQuery = { query: string; variables: Record<string, string> };

function pullQuery(repo: string, number: number, repositoryFields: string, fields: string): GraphQuery {
  const [owner, name] = repo.split("/");
  if (!Number.isSafeInteger(number)) throw new Error(`Not a PR number: ${number}`);
  return {
    query: `query($owner: String!, $name: String!) { rateLimit { remaining resetAt } repository(owner: $owner, name: $name) { ${repositoryFields} pullRequest(number: ${number}) { ${fields} } } }`,
    variables: { owner, name },
  };
}

function pullFrom(output: string): { pr: Node; repository: Node; rateLimit?: RateLimit } {
  const body = parseJson<{ data?: { rateLimit?: Node | null; repository?: (Node & { pullRequest?: Node | null }) | null } | null; errors?: { message?: unknown }[] }>(output);
  const repository = body.data?.repository;
  const pr = repository?.pullRequest;
  // Acting on half an answer could miss what's holding the PR back, or a review already posted.
  if (!repository || !pr || body.errors?.length || !text(pr.headRefOid)) throw new Error(text(body.errors?.[0]?.message) ?? "GitHub didn’t return this PR.");
  const rateLimit = rateLimitOf(body.data?.rateLimit);
  return { pr, repository, ...(rateLimit && { rateLimit }) };
}

const REVIEW_EVENT: Record<string, ReviewEvent> = { APPROVED: "approve", CHANGES_REQUESTED: "request-changes", COMMENTED: "comment" };

export const buildOwnReviewsQuery = (repo: string, number: number) => pullQuery(repo, number, "",
  "headRefOid viewerDidAuthor pending: reviews(first: 1, states: PENDING) { totalCount } " +
  "reviews(last: 100) { nodes { state body url viewerDidAuthor commit { oid } comments(first: 100) { totalCount nodes { path originalLine body } } } }");

export function parseOwnReviews(output: string): OwnReviews {
  const { pr, rateLimit } = pullFrom(output);
  return {
    head: text(pr.headRefOid)!,
    own: pr.viewerDidAuthor === true,
    pending: Number((pr.pending as Node | null)?.totalCount) > 0,
    reviews: nodesOf(pr.reviews).flatMap((r) => {
      const event = REVIEW_EVENT[String(r.state)];
      if (r.viewerDidAuthor !== true || !event) return [];
      return [{
        event, head: text((r.commit as Node | null)?.oid), body: text(r.body) ?? "", url: text(r.url),
        comments: nodesOf(r.comments).map((c) => ({ path: String(c.path), line: typeof c.originalLine === "number" ? c.originalLine : null, body: text(c.body) ?? "" })),
        total: Number((r.comments as Node | null)?.totalCount),
      }];
    }),
    ...(rateLimit && { rateLimit }),
  };
}

const plain = (body: string) => body.replace(/\r\n?/g, "\n").trim();

/** The review among the user's that is this one, from an earlier try. */
export function findPosted(reviews: OwnReview[], review: PrReview): OwnReview | undefined {
  const comment = (path: string, line: number | null, body: string) => JSON.stringify([path, line, plain(body)]);
  const ours = new Set(review.comments.map((c) => comment(c.path, c.end.line, c.body)));
  const at = reviews.findLastIndex((r) =>
    r.event === review.event && r.head === review.head && plain(r.body) === plain(review.body) &&
    r.total === review.comments.length && r.comments.every((c) => ours.has(comment(c.path, c.line, c.body))));
  // A verdict the user has since changed can be given again.
  return at >= 0 && (review.event === "comment" || reviews.slice(at + 1).every((r) => r.event === "comment" || r.event === review.event)) ? reviews[at] : undefined;
}

const METHOD_ALLOWED: Record<MergeMethod, string> = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" };

export function buildMergeQuery(repo: string, number: number): GraphQuery {
  const required = `isRequired(pullRequestNumber: ${number})`;
  return pullQuery(repo, number,
    `nameWithOwner defaultBranchRef { name } viewerPermission viewerDefaultMergeMethod autoMergeAllowed ${Object.values(METHOD_ALLOWED).join(" ")}`,
    "id __typename title state isDraft headRefOid baseRefName mergeStateStatus reviewDecision isMergeQueueEnabled isInMergeQueue viewerCanEnableAutoMerge autoMergeRequest { mergeMethod } " +
    "reviewThreads(first: 100) { nodes { isResolved } } " +
    `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { ${CHECK_FIELDS.run} ${required} } ... on StatusContext { ${CHECK_FIELDS.status} ${required} } } } } } } }`);
}

const names = (checks: Node[]) => checks.map((c) => text(c.name) ?? text(c.context) ?? "check").join(", ");
const passed = (c: Node) => (c.__typename === "StatusContext" ? c.state === "SUCCESS" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(c.conclusion)));

export function parseMergeStatus(output: string): MergeAnswer {
  const { pr, repository, rateLimit } = pullFrom(output);
  const { title, state } = githubFields(pr);
  const id = text(pr.id);
  const base = text(pr.baseRefName);
  if (!id || !base || title === undefined || state === undefined) throw new Error("GitHub didn’t return this PR.");
  const contexts = ((nodesOf(pr.commits)[0]?.commit as Node | null | undefined)?.statusCheckRollup as Node | null | undefined)?.contexts;
  const checks = currentChecks(nodesOf(contexts));
  const required = checks.filter((c) => c.isRequired === true);
  const failed = required.filter((c) => failedCheck(c));
  const waiting = required.filter((c) => !failedCheck(c) && !passed(c));
  const others = checks.filter((c) => c.isRequired !== true);
  const unresolved = nodesOf(pr.reviewThreads).filter((t) => t.isResolved === false).length;
  const conversations = unresolved === 1 ? "1 review conversation isn’t resolved." : `${unresolved} review conversations aren’t resolved.`;
  const changes = pr.reviewDecision === "CHANGES_REQUESTED";

  const queue = pr.isMergeQueueEnabled === true;
  const status = String(pr.mergeStateStatus);
  const unknown = (state === "open" || state === "draft") && status === "UNKNOWN";
  // Nothing the user can do in GitHub's merge box either.
  const never = state === "merged" ? "This PR is already merged."
    : state === "closed" ? "This PR is closed."
    : state === "draft" ? "This is a draft. Mark it ready for review on GitHub first."
    : !["WRITE", "MAINTAIN", "ADMIN"].includes(String(repository.viewerPermission)) ? "You don’t have write access to this repository."
    : null;
  const rules = [
    failed.length > 0 && `Required checks failed: ${names(failed)}.`,
    waiting.length > 0 && `Required checks haven’t passed yet: ${names(waiting)}.`,
    ...(status === "BLOCKED" ? [
      changes && "A reviewer requested changes.",
      pr.reviewDecision === "REVIEW_REQUIRED" && "It needs an approving review.",
      unresolved > 0 && conversations,
    ] : []),
  ].filter(Boolean).join(" ");
  // An admin's merge would go around these rules, so they're held to here rather than left to GitHub.
  const held = unknown ? "GitHub is still working out whether this can merge. Try again in a moment."
    : status === "DIRTY" ? `It conflicts with ${base}.`
    : status === "BEHIND" ? `Its branch is behind ${base}, which has to be merged into it first.`
    : rules ? rules
    : ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(status) ? null
    : `The rules for ${base} block it, and GitHub didn’t say which. Open the PR on GitHub to see.`;
  const auto = pr.isInMergeQueue === true ? "queued" : pr.autoMergeRequest ? "auto-merge" : null;
  const othersFailed = others.filter((c) => failedCheck(c));
  const othersRunning = others.filter(isRunning);
  const main = text((repository.defaultBranchRef as Node | null)?.name);
  const methods = MERGE_METHODS.filter((m) => repository[METHOD_ALLOWED[m]] === true);
  const preferred = String(repository.viewerDefaultMergeMethod).toLowerCase() as MergeMethod;
  return {
    id, title, state, base, queue, auto, unknown, methods,
    head: text(pr.headRefOid)!,
    method: methods.includes(preferred) ? preferred : (methods[0] ?? "merge"),
    blocked: never ?? (queue ? `${base} merges through a queue.` : held),
    autoBlocked: never
      ?? (auto ? (auto === "queued" ? "It’s already in the merge queue." : "Auto-merge is already on.")
      : unknown ? held
      : queue ? null
      : repository.autoMergeAllowed !== true ? `Auto-merge is turned off in ${text(repository.nameWithOwner) ?? "the repository"}’s settings.`
      : held === null ? "Nothing is holding it back, so merge it now."
      : pr.viewerCanEnableAutoMerge !== true ? "GitHub doesn’t let you turn on auto-merge for this PR."
      : null),
    warnings: never ? [] : [
      main && base !== main ? `It merges into ${base}, not ${main}.` : "",
      othersFailed.length ? `Failed, but not required: ${names(othersFailed)}.` : "",
      othersRunning.length ? `Still running, but not required: ${names(othersRunning)}.` : "",
      (contexts as { pageInfo?: Node } | undefined)?.pageInfo?.hasNextPage === true ? "It has more than 100 checks. Only the first 100 are looked at here." : "",
      changes && !rules.includes("requested changes") ? "A reviewer requested changes." : "",
      unresolved && !rules.includes(conversations) ? conversations : "",
    ].filter(Boolean),
    ...(rateLimit && { rateLimit }),
  };
}

/** What GitHub's API takes for a review, all of it posted at once or not at all. */
export function reviewPayload({ event, head, body, comments }: PrReview): object {
  const side = (s: "old" | "next") => (s === "old" ? "LEFT" : "RIGHT");
  return {
    commit_id: head,
    event: { comment: "COMMENT", approve: "APPROVE", "request-changes": "REQUEST_CHANGES" }[event],
    ...(body && { body }),
    comments: comments.map(({ path, start, end, body }) => ({
      path, body, line: end.line, side: side(end.side),
      ...((start.line !== end.line || start.side !== end.side) && { start_line: start.line, start_side: side(start.side) }),
    })),
  };
}

/** Why GitHub refused, from its answer (REST's or GraphQL's), or null if it doesn't say. */
export function refusal(output: string): string | null {
  try {
    const { message, errors } = JSON.parse(output) as { message?: unknown; errors?: unknown };
    const said = (Array.isArray(errors) ? errors : []).flatMap((e) => text(typeof e === "string" ? e : (e as Node | null)?.message) ?? []);
    return said.length ? [...new Set(said)].join(" ") : text(message);
  } catch {
    return null;
  }
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\.?$/, ".");

const moved = (viewed: string, now: string) =>
  new Error(`New commits were pushed to this PR: it’s now at ${shortCommit(now)}, and you were looking at ${shortCommit(viewed)}. Refresh to see them first.`);

const isLine = (l: unknown): boolean => {
  const { side, line } = (l ?? {}) as { side?: unknown; line?: unknown };
  return (side === "old" || side === "next") && Number.isSafeInteger(line) && (line as number) > 0;
};
const isCommit = (head: unknown): head is string => typeof head === "string" && /^\w+$/.test(head);

/** A review as sent by the app or a paired device, checked and tidied. */
export function checkReview(review: PrReview): PrReview {
  const { event, head, body, comments } = review;
  if (!["comment", "approve", "request-changes"].includes(event) || !isCommit(head) || typeof body !== "string" || !Array.isArray(comments)
    || !comments.every((c: LineComment) => typeof c?.path === "string" && c.path && typeof c.body === "string" && isLine(c.start) && isLine(c.end))) throw new Error("That isn’t a review.");
  if (comments.some((c) => !c.body.trim())) throw new Error("Write something in every comment, or discard it.");
  if (event === "request-changes" && !body.trim()) throw new Error("Say what should change in the summary.");
  if (event === "comment" && !body.trim() && !comments.length) throw new Error("Write a summary or comment on a line first.");
  return { event, head, body: plain(body), comments: comments.map(({ path, start, end, body }) => ({ path, start: { side: start.side, line: start.line }, end: { side: end.side, line: end.line }, body: plain(body) })) };
}

/** How often a PR GitHub is still working out is asked about again, and after how long. */
const UNKNOWN_TRIES = 3;
const UNKNOWN_MS = 1500;

export class PrActions {
  /** The last action on each PR, so two (from a Mac and a phone, say) can't overtake each other. */
  private last = new Map<string, Promise<unknown>>();

  constructor(
    private github: GitHub,
    private noteQuota: (quota: RateLimit) => void,
    private unknownMs = UNKNOWN_MS,
  ) {}

  private async alone<T>(repo: string, number: number, act: () => Promise<T>): Promise<T> {
    const key = `${repo}#${number}`.toLowerCase();
    const mine = (this.last.get(key) ?? Promise.resolve()).then(act);
    const settled = mine.catch(() => {});
    this.last.set(key, settled);
    void settled.then(() => this.last.get(key) === settled && this.last.delete(key));
    return mine;
  }

  private async ownReviews(repo: string, number: number): Promise<OwnReviews> {
    if (!this.github.ownReviews) throw new Error("GitHub unavailable.");
    const answer = await this.github.ownReviews(repo, number);
    if (answer.rateLimit) this.noteQuota(answer.rateLimit);
    return answer;
  }

  submitReview(repo: string, number: number, given: PrReview): Promise<PostedReview> {
    return this.alone(repo, number, async () => {
      const review = checkReview(given);
      const before = await this.ownReviews(repo, number);
      const posted = findPosted(before.reviews, review);
      if (posted) return { url: posted.url, already: true };
      if (before.pending) throw new Error("You have a review of this PR on GitHub that isn’t submitted yet. Submit or discard it there first.");
      if (before.own && review.event !== "comment") throw new Error("GitHub doesn’t let you approve or request changes on your own PR.");
      // Comments stay on the commit they were written on, but an approval counts for what's there now.
      if (review.event === "approve" && before.head !== review.head) throw moved(review.head, before.head);
      try {
        return { url: (await this.github.postReview!(repo, number, review)).url, already: false };
      } catch (err) {
        const after = await this.ownReviews(repo, number).catch(() => null);
        if (!after) throw new Error(`${reasonOf(err)} Nimis couldn’t check whether GitHub got the review. Submitting it again checks first, so it won’t be posted twice.`);
        const made = findPosted(after.reviews, review);
        if (!made) throw err;
        return { url: made.url, already: false };
      }
    });
  }

  /** Where the PR stands for merging. GitHub works that out when first asked, so it's asked again while it does. */
  private async status(repo: string, number: number): Promise<MergeAnswer> {
    if (!this.github.mergeStatus) throw new Error("GitHub unavailable.");
    for (let tries = 1; ; tries++) {
      const answer = await this.github.mergeStatus(repo, number);
      if (answer.rateLimit) this.noteQuota(answer.rateLimit);
      if (!answer.unknown || tries >= UNKNOWN_TRIES) return answer;
      await new Promise((r) => setTimeout(r, this.unknownMs));
    }
  }

  async mergeStatus(repo: string, number: number): Promise<PrMergeStatus> {
    const { id: _, unknown: _u, rateLimit: _r, ...status } = await this.status(repo, number);
    return status;
  }

  merge(repo: string, number: number, { head, method, auto }: MergeRequest): Promise<MergeOutcome> {
    return this.alone(repo, number, async () => {
      if (!isCommit(head) || !MERGE_METHODS.includes(method) || typeof auto !== "boolean") throw new Error("That isn’t a merge.");
      /** What's asked for, if the PR is there already. */
      const done = (pr: MergeAnswer): MergeOutcome | null => (pr.head !== head ? null : pr.state === "merged" ? "merged" : auto ? pr.auto : null);
      const pr = await this.status(repo, number);
      const already = done(pr);
      if (already) return already;
      if (pr.head !== head) throw moved(head, pr.head);
      const blocked = auto ? pr.autoBlocked : pr.blocked;
      if (blocked) throw new Error(blocked);
      if (!pr.queue && !pr.methods.includes(method)) throw new Error("The repository doesn’t allow that way of merging.");
      try {
        await this.github.merge!(pr.id, { head, method: pr.queue ? null : method, auto });
        return auto ? (pr.queue ? "queued" : "auto-merge") : "merged";
      } catch (err) {
        const now = await this.status(repo, number).catch(() => null);
        if (!now) throw new Error(`${reasonOf(err)} Nimis couldn’t check whether it went through. Trying again checks first.`);
        const went = done(now);
        if (went) return went;
        throw err;
      }
    });
  }

  stopAutoMerge(repo: string, number: number): Promise<void> {
    return this.alone(repo, number, async () => {
      const pr = await this.status(repo, number);
      if (pr.state === "merged") throw new Error("This PR is already merged.");
      if (pr.auto === "queued") throw new Error("It’s in the merge queue. Remove it from the queue on GitHub.");
      if (pr.auto) await this.github.stopAutoMerge!(pr.id);
    });
  }
}
