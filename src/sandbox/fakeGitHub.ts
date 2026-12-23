import type { CheckLog, PrCheck, PrRemark, PrThread } from "@shared/prDiscussion";
import type { MergeMethod, PrReview } from "@shared/prActions";
import type { GitHubState, PrStatus } from "@shared/types";
import type { BranchPr } from "@shared/types";
import { type MergeAnswer, type OwnReview, type OwnReviews, parseMergeStatus } from "../main/prActions";
import type { DiscussionAnswer } from "../main/prDiscussion";
import type { ActivityAnswer, ActivityItem, ActivityQuery, BranchStatus, GitHub, GitHubAnswer, GitHubItem, GitHubQuery, NewPr } from "../main/github";

/** An issue or PR in the fake GitHub; a PR may have a head branch, and checks and reviews. */
export interface FakeItem extends Omit<GitHubItem, "pr"> {
  head?: string;
  /** Who opened it; the gh user (FAKE_VIEWER) if left out. */
  author?: string;
  /** When it was opened and last changed (ms since the epoch); when it was put, if left out. */
  createdAt?: number;
  updatedAt?: number;
  /** Whether the gh user is asked to review this PR, or assigned this issue. */
  reviewRequested?: boolean;
  assigned?: boolean;
  /** A PR's checks and reviews, reported while it's open; none (no checks, no reviews) if left out. */
  status?: PrStatus;
  /** A PR's review threads, and its comments and reviews. */
  threads?: PrThread[];
  remarks?: PrRemark[];
  /** What the gh user has submitted on a PR, and whether they've started a review there without submitting it. */
  reviews?: OwnReview[];
  pendingReview?: boolean;
  /** Whether a PR is set to merge by itself. */
  auto?: boolean;
}

/** A PR with no checks and no reviews. */
const NO_STATUS: PrStatus = { head: null, checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false };

/** The login the fake GitHub's gh user has. */
export const FAKE_VIEWER = "you";

export interface FakeGitHubOptions {
  /** The repository the fake agent opens its PRs in. Default "octo/demo". */
  repo?: string;
  /** Start with octo/demo#12 and #21 (open PRs), as the fake agent's "link" and "mcp" triggers name them. Default false. */
  seed?: boolean;
}

/**
 * A stand-in for GitHub, so link states, CI and review status, PR discovery and auto-settle can be
 * exercised without gh or a network. The fake agent opens, merges and closes PRs in it ("openpr",
 * "mergepr", "closepr") and plays CI, reviewers and the base branch on them ("redci", "greenci",
 * "changesreq", "approvepr", "conflictpr", "resolvepr"), and tests change it directly.
 */
export class FakeGitHub implements GitHub {
  async review(repo: string, number: number): Promise<import("../main/github").PullReview> {
    return {
      revision: `${this.get(repo, number)?.status?.head ?? "c1"}.base`,
      files: [{ path: "shipping.ts", oldPath: null, status: "modified", added: 1, removed: 1, hunks: [{ old: [1, 1], next: [1, 1] }] }],
      async read() {
        return { before: "export const fee = 8\n", after: "export const fee = 5\n" };
      },
    };
  }

  private pull(repo: string, number: number): FakeItem {
    const item = this.get(repo, number);
    if (item?.kind !== "github-pr") throw new Error(`Could not resolve to a PullRequest with the number of ${number}.`);
    return item;
  }

  private read(repo: string, number: number): FakeItem {
    if (this.failWith) throw this.failWith;
    return this.pull(repo, number);
  }

  /** Every PR whose discussion was read ("owner/repo#12"), and every check whose log was, oldest first. */
  readonly discussionReads: string[] = [];
  readonly logReads: string[] = [];

  async discussion(repo: string, number: number): Promise<DiscussionAnswer> {
    this.discussionReads.push(`${repo}#${number}`);
    await Promise.resolve();
    const item = this.read(repo, number);
    const status = item.status ?? NO_STATUS;
    const check = (id: string, name: string, state: PrCheck["state"], more: Partial<PrCheck> = {}): PrCheck => ({ id, name, state, source: "CI", url: null, summary: null, ms: null, detail: null, ...more });
    return structuredClone({
      title: item.title, state: item.state, head: status.head ?? "c1", review: status.review,
      threads: item.threads ?? [], remarks: item.remarks ?? [],
      checks: [
        ...status.failed.map((c, i) => check(String(i + 1), c.name, "failed", { url: c.url, summary: c.summary, ms: 74_000, detail: "log" })),
        ...Array.from({ length: status.running }, (_, i) => check(`r${i}`, `job ${i + 1}`, "running")),
        ...(status.checks ? [check("9", "typecheck", "passed", { ms: 21_000, detail: "log" })] : []),
      ],
      ...(this.isOwn(item) && { own: true }),
      ...(item.auto && { auto: "auto-merge" as const }),
      ...(this.rateLimit ? { rateLimit: this.rateLimit } : {}),
    });
  }

  async checkLog(repo: string, check: PrCheck): Promise<CheckLog> {
    this.logReads.push(`${repo} ${check.id}`);
    await Promise.resolve();
    if (this.failWith) throw this.failWith;
    const failed = check.state === "failed";
    return { kind: "log", cut: false, text: `Run npm run ${check.name}\n${failed ? "✗ charges the flat fee\n  expected 8, got 5\n##[error]Process completed with exit code 1.\nPost job cleanup." : "Done."}` };
  }

  private isOwn = (item: FakeItem) => (item.author ?? FAKE_VIEWER) === FAKE_VIEWER;

  /** Everything that changed a PR through postReview, merge and stopAutoMerge, oldest first. */
  readonly writes: { pr: string; did: PrReview | { head: string; method: MergeMethod | null; auto: boolean } | "stop" }[] = [];
  /** Set to make the next write fail with it: before GitHub acts on it, or after, as when the answer gets lost. */
  failWrite: { error: Error; after: boolean } | null = null;

  private write(repo: string, number: number, did: FakeGitHub["writes"][number]["did"], act: (item: FakeItem) => void): void {
    const item = this.pull(repo, number);
    const fail = this.failWrite;
    this.failWrite = null;
    if (fail && !fail.after) throw fail.error;
    act(item);
    this.writes.push({ pr: `${repo}#${number}`, did });
    if (fail) throw fail.error;
  }

  async ownReviews(repo: string, number: number): Promise<OwnReviews> {
    await Promise.resolve();
    const item = this.read(repo, number);
    return structuredClone({ head: item.status?.head ?? "c1", own: this.isOwn(item), pending: item.pendingReview === true, reviews: item.reviews ?? [] });
  }

  async postReview(repo: string, number: number, review: PrReview): Promise<{ url: string }> {
    await Promise.resolve();
    const n = this.writes.length + 1;
    const url = `https://github.com/${repo}/pull/${number}#pullrequestreview-${n}`;
    this.write(repo, number, structuredClone(review), (item) => {
      if (this.isOwn(item) && review.event !== "comment") throw new Error(`Review Can not ${review.event.replace("-", " ")} on your own pull request`);
      if (item.pendingReview) throw new Error("User can only have one pending review per pull request");
      const by = (id: string, body: string) => ({ id, author: FAKE_VIEWER, body, url, createdAt: this.now() });
      const verdict = ({ comment: "commented", approve: "approved", "request-changes": "changes-requested" } as const)[review.event];
      item.reviews = [...(item.reviews ?? []), { event: review.event, head: review.head, body: review.body, url, comments: review.comments.map((c) => ({ path: c.path, line: c.end.line, body: c.body })), total: review.comments.length }];
      if (review.body || review.event !== "comment") item.remarks = [...(item.remarks ?? []), { ...by(`mine${n}`, review.body), review: verdict }];
      item.threads = [...(item.threads ?? []), ...review.comments.map((c, i) => ({
        id: `mine${n}-${i}`, path: c.path, side: c.end.side, line: c.end.line, startLine: c.start.side === c.end.side && c.start.line !== c.end.line ? c.start.line : null, originalLine: c.end.line,
        wholeFile: false, outdated: false, resolved: false, hunk: "", comments: [by(`mine${n}-${i}-1`, c.body)],
      }))];
      item.status = { ...(item.status ?? NO_STATUS), unresolved: (item.status?.unresolved ?? 0) + review.comments.length, ...(verdict !== "commented" && { review: verdict }) };
    });
    return { url };
  }

  async mergeStatus(repo: string, number: number): Promise<MergeAnswer> {
    await Promise.resolve();
    return this.standing(repo, this.read(repo, number));
  }

  /** As GitHub would answer about merging it, with every check but "lint" required. It has no stacks or merge queues. */
  private standing(repo: string, item: FakeItem): MergeAnswer {
    const status = item.status ?? NO_STATUS;
    const run = (name: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, isRequired: name !== "lint" });
    const checks = [
      ...status.failed.map((c) => run(c.name, "FAILURE")),
      ...Array.from({ length: status.running }, (_, i) => run(`job ${i + 1}`, null)),
      ...(status.checks ? [run("typecheck", "SUCCESS")] : []),
    ];
    const held = checks.some((c) => c.isRequired && c.conclusion !== "SUCCESS") || (status.review && status.review !== "approved");
    return parseMergeStatus(JSON.stringify({ data: { repository: {
      nameWithOwner: repo, defaultBranchRef: { name: "main" }, viewerPermission: "ADMIN", viewerDefaultMergeMethod: "SQUASH", autoMergeAllowed: true, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false,
      pullRequest: {
        id: `${repo}#${item.number}`, __typename: "PullRequest", title: item.title, state: item.state === "draft" ? "OPEN" : item.state.toUpperCase(), isDraft: item.state === "draft",
        headRefOid: status.head ?? "c1", baseRefName: status.target?.base ?? "main", viewerCanEnableAutoMerge: true, autoMergeRequest: item.auto ? { mergeMethod: "SQUASH" } : null,
        mergeStateStatus: status.conflicts ? "DIRTY" : held ? "BLOCKED" : checks.some((c) => c.conclusion !== "SUCCESS") ? "UNSTABLE" : "CLEAN",
        reviewDecision: status.review && { approved: "APPROVED", "changes-requested": "CHANGES_REQUESTED", "review-required": "REVIEW_REQUIRED" }[status.review],
        reviewThreads: { nodes: Array.from({ length: status.unresolved }, () => ({ isResolved: false })) },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
      },
    } } }));
  }

  async merge(id: string, request: { head: string; method: MergeMethod | null; auto: boolean }): Promise<void> {
    await Promise.resolve();
    const [repo, number] = id.split("#");
    this.write(repo, Number(number), request, (item) => {
      if (request.head !== (item.status?.head ?? "c1")) throw new Error("Head branch was modified. Review and try the merge again.");
      // Not one the rules hold back: like GitHub, it lets an admin's merge go around them.
      const now = this.standing(repo, item);
      if (item.state !== "open" || item.status?.conflicts) throw new Error("Pull Request is not mergeable");
      if (request.method && !now.methods.includes(request.method)) throw new Error(`${request.method} merges are not allowed on this repository.`);
      if (request.auto && request.method && !now.blocked) throw new Error("Pull request is in clean status");
      if (request.auto) item.auto = true;
      else Object.assign(item, { state: "merged", auto: false });
    });
  }

  async stopAutoMerge(id: string): Promise<void> {
    await Promise.resolve();
    const [repo, number] = id.split("#");
    this.write(repo, Number(number), "stop", (item) => { item.auto = false; });
  }

  readonly repo: string;
  private repos = new Map<string, Map<number, FakeItem>>();
  /** Every query it was asked, oldest first. */
  readonly queries: GitHubQuery[] = [];
  /** Every activity query it was asked, oldest first. */
  readonly activityQueries: ActivityQuery[] = [];
  /** Each repository's default branch, by lowercase "owner/repo"; one left out has no commits. */
  private branches = new Map<string, BranchStatus>();
  /** Repositories (lowercase) it answers about as GitHub does about ones the gh user can't read. */
  readonly unreadable = new Set<string>();
  /** The fake clock for when items are opened and changed; tests may set it. */
  now: () => number = Date.now;
  /** Set to make every query fail with it, as gh does offline or logged out. */
  failWith: Error | null = null;
  /** What it says is left of the rate limit, if anything. */
  rateLimit: { remaining: number; resetAt: number } | null = null;
  /**
   * Set to say a number it doesn't have isn't found, as GitHub does. Off by default, so a number can
   * be linked before the test or the fake agent adds it.
   */
  reportsMissing = false;
  /** Set to hold answers back until it resolves, answering as things were when asked, like a slow network. */
  hold: Promise<void> | null = null;

  constructor(options: FakeGitHubOptions = {}) {
    this.repo = options.repo ?? "octo/demo";
    if (options.seed) {
      this.put("octo/demo", { kind: "github-pr", number: 12, title: "Fix the parser", state: "open" });
      this.put("octo/demo", { kind: "github-pr", number: 21, title: "Speed up the importer", state: "open", author: "dana" });
      this.setBranch("octo/demo", { branch: "main", oid: "c1", checks: "passing", failed: [], running: 0 });
    }
  }

  async query(q: GitHubQuery, _cwd: string, signal: AbortSignal): Promise<GitHubAnswer> {
    this.queries.push(q);
    await Promise.resolve();
    signal.throwIfAborted();
    if (this.failWith) throw this.failWith;
    const items = this.repos.get(q.repo.toLowerCase()) ?? new Map<number, FakeItem>();
    const answer: GitHubAnswer = { items: {}, heads: {}, ...(this.rateLimit ? { rateLimit: { ...this.rateLimit } } : {}) };
    for (const n of q.numbers) {
      const item = items.get(n);
      if (item) answer.items[n] = plain(item);
      else if (this.reportsMissing) (answer.missing ??= []).push(n);
    }
    for (const head of q.heads) {
      answer.heads[head] = [...items.values()].filter((i) => i.head === head).reverse().map(plain);
    }
    if (this.hold) await this.hold;
    return answer;
  }

  async activity(q: ActivityQuery, signal: AbortSignal): Promise<ActivityAnswer> {
    this.activityQueries.push(structuredClone(q));
    await Promise.resolve();
    signal.throwIfAborted();
    if (this.failWith) throw this.failWith;
    const answer: ActivityAnswer = { viewer: FAKE_VIEWER, repos: {}, reviewRequests: q.reviewRequests ? [] : null, assigned: q.assigned ? [] : null, ...(this.rateLimit ? { rateLimit: { ...this.rateLimit } } : {}) };
    for (const repo of q.repos) {
      // A repository it has nothing in is one GitHub can't read.
      if (this.unreadable.has(repo.toLowerCase()) || (!this.repos.has(repo.toLowerCase()) && !this.branches.has(repo.toLowerCase()))) continue;
      const items = [...(this.repos.get(repo.toLowerCase())?.values() ?? [])]
        .filter((i) => i.state === "open" || i.state === "draft")
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const branch = this.branches.get(repo.toLowerCase());
      answer.repos[repo.toLowerCase()] = {
        main: branch ? structuredClone(branch) : null,
        issues: byOpened(items.filter((i) => i.kind === "github-issue")).slice(0, 25).map((i) => activityItem(repo, i)),
        newPrs: byOpened(items.filter((i) => i.kind === "github-pr")).slice(0, 25).map((i) => activityItem(repo, i)),
        prs: items.filter((i) => i.kind === "github-pr").slice(0, 25).map((i) => activityItem(repo, i)),
      };
      for (const item of items) {
        if (item.kind === "github-pr" && item.reviewRequested) answer.reviewRequests?.push(activityItem(repo, item));
        if (item.kind === "github-issue" && item.assigned) answer.assigned?.push(activityItem(repo, item));
      }
    }
    if (this.hold) await this.hold;
    return answer;
  }

  /** Every PR opened through createPr (the header's Commit & PR), oldest first. */
  readonly createdPrs: NewPr[] = [];
  /** Set to make createPr fail with it, as gh does when GitHub refuses a PR. */
  createFailsWith: Error | null = null;

  /** The open PR from `branch` in the fake's own repository, newest first; it has no forks, so `owner` doesn't matter. */
  async branchPr(_cwd: string, branch: string, _owner: string | null, signal: AbortSignal): Promise<BranchPr | null> {
    await Promise.resolve();
    signal.throwIfAborted();
    if (this.failWith) throw this.failWith;
    const pr = [...(this.repos.get(this.repo.toLowerCase())?.values() ?? [])]
      .reverse()
      .find((i) => i.kind === "github-pr" && i.head === branch && (i.state === "open" || i.state === "draft"));
    return pr ? { number: pr.number, url: `https://github.com/${this.repo}/pull/${pr.number}`, title: pr.title } : null;
  }

  /** Opens a PR in the fake's own repository, printing its URL as gh does. */
  async createPr(_cwd: string, pr: NewPr, signal: AbortSignal): Promise<string> {
    await Promise.resolve();
    signal.throwIfAborted();
    if (this.createFailsWith) throw this.createFailsWith;
    this.createdPrs.push(structuredClone(pr));
    const number = this.nextNumber(this.repo);
    this.put(this.repo, { kind: "github-pr", number, title: pr.title, state: pr.draft ? "draft" : "open", head: pr.head.replace(/^[^:]*:/, "") });
    return `Creating pull request for ${pr.head} into ${pr.base} in ${this.repo}\n\nhttps://github.com/${this.repo}/pull/${number}`;
  }

  /** Sets a repository's default branch: its latest commit and that commit's checks. */
  setBranch(repo: string, branch: BranchStatus): void {
    this.branches.set(repo.toLowerCase(), structuredClone(branch));
  }

  getBranch(repo: string): BranchStatus | undefined {
    return this.branches.get(repo.toLowerCase());
  }

  /** The next free issue and PR number in a repository. */
  nextNumber(repo: string): number {
    return Math.max(0, ...(this.repos.get(repo.toLowerCase())?.keys() ?? [])) + 1;
  }

  /** Changes an issue or PR as someone on GitHub would, so it counts as recently updated. */
  change(repo: string, number: number, change: Partial<FakeItem>): FakeItem {
    const item = this.get(repo, number);
    if (!item) throw new Error(`The fake GitHub has no ${repo}#${number}.`);
    Object.assign(item, change, { updatedAt: this.now() });
    return item;
  }

  /** Adds or replaces an issue or PR. */
  put(repo: string, item: FakeItem): FakeItem {
    const items = this.repos.get(repo.toLowerCase()) ?? new Map<number, FakeItem>();
    this.repos.set(repo.toLowerCase(), items);
    const now = this.now();
    const stored = { createdAt: now, updatedAt: now, ...item };
    items.set(item.number, stored);
    return stored;
  }

  /** Removes an issue or PR, so GitHub no longer finds it (deleted, or out of the user's view). */
  remove(repo: string, number: number): void {
    this.repos.get(repo.toLowerCase())?.delete(number);
  }

  get(repo: string, number: number): FakeItem | undefined {
    return this.repos.get(repo.toLowerCase())?.get(number);
  }

  /** Opens a PR from `head` in its repository, numbered after everything there, with its checks running and a review required. */
  openPr(head: string, title: string): FakeItem {
    const items = this.repos.get(this.repo.toLowerCase());
    const number = Math.max(0, ...(items ? items.keys() : [])) + 1;
    const status: PrStatus = { head: "c1", checks: "pending", failed: [], running: 2, review: "review-required", unresolved: 0, conflicts: false };
    return this.put(this.repo, { kind: "github-pr", number, title, state: "open", head, status });
  }

  /** Changes a PR's checks and reviews: by the fields given, or by what a function of its status now returns. */
  setStatus(repo: string, number: number, change: Partial<PrStatus> | ((status: PrStatus) => Partial<PrStatus>)): void {
    const item = this.get(repo, number);
    if (item?.kind !== "github-pr") throw new Error(`The fake GitHub has no PR ${repo}#${number}.`);
    const status = item.status ?? NO_STATUS;
    item.status = { ...status, ...(typeof change === "function" ? change(status) : change) };
  }

  /** Sets the state of an issue or PR. */
  setState(repo: string, number: number, state: GitHubState): void {
    const item = this.get(repo, number);
    if (!item) throw new Error(`The fake GitHub has no ${repo}#${number}.`);
    item.state = state;
  }

  /** The open (or draft) PRs from `head` in its repository, newest first. */
  openPrsFrom(head: string): FakeItem[] {
    const items = this.repos.get(this.repo.toLowerCase());
    return [...(items?.values() ?? [])].filter((i) => i.head === head && (i.state === "open" || i.state === "draft")).reverse();
  }
}

/** Items most recently opened first. */
const byOpened = (items: FakeItem[]) => [...items].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

/** An item as GitHub reports it in a repository's activity. */
function activityItem(repo: string, item: FakeItem): ActivityItem {
  const out: ActivityItem = { repo, number: item.number, title: item.title, url: `https://github.com/${repo}/${item.kind === "github-pr" ? "pull" : "issues"}/${item.number}`, author: item.author ?? FAKE_VIEWER, createdAt: item.createdAt ?? 0 };
  if (item.kind === "github-pr") {
    out.head = item.status?.head ?? null;
    out.draft = item.state === "draft";
  }
  return out;
}

/** An item as GitHub reports it: a PR's status only while it's open. */
function plain({ head: _, threads: _t, remarks: _m, reviews: _v, pendingReview: _p, auto: _o, status, author: _a, createdAt: _c, updatedAt: _u, reviewRequested: _r, assigned: _s, ...item }: FakeItem): GitHubItem {
  if (item.kind !== "github-pr") return item;
  return { ...item, pr: item.state === "open" || item.state === "draft" ? structuredClone(status ?? NO_STATUS) : null };
}
