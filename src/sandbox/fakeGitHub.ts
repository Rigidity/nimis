import type { GitHubState, PrStatus } from "@shared/types";
import type { GitHub, GitHubAnswer, GitHubItem, GitHubQuery } from "../main/github";

/** An issue or PR in the fake GitHub; a PR may have a head branch, and checks and reviews. */
export interface FakeItem extends Omit<GitHubItem, "pr"> {
  head?: string;
  /** A PR's checks and reviews, reported while it's open; none (no checks, no reviews) if left out. */
  status?: PrStatus;
}

/** A PR with no checks and no reviews. */
const NO_STATUS: PrStatus = { head: null, checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false };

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
  readonly repo: string;
  private repos = new Map<string, Map<number, FakeItem>>();
  /** Every query it was asked, oldest first. */
  readonly queries: GitHubQuery[] = [];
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

  /** Adds or replaces an issue or PR. */
  put(repo: string, item: FakeItem): FakeItem {
    const items = this.repos.get(repo.toLowerCase()) ?? new Map<number, FakeItem>();
    this.repos.set(repo.toLowerCase(), items);
    const stored = { ...item };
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

/** An item as GitHub reports it: a PR's status only while it's open. */
function plain({ head: _, status, ...item }: FakeItem): GitHubItem {
  if (item.kind !== "github-pr") return item;
  return { ...item, pr: item.state === "open" || item.state === "draft" ? structuredClone(status ?? NO_STATUS) : null };
}
