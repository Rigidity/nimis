// Listing a repository's GitHub issues for the project tasks page: the queries, what GitHub answers, and
// a short cache. Only asked when the user opens, filters or refreshes the page, never on a timer.

import type { Issue, IssueFilter, IssuePage, IssueSummary } from "@shared/issues";
import { visibleText } from "@shared/issues";
import { type GitHub, type GitHubAsker, GitHubUnavailable, isIssueNumber, nodesOf, parseJson, type Quota, rateLimitOf } from "./github";
import { githubFields } from "./links";

export interface IssuesQuery extends IssueFilter {
  repo: string;
  /** Where the page starts (IssuePage.next); null for the first. */
  after: string | null;
}

type WithQuota<T> = T & { rateLimit?: Quota };
type Node = Record<string, unknown>;

const PAGE = 50;
/** GitHub rejects a search query longer than this. */
const SEARCH_MAX_CHARS = 256;
const FIELDS =
  "number title state updatedAt author { login } repository { nameWithOwner } labels(first: 10) { nodes { name } } assignees(first: 5) { nodes { login } } comments { totalCount }";

/**
 * The query for a page of issues. What the user typed is only ever a variable, so it can't change the
 * query, though GitHub reads its search qualifiers. A number is looked up as an issue too, since a
 * search only finds it in text.
 */
export function buildIssuesQuery(q: IssuesQuery): { query: string; variables: Record<string, string> } {
  const [owner, name] = q.repo.split("/");
  const base = [`repo:${q.repo}`, "is:issue", `is:${q.state === "closed" ? "closed" : "open"}`, ...(q.mine ? ["assignee:@me"] : []), "sort:updated-desc"].join(" ");
  const words = q.text.replace(/\s+/g, " ").trim();
  const variables: Record<string, string> = { owner, name, q: `${base} ${words}`.slice(0, SEARCH_MAX_CHARS).trim() };
  const number = Number(/^#?(\d+)$/.exec(words)?.[1]);
  const named = !q.after && isIssueNumber(number) ? ` issue(number: ${number}) { ${FIELDS} }` : "";
  if (q.after) variables.after = q.after;
  return {
    query:
      `query($owner: String!, $name: String!, $q: String!${q.after ? ", $after: String!" : ""}) { rateLimit { remaining resetAt } ` +
      `repository(owner: $owner, name: $name) { nameWithOwner hasIssuesEnabled${named} } ` +
      `search(type: ISSUE, first: ${PAGE}, query: $q${q.after ? ", after: $after" : ""}) { issueCount pageInfo { hasNextPage endCursor } nodes { ... on Issue { ${FIELDS} } } } }`,
    variables,
  };
}

export function buildIssueQuery(repo: string, number: number): { query: string; variables: Record<string, string> } {
  if (!isIssueNumber(number)) throw new Error("Choose an issue.");
  const [owner, name] = repo.split("/");
  return {
    query: `query($owner: String!, $name: String!) { rateLimit { remaining resetAt } repository(owner: $owner, name: $name) { nameWithOwner issue(number: ${number}) { ${FIELDS} body } } }`,
    variables: { owner, name },
  };
}

const named = (v: unknown, key: string) => nodesOf(v).flatMap(n => typeof n[key] === "string" ? [visibleText(n[key])] : []);

function issueFrom(node: Node | null | undefined): IssueSummary | null {
  const { title, state } = githubFields(node ?? {});
  const repo = (node?.repository as Node | null | undefined)?.nameWithOwner;
  if (!node || typeof node.number !== "number" || typeof repo !== "string" || !title || (state !== "open" && state !== "closed")) return null;
  const author = (node.author as Node | null | undefined)?.login;
  return {
    ref: `${repo}#${node.number}`,
    number: node.number,
    title: visibleText(title),
    state,
    author: typeof author === "string" ? author : null,
    labels: named(node.labels, "name"),
    assignees: named(node.assignees, "login"),
    comments: Number((node.comments as Node | null | undefined)?.totalCount) || 0,
    updatedAt: Date.parse(String(node.updatedAt)) || 0,
  };
}

/** The answer's data, and its repository, which GitHub leaves out with a reason when the gh user can't read it. */
function read(repo: string, output: string) {
  const body = parseJson<{ data?: Record<string, Node | null> | null; errors?: { message?: unknown; path?: unknown }[]; message?: unknown }>(output);
  const said = (path?: string) => body.errors?.find(e => !path || (Array.isArray(e.path) && e.path[0] === path))?.message ?? body.message;
  const repository = body.data?.repository;
  if (!repository) throw new Error(String(said() ?? `Couldn't read ${repo}.`));
  const rateLimit = rateLimitOf(body.data?.rateLimit);
  return { data: body.data!, repository, said, name: String(repository.nameWithOwner ?? repo), ...(rateLimit && { quota: { rateLimit } }) };
}

export function parseIssues(q: IssuesQuery, output: string): WithQuota<Omit<IssuePage, "checkedAt">> {
  const { data, repository, said, name, quota } = read(q.repo, output);
  const enabled = repository.hasIssuesEnabled !== false;
  const search = data.search;
  if (!search && enabled) throw new Error(String(said("search") ?? "GitHub didn't answer the search."));
  const seen = new Set<number>();
  // What the user typed can widen the search to other repositories, whose issues aren't this project's.
  const issues = [repository.issue as Node | null | undefined, ...nodesOf(search)].flatMap(node => {
    const issue = issueFrom(node);
    if (!issue || issue.ref.toLowerCase() !== `${name}#${issue.number}`.toLowerCase() || seen.has(issue.number)) return [];
    seen.add(issue.number);
    return [issue];
  });
  const page = search?.pageInfo as Node | null | undefined;
  return {
    ...quota,
    repo: name,
    enabled,
    issues,
    total: Math.max(Number(search?.issueCount) || 0, issues.length),
    next: page?.hasNextPage === true && typeof page.endCursor === "string" ? page.endCursor : null,
  };
}

export function parseIssue(repo: string, number: number, output: string): WithQuota<{ issue: Issue }> {
  const { repository, said, quota } = read(repo, output);
  const node = repository.issue as Node | null | undefined;
  const summary = issueFrom(node);
  if (!summary) throw new Error(String(said("repository") ?? `Couldn't read #${number}.`));
  return { ...quota, issue: { ...summary, body: visibleText(typeof node!.body === "string" ? node!.body : "") } };
}

/** How long an answer is shown again without asking, and while little of the rate limit is left. */
const FRESH_MS = 60_000;
const LOW_QUOTA_FRESH_MS = 600_000;
const MAX_KEPT = 50;

/** What a failed look means to the user who's waiting for it. */
function explain(err: unknown): Error {
  if (err instanceof GitHubUnavailable) {
    return new Error(/logged in/.test(err.message) ? "gh isn't logged in. Run `gh auth login` in a terminal, then try again." : "Install the GitHub CLI (gh) and run `gh auth login` to see issues here.");
  }
  const said = err instanceof Error ? err.message : String(err);
  if (/bad credentials|HTTP 401/i.test(said)) return new Error("GitHub didn't accept gh's login. Run `gh auth login` in a terminal, then try again.");
  // Node's message for a gh that timed out, with the whole command in it.
  if (/^Command failed/.test(said)) return new Error("GitHub didn't answer. Check your connection, then try again.");
  if (/rate limit/i.test(said)) return new Error("GitHub's rate limit is used up for now. Try again later.");
  return new Error(said);
}

/** Answers the project tasks page, keeping what GitHub said for a minute so moving between filters costs nothing. */
export class IssueBrowser {
  private kept = new Map<string, { at: number; answer: Promise<unknown> }>();

  constructor(private github: GitHub, private asker: GitHubAsker, private now: () => number) {}

  async list(repo: string, filter: IssueFilter, { after = null, refresh = false }: { after?: string | null; refresh?: boolean } = {}): Promise<IssuePage> {
    const ask = (name: string) => {
      const q: IssuesQuery = { repo: name, state: filter.state, mine: filter.mine, text: filter.text, after };
      const list = JSON.stringify({ ...q, after: null });
      // Later pages were counted from the first one as it was.
      if (refresh && !after) for (const key of this.kept.keys()) if (key.startsWith(list)) this.kept.delete(key);
      return this.keep(list + (after ?? ""), refresh, async signal => {
        if (!this.github.issues) throw new Error("GitHub issues aren't available here.");
        return { ...(await this.github.issues(q, signal)), checkedAt: this.now() };
      });
    };
    const page = await ask(repo);
    // GitHub answers for a renamed repository, but a search under its old name finds nothing.
    return page.repo.toLowerCase() === repo.toLowerCase() ? page : ask(page.repo);
  }

  /** One issue with its text, always as it is now: it's about to be sent. */
  async read(repo: string, number: number): Promise<Issue> {
    return (await this.look(async signal => {
      if (!this.github.issue) throw new Error("GitHub issues aren't available here.");
      return this.github.issue(repo, number, signal);
    })).issue;
  }

  private look<T extends { rateLimit?: Quota }>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.asker.lookUp(ask).catch((err: unknown) => {
      throw explain(err);
    });
  }

  private keep<T extends { rateLimit?: Quota }>(key: string, refresh: boolean, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const kept = this.kept.get(key);
    if (kept && !refresh && this.now() - kept.at < (this.asker.lowOnQuota ? LOW_QUOTA_FRESH_MS : FRESH_MS)) return kept.answer as Promise<T>;
    const answer = this.look(ask);
    answer.catch(() => {
      if (this.kept.get(key)?.answer === answer) this.kept.delete(key);
    });
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), answer });
    for (const old of this.kept.keys()) {
      if (this.kept.size <= MAX_KEPT) break;
      this.kept.delete(old);
    }
    return answer;
  }
}
