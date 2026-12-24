import { expect, it } from "vitest";
import type { IssueFilter } from "@shared/issues";
import { GitHubAsker, GitHubUnavailable } from "./github";
import { buildIssueQuery, buildIssuesQuery, IssueBrowser, type IssuesQuery, parseIssue, parseIssues } from "./githubIssues";
import { FakeGitHub } from "../sandbox/fakeGitHub";

const open: IssueFilter = { state: "open", mine: false, text: "" };
const query = (over: Partial<IssuesQuery> = {}): IssuesQuery => ({ ...open, repo: "octo/demo", after: null, ...over });
const node = (number: number, over: Record<string, unknown> = {}) => ({
  number, title: `Issue ${number}`, state: "OPEN", updatedAt: "2026-12-01T00:00:00Z", author: { login: "alice" }, repository: { nameWithOwner: "octo/demo" },
  labels: { nodes: [{ name: "bug" }] }, assignees: { nodes: [{ login: "bob" }] }, comments: { totalCount: 2 }, ...over,
});
const answer = (data: Record<string, unknown>, errors?: unknown[]) => JSON.stringify({ data: { repository: { nameWithOwner: "octo/demo", hasIssuesEnabled: true }, ...data }, errors });

it("keeps what's typed out of the query itself", () => {
  const typed = `crash" }) { x } label:bug\nnow`;
  const { query: text, variables } = buildIssuesQuery(query({ text: typed, mine: true }));
  expect(text).not.toContain("crash");
  expect(variables).toEqual({ owner: "octo", name: "demo", q: `repo:octo/demo is:issue is:open assignee:@me sort:updated-desc crash" }) { x } label:bug now` });
  expect(buildIssuesQuery(query({ state: "closed", text: "x".repeat(900) })).variables.q).toMatch(/^repo:octo\/demo is:issue is:closed .{0,230}$/);
});

it("looks up a number, on the first page only", () => {
  expect(buildIssuesQuery(query({ text: " #42 " })).query).toContain("issue(number: 42)");
  expect(buildIssuesQuery(query({ text: "42", after: "c" })).query).not.toContain("issue(number");
  expect(buildIssuesQuery(query({ text: "42", after: "c" })).variables.after).toBe("c");
  for (const text of ["99999999999", "0", "v42"]) expect(buildIssuesQuery(query({ text })).query).not.toContain("issue(number");
  expect(() => buildIssueQuery("octo/demo", 1.5)).toThrow("Choose an issue.");
});

it("reads a page, without other repositories' issues or repeats", () => {
  const page = parseIssues(query(), answer({
    rateLimit: { remaining: 10, resetAt: "2026-12-01T01:00:00Z" },
    repository: { nameWithOwner: "octo/demo", hasIssuesEnabled: true, issue: node(7, { state: "CLOSED" }) },
    search: { issueCount: 90, pageInfo: { hasNextPage: true, endCursor: "next" }, nodes: [node(7), node(8, { title: "Hid\u202eden", author: null }), node(9, { repository: { nameWithOwner: "octo/other" } }), {}] },
  }));
  expect(page).toMatchObject({ repo: "octo/demo", enabled: true, total: 90, next: "next", rateLimit: { remaining: 10 } });
  expect(page.issues.map(i => [i.ref, i.state])).toEqual([["octo/demo#7", "closed"], ["octo/demo#8", "open"]]);
  expect(page.issues[1]).toEqual({ ref: "octo/demo#8", number: 8, title: "Hidden", state: "open", author: null, labels: ["bug"], assignees: ["bob"], comments: 2, updatedAt: Date.parse("2026-12-01T00:00:00Z") });
});

it("tells turned-off issues, an unreadable repository and a failed search apart", () => {
  expect(parseIssues(query(), answer({ repository: { nameWithOwner: "octo/demo", hasIssuesEnabled: false }, search: null }))).toMatchObject({ enabled: false, issues: [], next: null });
  expect(() => parseIssues(query(), answer({ repository: null }, [{ message: "Could not resolve to a Repository.", path: ["repository"] }]))).toThrow("Could not resolve to a Repository.");
  // A number that isn't an issue is an error beside a good answer.
  const missing = { message: "No issue 5.", path: ["repository", "issue"] };
  expect(parseIssues(query({ text: "5" }), answer({ search: { issueCount: 0, nodes: [] } }, [missing])).issues).toEqual([]);
  expect(() => parseIssues(query(), answer({ search: null }, [missing, { message: "Search failed.", path: ["search"] }]))).toThrow("Search failed.");
  expect(() => parseIssues(query(), '{"message":"API rate limit exceeded"}')).toThrow("rate limit");
  expect(() => parseIssues(query(), "<html>")).toThrow("JSON");
});

it("reads one issue as a reader would see it", () => {
  const repository = (issue: unknown) => ({ repository: { nameWithOwner: "octo/demo", issue } });
  expect(parseIssue("octo/demo", 7, answer(repository(node(7, { body: "One\r\nTwo\u200b" })))).issue).toMatchObject({ ref: "octo/demo#7", body: "One\nTwo" });
  expect(() => parseIssue("octo/demo", 7, answer(repository(null), [{ message: "No issue 7.", path: ["repository", "issue"] }]))).toThrow("No issue 7.");
});

function browser() {
  const github = new FakeGitHub();
  let now = 1_000_000;
  github.now = () => now;
  for (const number of [1, 2, 3]) github.put("octo/demo", { kind: "github-issue", number, title: `Issue ${number}`, state: "open", updatedAt: number });
  const asker = new GitHubAsker(github, () => now);
  return { github, asker, issues: new IssueBrowser(github, asker, () => now), pass: (ms: number) => { now += ms; }, asked: () => github.issueQueries.length };
}

it("asks again only after a minute, or when told to", async () => {
  const { issues, pass, asked } = browser();
  await Promise.all([issues.list("octo/demo", open), issues.list("octo/demo", open)]);
  expect(asked()).toBe(1);
  await issues.list("octo/demo", { ...open, text: "issue" });
  expect(asked()).toBe(2);
  pass(59_000);
  await issues.list("octo/demo", open);
  expect(asked()).toBe(2);
  await issues.list("octo/demo", open, { refresh: true });
  expect(asked()).toBe(3);
  pass(61_000);
  await issues.list("octo/demo", open);
  expect(asked()).toBe(4);
});

it("asks less while little of the rate limit is left, and not at all once it's used up", async () => {
  const { github, issues, pass, asked, asker } = browser();
  github.rateLimit = { remaining: 500, resetAt: 1_000_000 + 3_600_000 };
  await issues.list("octo/demo", open);
  expect(asker.lowOnQuota).toBe(true);
  pass(300_000);
  await issues.list("octo/demo", open);
  expect(asked()).toBe(1);
  github.rateLimit.remaining = 0;
  await issues.list("octo/demo", open, { refresh: true });
  await expect(issues.list("octo/demo", open, { refresh: true })).rejects.toThrow("GitHub's rate limit is used up for now.");
  expect(asked()).toBe(2);
  pass(3_600_000);
  github.rateLimit = null;
  await issues.list("octo/demo", open);
  expect(asked()).toBe(3);
});

it("pages through a long list", async () => {
  const { github, issues } = browser();
  github.issuesPerPage = 2;
  const first = await issues.list("octo/demo", open);
  expect([first.issues.map(i => i.number), first.total]).toEqual([[3, 2], 3]);
  const second = await issues.list("octo/demo", open, { after: first.next });
  expect([second.issues.map(i => i.number), second.next]).toEqual([[1], null]);
  // One opened since moves the pages along, so a refresh forgets the later ones too.
  github.put("octo/demo", { kind: "github-issue", number: 4, title: "Issue 4", state: "open", updatedAt: 4 });
  await issues.list("octo/demo", open, { refresh: true });
  expect((await issues.list("octo/demo", open, { after: first.next })).issues.map(i => i.number)).toEqual([2, 1]);
});

it("keeps each filter's list apart, and always reads an issue as it is now", async () => {
  const { github, issues } = browser();
  github.put("octo/demo", { kind: "github-issue", number: 8, title: "Mine", state: "open", assigned: true });
  github.put("octo/demo", { kind: "github-issue", number: 9, title: "Done", state: "closed", body: "Before" });
  const numbers = async (filter: Partial<IssueFilter>) => (await issues.list("octo/demo", { ...open, ...filter })).issues.map(i => i.number);
  expect([await numbers({}), await numbers({ mine: true }), await numbers({ state: "closed" }), await numbers({ state: "closed", mine: true })]).toEqual([[8, 3, 2, 1], [8], [9], []]);
  expect((await issues.read("octo/demo", 9)).body).toBe("Before");
  github.get("octo/demo", 9)!.body = "After";
  expect((await issues.read("octo/demo", 9)).body).toBe("After");
});

it("searches a renamed repository under its current name", async () => {
  const { github, issues } = browser();
  const list = github.issues.bind(github);
  // As GitHub does: the old name still leads to the repository, but a search for it finds nothing.
  github.issues = async (q, signal) => q.repo === "octo/old" ? { ...(await list({ ...q, text: "nothing" }, signal)), repo: "octo/demo" } : list(q, signal);
  const page = await issues.list("octo/old", open);
  expect(page.issues.map(i => i.ref)).toEqual(["octo/demo#3", "octo/demo#2", "octo/demo#1"]);
  await issues.list("octo/old", open);
  expect(github.issueQueries.map(q => q.repo)).toEqual(["octo/old", "octo/demo"]);
  github.issuesPerPage = 2;
  const first = await issues.list("octo/old", open, { refresh: true });
  expect((await issues.list("octo/old", open, { after: first.next })).issues.map(i => i.number)).toEqual([1]);
});

it("says what to do about gh, tries again when asked, and pauses the quiet checks meanwhile", async () => {
  const { github, issues, asker } = browser();
  github.failWith = new GitHubUnavailable("gh isn't logged in (run `gh auth login`), so Nimis can't check the state of linked issues and PRs.");
  await expect(issues.list("octo/demo", open)).rejects.toThrow("gh isn't logged in. Run `gh auth login` in a terminal, then try again.");
  expect(asker.unavailable).toBe(true);
  github.failWith = new GitHubUnavailable("gh isn't installed, so Nimis can't check the state of linked issues and PRs.");
  await expect(issues.read("octo/demo", 1)).rejects.toThrow("Install the GitHub CLI");
  for (const [said, shown] of [["Bad credentials", "gh auth login"], ["Command failed: gh api graphql -f query=x", "GitHub didn't answer."], ["error connecting to api.github.com", "error connecting to api.github.com"]]) {
    github.failWith = new Error(said);
    const err = await issues.read("octo/demo", 1).catch((e: Error) => e.message);
    expect(err).toContain(shown);
    expect(err).not.toContain("query=");
  }
  github.failWith = null;
  expect((await issues.list("octo/demo", open)).issues).toHaveLength(3);
  expect(asker.unavailable).toBe(false);
});
