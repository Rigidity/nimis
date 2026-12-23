// Posting the user's review of a linked PR to GitHub, and merging it. Every action reads the PR first
// and acts only on the commit the user was looking at. One whose answer got lost is looked up before
// anything is sent again, so trying again doesn't post or merge twice, unless GitHub takes the first
// only after that look.

import { type LineComment, MERGE_METHODS, type MergeMethod, type MergeOutcome, type MergeRequest, type PostedReview, type PrMergeStatus, type PrReview, REVIEW_EVENTS, type ReviewEvent, reviewProblem } from "@shared/prActions";
import { type GitHubState, shortCommit } from "@shared/types";
import type { GitHub } from "./github";
import { autoOf, CHECK_FIELDS, checkContexts, currentChecks, failedCheck, isPassed, isRunning, type Node, nodesOf, parseJson, pullQuery, rateLimitOf, text } from "./githubAnswers";
import { githubFields } from "./links";

type RateLimit = { remaining: number; resetAt: number };

/** A review the user has submitted on a PR. */
export interface OwnReview {
  /** Its verdict, unless that was dismissed. */
  event: ReviewEvent | "dismissed";
  head: string | null;
  body: string;
  url: string;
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
  state: GitHubState;
  /** GitHub is still working out whether it can merge. */
  unknown: boolean;
  rateLimit?: RateLimit;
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

const REVIEW_EVENT: Record<string, OwnReview["event"]> = { APPROVED: "approve", CHANGES_REQUESTED: "request-changes", COMMENTED: "comment", DISMISSED: "dismissed" };

export const buildOwnReviewsQuery = (repo: string, number: number) => pullQuery(repo, number,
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
        event, head: text((r.commit as Node | null)?.oid), body: String(r.body ?? ""), url: String(r.url),
        comments: nodesOf(r.comments).map((c) => ({ path: String(c.path), line: typeof c.originalLine === "number" ? c.originalLine : null, body: String(c.body ?? "") })),
        total: Number((r.comments as Node | null)?.totalCount),
      }];
    }),
    ...(rateLimit && { rateLimit }),
  };
}

/** The text as it's sent and compared. An indent at the start can make a code block, and GitHub keeps it. */
const plain = (body: string) => body.replace(/\r\n?/g, "\n").trimEnd();

/**
 * The review among the user's that is this one, and whether it still `stands`: a verdict that was dismissed,
 * or that they've since changed, doesn't. One of those is found only for its line comments, which posting it
 * again would repeat.
 */
export function findPosted(reviews: OwnReview[], review: PrReview): { url: string; stands: boolean } | undefined {
  const comment = (path: string, line: number | null, body: string) => JSON.stringify([path, line, plain(body)]);
  const ours = review.comments.map((c) => comment(c.path, c.end.line, c.body));
  // Each of ours counts once, so two alike aren't taken for two that differ.
  const holds = (theirs: OwnReview["comments"], left = [...ours]) => theirs.every((c) => {
    const at = left.indexOf(comment(c.path, c.line, c.body));
    return at >= 0 && left.splice(at, 1).length > 0;
  });
  const at = reviews.findLastIndex((r) =>
    (r.event === review.event || (r.event === "dismissed" && review.event !== "comment")) && r.head === review.head && plain(r.body) === plain(review.body) &&
    r.total === ours.length && holds(r.comments));
  if (at < 0) return undefined;
  const stands = review.event === "comment" || (reviews[at].event === review.event && reviews.slice(at + 1).every((r) => r.event === "comment" || r.event === review.event));
  return stands || review.comments.length ? { url: reviews[at].url, stands } : undefined;
}

const METHOD_ALLOWED: Record<MergeMethod, string> = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" };

export function buildMergeQuery(repo: string, number: number) {
  const required = `isRequired(pullRequestNumber: ${number})`;
  return pullQuery(repo, number,
    "id state isDraft headRefOid baseRefName mergeStateStatus reviewDecision isMergeQueueEnabled isInMergeQueue viewerCanEnableAutoMerge autoMergeRequest { enabledAt } stack { number } " +
    "reviewThreads(first: 100) { nodes { isResolved } } " +
    `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { ${CHECK_FIELDS.run} ${required} } ... on StatusContext { ${CHECK_FIELDS.status} ${required} } } } } } } }`,
    `nameWithOwner isArchived defaultBranchRef { name } viewerPermission viewerDefaultMergeMethod autoMergeAllowed ${Object.values(METHOD_ALLOWED).join(" ")}`);
}

const lines = (...said: (string | false)[]) => said.filter((l): l is string => !!l);
const names = (checks: Node[]) => checks.map((c) => text(c.name) ?? text(c.context) ?? "check").join(", ");

export function parseMergeStatus(output: string): MergeAnswer {
  const { pr, repository, rateLimit } = pullFrom(output);
  const { state } = githubFields(pr);
  const id = text(pr.id);
  const base = text(pr.baseRefName);
  if (!id || !base || state === undefined) throw new Error("GitHub didn’t return this PR.");
  const contexts = checkContexts(pr);
  const checks = currentChecks(nodesOf(contexts));
  const required = checks.filter((c) => c.isRequired === true);
  const failed = required.filter((c) => failedCheck(c));
  const waiting = required.filter((c) => !failedCheck(c) && !isPassed(c));
  const others = checks.filter((c) => c.isRequired !== true);
  const othersFailed = others.filter((c) => failedCheck(c));
  const othersRunning = others.filter(isRunning);
  const unresolved = nodesOf(pr.reviewThreads).filter((t) => t.isResolved === false).length;
  const queue = pr.isMergeQueueEnabled === true;
  const status = String(pr.mergeStateStatus);
  const unknown = state === "open" && status === "UNKNOWN";
  const changes = pr.reviewDecision === "CHANGES_REQUESTED" && "A reviewer requested changes.";
  const conversations = unresolved > 0 && (unresolved === 1 ? "1 review conversation isn’t resolved." : `${unresolved} review conversations aren’t resolved.`);
  const main = text((repository.defaultBranchRef as Node | null)?.name);
  // Waiting won't change these, so auto-merge can't help either.
  const never = state === "merged" ? "This PR is already merged."
    : state === "closed" ? "This PR is closed."
    : state === "draft" ? "This is a draft. Mark it ready for review on GitHub first."
    : repository.isArchived === true ? "This repository is archived."
    : !["WRITE", "MAINTAIN", "ADMIN"].includes(String(repository.viewerPermission)) ? "You don’t have write access to this repository."
    // GitHub merges a stack's PRs together, through another call.
    : pr.stack ? "This PR is part of a stack. Merge it on GitHub or with gh stack merge."
    : unknown ? "GitHub is still working out whether this can merge. Try again in a moment."
    : null;
  // An admin's merge would go around these, so they're held to here rather than left to GitHub.
  const held = lines(
    status === "DIRTY" && `It conflicts with ${base}.`,
    status === "BEHIND" && `Its branch is behind ${base}, which has to be merged into it first.`,
    failed.length > 0 && `Required checks failed: ${names(failed)}.`,
    waiting.length > 0 && `Required checks haven’t passed yet: ${names(waiting)}.`,
    pr.reviewDecision === "REVIEW_REQUIRED" && "It needs an approving review.",
    status === "BLOCKED" && changes,
  );
  const unexplained = !held.length && !["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(status);
  // The rules may or may not be about these.
  if (status === "BLOCKED" && conversations) held.push(conversations);
  if (queue) held.push(`${base} merges through a queue.`);
  else if (unexplained) held.push(`The rules for ${base} block it, and GitHub didn’t say which. Open the PR on GitHub to see.`);
  const preferred = String(repository.viewerDefaultMergeMethod).toLowerCase();
  return {
    id, state, base, queue, unknown,
    methods: MERGE_METHODS.filter((m) => repository[METHOD_ALLOWED[m]] === true).sort((a, b) => Number(b === preferred) - Number(a === preferred)),
    auto: autoOf(pr),
    head: text(pr.headRefOid)!,
    blocked: never ?? (held.join(" ") || null),
    autoBlocked: never
      ?? (queue ? null
      : repository.autoMergeAllowed !== true ? `Auto-merge is turned off in ${text(repository.nameWithOwner) ?? "the repository"}’s settings.`
      : !held.length ? "Nothing is holding it back, so merge it now."
      : pr.viewerCanEnableAutoMerge !== true ? "GitHub doesn’t let you turn on auto-merge for this PR."
      : null),
    warnings: never ? [] : lines(
      main !== null && base !== main && `It merges into ${base}, not ${main}.`,
      othersFailed.length > 0 && `Failed, but not required: ${names(othersFailed)}.`,
      othersRunning.length > 0 && `Still running, but not required: ${names(othersRunning)}.`,
      (contexts as { pageInfo?: Node } | undefined)?.pageInfo?.hasNextPage === true && "It has more than 100 checks. Only the first 100 are looked at here.",
      status !== "BLOCKED" && changes,
      status !== "BLOCKED" && conversations,
    ),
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

/** A review as sent by the app or a paired device, checked and tidied. */
export function checkReview(review: PrReview): PrReview {
  const { event, head, body, comments } = review;
  if (!REVIEW_EVENTS.includes(event) || typeof head !== "string" || !/^\w+$/.test(head) || typeof body !== "string" || !Array.isArray(comments)
    || !comments.every((c: LineComment) => typeof c?.path === "string" && c.path && typeof c.body === "string" && isLine(c.start) && isLine(c.end))) throw new Error("That isn’t a review.");
  return { event, head, body: plain(body), comments: comments.map((c) => ({ ...c, body: plain(c.body) })) };
}

/** What a review says. An approval and line comments are of their commit; a summary says the same on any. */
const saying = ({ event, head, body, comments }: PrReview) => JSON.stringify([event, (event === "approve" || comments.length > 0) && head, body, comments.map((c) => [c.path, c.start.side, c.start.line, c.end.side, c.end.line, c.body])]);

/** How often a PR GitHub is still working out is asked about again, and after how long. */
const UNKNOWN_TRIES = 3;
const UNKNOWN_MS = 1500;

export class PrActions {
  /** The last action on each PR, so one sent again after a reload waits for the first to finish and finds what it did. */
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

  /** `tried` are earlier sends of this review that GitHub didn't confirm, refused ones too. It may have some. */
  submitReview(repo: string, number: number, given: PrReview, tried: PrReview[]): Promise<PostedReview> {
    return this.alone(repo, number, async () => {
      const review = checkReview(given);
      // The latest first: if several arrived, that one says whether this review is there.
      const earlier = tried.map(checkReview).reverse();
      const before = await this.ownReviews(repo, number);
      for (const e of earlier) {
        const posted = findPosted(before.reviews, e);
        // An approval of an older commit doesn't approve this one.
        const outdated = e.event === "approve" && review.event === "approve" && e.head !== review.head && !e.comments.length;
        if (!posted || outdated) continue;
        // What was found is matched without its comments' sides and first lines, so it may be another try that differs only there.
        const same = posted.stands && earlier.every((o) => saying(o) === saying(review) || findPosted(before.reviews, o)?.url !== posted.url);
        return { url: posted.url, was: same && saying(e) === saying(review) ? "already" : "older" };
      }
      const problem = reviewProblem(review);
      if (problem) throw new Error(problem);
      if (before.pending) throw new Error("You have a review of this PR on GitHub that isn’t submitted yet. Submit or discard it there first.");
      if (before.own && review.event !== "comment") throw new Error("GitHub doesn’t let you approve or request changes on your own PR.");
      // Comments stay on the commit they were written on, but an approval counts for what's there now.
      if (review.event === "approve" && before.head !== review.head) throw moved(review.head, before.head);
      try {
        return { url: (await this.github.postReview!(repo, number, review)).url, was: "posted" };
      } catch (err) {
        const after = await this.ownReviews(repo, number).catch(() => null);
        if (!after) throw new Error(`${reasonOf(err)} Nimis couldn’t check whether GitHub got the review. Submitting it again checks first, so it won’t be posted twice.`);
        const made = findPosted(after.reviews.filter((r) => !before.reviews.some((b) => b.url === r.url)), review);
        if (!made) throw err;
        return { url: made.url, was: "posted" };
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
    const { id: _, state: _s, unknown: _u, rateLimit: _r, ...status } = await this.status(repo, number);
    return status;
  }

  merge(repo: string, number: number, { head, base, method, auto }: MergeRequest): Promise<MergeOutcome> {
    return this.alone(repo, number, async () => {
      /** What's asked for, if the PR is there already. */
      const done = (pr: MergeAnswer): MergeOutcome | null => (pr.head !== head ? null : pr.state === "merged" ? "merged" : auto ? pr.auto : null);
      const pr = await this.status(repo, number);
      const already = done(pr);
      if (already) return already;
      if (pr.head !== head) throw moved(head, pr.head);
      if (pr.base !== base) throw new Error(`This PR now merges into ${pr.base}, not ${base}. Check that’s what you want, then try again.`);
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
