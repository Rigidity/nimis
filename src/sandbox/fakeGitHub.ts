import type { GitHubState } from "@shared/types";
import type { GitHub, GitHubAnswer, GitHubItem, GitHubQuery } from "../main/github";

/** An issue or PR in the fake GitHub; a PR may have a head branch. */
export interface FakeItem extends GitHubItem {
  head?: string;
}

export interface FakeGitHubOptions {
  /** The repository the fake agent opens its PRs in. Default "octo/demo". */
  repo?: string;
  /** Start with octo/demo#12 and #21 (open PRs), as the fake agent's "link" and "mcp" triggers name them. Default false. */
  seed?: boolean;
}

/**
 * A stand-in for GitHub, so link states, PR discovery and auto-settle can be exercised without gh or
 * a network. The fake agent opens, merges and closes PRs in it ("openpr", "mergepr", "closepr"), and
 * tests change it directly.
 */
export class FakeGitHub implements GitHub {
  readonly repo: string;
  private repos = new Map<string, Map<number, FakeItem>>();
  /** Every query it was asked, oldest first. */
  readonly queries: GitHubQuery[] = [];
  /** Set to make every query fail with it, as gh does offline or logged out. */
  failWith: Error | null = null;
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
    const answer: GitHubAnswer = { items: {}, heads: {} };
    for (const n of q.numbers) {
      const item = items.get(n);
      if (item) answer.items[n] = plain(item);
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
    items.set(item.number, { ...item });
    return item;
  }

  get(repo: string, number: number): FakeItem | undefined {
    return this.repos.get(repo.toLowerCase())?.get(number);
  }

  /** Opens a PR from `head` in `repo` (the default one if not given), numbered after everything there. */
  openPr(head: string, title: string, repo = this.repo, draft = false): FakeItem {
    const items = this.repos.get(repo.toLowerCase());
    const number = Math.max(0, ...(items ? items.keys() : [])) + 1;
    return this.put(repo, { kind: "github-pr", number, title, state: draft ? "draft" : "open", head });
  }

  /** Sets the state of an issue or PR. */
  setState(repo: string, number: number, state: GitHubState): void {
    const item = this.get(repo, number);
    if (!item) throw new Error(`The fake GitHub has no ${repo}#${number}.`);
    item.state = state;
  }

  /** The open (or draft) PRs from `head`, newest first. */
  openPrsFrom(head: string, repo = this.repo): FakeItem[] {
    const items = this.repos.get(repo.toLowerCase());
    return [...(items?.values() ?? [])].filter((i) => i.head === head && (i.state === "open" || i.state === "draft")).reverse();
  }
}

function plain({ head: _, ...item }: FakeItem): GitHubItem {
  return item;
}
