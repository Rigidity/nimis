import type { GitHubState, PrStatus } from "@shared/types";
import type { IssueSummary } from "@shared/issues";
import type { BranchPr } from "@shared/types";
import { demoIssues } from "./demoIssues";
import type { IssuesQuery } from "../main/githubIssues";
import type { CommitChecks, GitHub, GitHubAnswer, GitHubItem, GitHubQuery, LivePull, NewPr } from "../main/github";

/** An issue or PR in the fake GitHub; a PR may have a head branch, and checks and reviews. */
export interface FakeItem extends Omit<GitHubItem, "pr"> {
  head?: string;
  /** Who opened it; the gh user (FAKE_VIEWER) if left out. */
  author?: string;
  /** When it last changed (ms since the epoch); when it was put, if left out. */
  updatedAt?: number;
  /** Whether this issue is assigned to the gh user. */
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
  async description(repo: string, number: number, signal: AbortSignal) {
    const { items } = await this.query({ repo, numbers: [number], heads: [] }, "", signal);
    const { state, pr } = items[number];
    const target = pr!.target!;
    const pull: LivePull = {
      number, state: state === "draft" ? "OPEN" : state.toUpperCase(),
      headRefOid: pr!.head!, baseRefOid: target.baseHead!, headRefName: target.branch, baseRefName: target.base,
      headRepository: { nameWithOwner: target.repo },
      body: this.get(repo, number)?.body ?? "",
    };
    return { pull, rateLimit: this.rateLimit ?? undefined };
  }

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
  /** Repositories (lowercase) it answers about as GitHub does about ones the gh user can't read. */
  readonly unreadable = new Set<string>();
  /** The fake clock for when items are changed; tests may set it. */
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
      this.put("octo/demo", { kind: "github-pr", number: 12, title: "Fix the parser", state: "open", ...approvedPr("fix-parser", "a", "Accepts empty lines instead of stopping at the first one.") });
      this.put("octo/demo", { kind: "github-pr", number: 20, title: "Parse quoted fields", state: "open", ...approvedPr("quoted-fields", "e", "Keeps commas inside quotes.", { number: 12, branch: "fix-parser", head: "a".repeat(40) }) });
      this.put("octo/demo", { kind: "github-pr", number: 21, title: "Speed up the importer", state: "open", ...approvedPr("fast-importer", "b", "Reads each file in batches.") });
      for (const issue of demoIssues(this.now())) this.put("octo/demo", issue);
      // So the sandbox's short list has a second page.
      this.issuesPerPage = 3;
      this.setChecks("octo/demo", "refs/heads/main", { oid: "c1", checks: "passing", failed: [], cancelled: [], running: 0 });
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
    for (const expression of q.commits ?? []) (answer.commits ??= {})[expression] = structuredClone(this.commits.get(`${q.repo.toLowerCase()} ${expression}`) ?? null);
    if (this.hold) await this.hold;
    return answer;
  }

  private commits = new Map<string, CommitChecks | null>();

  /** Sets the commit a branch ("refs/heads/main") or SHA names and its checks, or null for one that's gone. */
  setChecks(repo: string, expression: string, checks: CommitChecks | null): void {
    this.commits.set(`${repo.toLowerCase()} ${expression}`, structuredClone(checks));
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

  /** The next free issue and PR number in a repository. */
  private nextNumber(repo: string): number {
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
    const stored = { updatedAt: now, ...item };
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
  openPr(head: string, title: string, body?: string): FakeItem {
    const items = this.repos.get(this.repo.toLowerCase());
    const number = Math.max(0, ...(items ? items.keys() : [])) + 1;
    const status: PrStatus = { head: "c" + "1".padStart(39, "0"), checks: "pending", failed: [], running: 2, review: "review-required", unresolved: 0, conflicts: false, below: null };
    return this.put(this.repo, { kind: "github-pr", number, title, state: "open", head, status, ...(body && { body }) });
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

/** A PR's description, with a pinned image that isn't on GitHub, as the repository isn't either. */
export const describedPr = (repo: string, summary: string) =>
  `## Summary\n\n${summary}\n\n- [x] Tests\n- [ ] Docs\n\n![Preview](https://github.com/${repo}/blob/${"d".repeat(40)}/preview.png?raw=true)`;

/** What makes a seeded PR ready, stacked on `below` if any. Its commits, a repeated digit, aren't in the demo repository. */
const approvedPr = (branch: string, digit: string, summary: string, below?: { number: number; branch: string; head: string }) => ({
  body: describedPr("octo/demo", summary),
  status: { head: digit.repeat(40), checks: "passing", failed: [], running: 0, review: "approved", unresolved: 0, conflicts: false, below: below?.number ?? null, ...(below && { into: below.branch }),
    target: { repo: "octo/demo", branch, base: below?.branch ?? "main", baseHead: below?.head ?? "c".repeat(40) } } satisfies PrStatus,
});

function issueOf(repo: string, i: FakeItem): IssueSummary {
  return {
    ref: `${repo}#${i.number}`, number: i.number, title: i.title, state: i.state === "closed" ? "closed" : "open", author: i.author ?? FAKE_VIEWER,
    labels: i.labels ?? [], assignees: i.assigned ? [FAKE_VIEWER] : [], comments: i.comments ?? 0, updatedAt: i.updatedAt ?? 0,
  };
}

/** An item as GitHub reports it: a PR's status only while it's open. */
function plain({ head: _, status, author: _a, updatedAt: _u, assigned: _s, body: _b, labels: _l, comments: _n, ...item }: FakeItem): GitHubItem {
  if (item.kind !== "github-pr") return item;
  return { ...item, pr: item.state === "open" || item.state === "draft" ? structuredClone(status ?? NO_STATUS) : null };
}
