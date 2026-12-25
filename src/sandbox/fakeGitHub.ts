import type { GitHubState, PrStatus } from "@shared/types";
import type { IssueSummary } from "@shared/issues";
import type { BranchPr } from "@shared/types";
import { demoIssues } from "./demoIssues";
import type { IssuesQuery } from "../main/githubIssues";
import type { ActivityAnswer, ActivityItem, ActivityQuery, BranchStatus, CommitChecks, GitHub, GitHubAnswer, GitHubItem, GitHubQuery, NewPr } from "../main/github";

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
  /** An issue's text, labels and number of comments. */
  body?: string;
  labels?: string[];
  comments?: number;
  /** A PR's checks and reviews, reported while it's open; none (no checks, no reviews) if left out. */
  status?: PrStatus;
}

/** A PR with no checks and no reviews. */
const NO_STATUS: PrStatus = { head: null, checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: null };

/** The login the fake GitHub's gh user has. */
export const FAKE_VIEWER = "you";

export interface FakeGitHubOptions {
  /** The repository the fake agent opens its PRs in. Default "octo/demo". */
  repo?: string;
  /** Start with octo/demo#12 and #21 (open PRs), as the fake agent's "link" and "mcp" triggers name them, and a few issues. Default false. */
  seed?: boolean;
}

/**
 * A stand-in for GitHub, so link states, CI and review status, PR discovery and auto-settle can be
 * exercised without gh or a network. The fake agent opens, merges and closes PRs in it ("openpr",
 * "mergepr", "closepr") and plays CI, reviewers and the base branch on them ("redci", "greenci",
 * "changesreq", "approvepr", "conflictpr", "resolvepr", "stackpr"), and tests change it directly.
 */
export class FakeGitHub implements GitHub {
  async review(): Promise<import("../main/github").PullReview> {
    return {
      revision: "fixture",
      files: [{ path: "shipping.ts", oldPath: null, status: "modified", added: 1, removed: 1 }],
      async read() {
        return { before: "export const fee = 8\n", after: "export const fee = 5\n" };
      },
    };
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
      this.put("octo/demo", { kind: "github-pr", number: 21, title: "Speed up the importer", state: "open" });
      for (const issue of demoIssues(this.now())) this.put("octo/demo", issue);
      // So the sandbox's short list has a second page.
      this.issuesPerPage = 3;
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
    for (const expression of q.commits ?? []) (answer.commits ??= {})[expression] = structuredClone(this.checksAt(q.repo, expression));
    if (this.hold) await this.hold;
    return answer;
  }

  private commits = new Map<string, CommitChecks | null>();

  /** Sets the commit a branch ("refs/heads/main") or SHA names and its checks, or null for one that's gone. */
  setChecks(repo: string, expression: string, checks: CommitChecks | null): void {
    this.commits.set(`${repo.toLowerCase()} ${expression}`, structuredClone(checks));
  }

  private checksAt(repo: string, expression: string): CommitChecks | null {
    const set = this.commits.get(`${repo.toLowerCase()} ${expression}`);
    const main = this.getBranch(repo);
    if (set !== undefined || !main || expression !== `refs/heads/${main.branch}`) return set ?? null;
    return { oid: main.oid, checks: main.checks, failed: main.failed.map((c) => c.name), cancelled: [], running: main.running };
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

  /** Every page of issues it was asked for, oldest first. */
  readonly issueQueries: IssuesQuery[] = [];
  /** Repositories (lowercase) with issues turned off. */
  readonly issuesOff = new Set<string>();
  issuesPerPage = 50;

  /** Finds text in titles and bodies, and the label: qualifier. */
  async issues(q: IssuesQuery, signal: AbortSignal) {
    this.issueQueries.push(structuredClone(q));
    const items = await this.issuesIn(q.repo, signal);
    const words = q.text.toLowerCase().split(/\s+/).filter(Boolean);
    const found = items
      .filter((i) => words[0] === `#${i.number}` || (i.state === q.state && (!q.mine || i.assigned) &&
        words.every((w) => w.startsWith("label:") ? i.labels?.some((l) => l.toLowerCase() === w.slice(6)) : `${i.title} ${i.body}`.toLowerCase().includes(w))))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const start = Number(q.after ?? 0), end = start + this.issuesPerPage;
    const enabled = !this.issuesOff.has(q.repo.toLowerCase());
    if (this.hold) await this.hold;
    return {
      repo: q.repo, enabled, issues: enabled ? found.slice(start, end).map((i) => issueOf(q.repo, i)) : [], total: enabled ? found.length : 0,
      next: enabled && end < found.length ? String(end) : null, ...(this.rateLimit && { rateLimit: { ...this.rateLimit } }),
    };
  }

  async issue(repo: string, number: number, signal: AbortSignal) {
    const item = (await this.issuesIn(repo, signal)).find((i) => i.number === number);
    if (!item) throw new Error(`Could not resolve to an Issue with the number of ${number}.`);
    return { issue: { ...issueOf(repo, item), body: item.body ?? "" }, ...(this.rateLimit && { rateLimit: { ...this.rateLimit } }) };
  }

  private async issuesIn(repo: string, signal: AbortSignal): Promise<FakeItem[]> {
    await Promise.resolve();
    signal.throwIfAborted();
    if (this.failWith) throw this.failWith;
    if (this.unreadable.has(repo.toLowerCase())) throw new Error(`Could not resolve to a Repository with the name '${repo}'.`);
    return [...(this.repos.get(repo.toLowerCase())?.values() ?? [])].filter((i) => i.kind === "github-issue");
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
    const status: PrStatus = { head: "c1", checks: "pending", failed: [], running: 2, review: "review-required", unresolved: 0, conflicts: false, below: null };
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

function issueOf(repo: string, i: FakeItem): IssueSummary {
  return {
    ref: `${repo}#${i.number}`, number: i.number, title: i.title, state: i.state === "closed" ? "closed" : "open", author: i.author ?? FAKE_VIEWER,
    labels: i.labels ?? [], assignees: i.assigned ? [FAKE_VIEWER] : [], comments: i.comments ?? 0, updatedAt: i.updatedAt ?? 0,
  };
}

/** An item as GitHub reports it: a PR's status only while it's open. */
function plain({ head: _, status, author: _a, createdAt: _c, updatedAt: _u, reviewRequested: _r, assigned: _s, body: _b, labels: _l, comments: _n, ...item }: FakeItem): GitHubItem {
  if (item.kind !== "github-pr") return item;
  return { ...item, pr: item.state === "open" || item.state === "draft" ? structuredClone(status ?? NO_STATUS) : null };
}
