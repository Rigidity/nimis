import { describe, expect, it } from "vitest";
import {
  findJiraSite,
  githubDetails,
  jiraKeyInBranch,
  type LinkContext,
  type LinkRecord,
  linksInToolCall,
  linksInUserText,
  mayLink,
  mergeLink,
  normalizeJiraSite,
  parseGitHubRemote,
  parseLinkTarget,
  shellCommands,
} from "./links";

const ctx: LinkContext = { repo: "acme/app", jiraSite: "" };
const withJira: LinkContext = { ...ctx, jiraSite: "https://acme.atlassian.net" };

const refs = (text: string, c = ctx) => linksInUserText(text, c).links.map((l) => `${l.kind} ${l.ref} ${l.role}`);
const bash = (command: string, result = "", c = ctx) => linksInToolCall({ name: "Bash", input: { command } }, result, c).links;

describe("parseGitHubRemote", () => {
  it("reads https and ssh remotes", () => {
    expect(parseGitHubRemote("https://github.com/acme/app.git")).toBe("acme/app");
    expect(parseGitHubRemote("https://github.com/acme/app")).toBe("acme/app");
    expect(parseGitHubRemote("https://token@github.com/acme/app.git")).toBe("acme/app");
    expect(parseGitHubRemote("git@github.com:acme/my.app.git")).toBe("acme/my.app");
    expect(parseGitHubRemote("ssh://git@github.com/acme/app.git\n")).toBe("acme/app");
  });

  it("ignores other hosts and local paths", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/app.git")).toBeNull();
    expect(parseGitHubRemote("/Users/me/origin.git")).toBeNull();
  });
});

describe("linksInUserText", () => {
  it("finds GitHub URLs, with PRs as implementing unless the message says review", () => {
    expect(refs("Fix https://github.com/acme/app/issues/3 and update https://github.com/acme/app/pull/4/files")).toEqual([
      "github-issue acme/app#3 implementing",
      "github-pr acme/app#4 implementing",
    ]);
    expect(refs("Please review https://github.com/acme/app/pull/4")).toEqual(["github-pr acme/app#4 reviewing"]);
    expect(refs("reviewing https://github.com/acme/app/issues/3")).toEqual(["github-issue acme/app#3 implementing"]);
    // "preview" isn't "review".
    expect(refs("preview https://github.com/acme/app/pull/4")).toEqual(["github-pr acme/app#4 implementing"]);
  });

  it("resolves #12 against the project's repository, as an issue until something says PR", () => {
    expect(refs("Work on #12 and other/lib#7")).toEqual(["github-issue other/lib#7 implementing", "github-issue acme/app#12 implementing"]);
    expect(refs("Can you review #12?")).toEqual(["github-issue acme/app#12 reviewing"]);
    expect(refs("Work on #12", { repo: null, jiraSite: "" })).toEqual([]);
  });

  it("doesn't take anchors, entities or URL fragments for references", () => {
    expect(refs("See https://github.com/acme/app/blob/main/a.ts#L12 and &#123; and a#1 and step#2")).toEqual([]);
  });

  it("counts each item once", () => {
    expect(refs("#12 https://github.com/acme/app/issues/12 #12")).toEqual(["github-issue acme/app#12 implementing"]);
  });

  it("finds Jira URLs on any site, and learns an Atlassian site from them", () => {
    const found = linksInUserText("Do https://acme.atlassian.net/browse/CLD-12 then https://jira.example.com/browse/OPS-3", ctx);
    expect(found.links.map((l) => [l.ref, l.url])).toEqual([
      ["CLD-12", "https://acme.atlassian.net/browse/CLD-12"],
      ["OPS-3", "https://jira.example.com/browse/OPS-3"],
    ]);
    expect(found.jiraSite).toBe("https://acme.atlassian.net");
  });

  it("finds bare Jira keys only once a Jira site is known", () => {
    expect(refs("Implement CLD-1234")).toEqual([]);
    expect(linksInUserText("Implement CLD-1234 please", withJira).links).toEqual([
      { kind: "jira", ref: "CLD-1234", url: "https://acme.atlassian.net/browse/CLD-1234", role: "implementing" },
    ]);
  });

  it("doesn't take standards, versions or branch names for Jira keys", () => {
    expect(refs("Use UTF-8, SHA-256 and ISO-8601; see rigidity/CLD-1-x and CLD-2.5 and cld-3", withJira)).toEqual([]);
  });
});

describe("parseLinkTarget", () => {
  it("reads every form a link can be typed in", () => {
    expect(parseLinkTarget(" https://github.com/acme/app/pull/4 ", ctx)).toMatchObject({ kind: "github-pr", ref: "acme/app#4" });
    expect(parseLinkTarget("https://github.com/acme/app/issues/4#issuecomment-1", ctx)).toMatchObject({ kind: "github-issue", ref: "acme/app#4" });
    expect(parseLinkTarget("other/lib#7", ctx)).toMatchObject({ kind: "github-issue", ref: "other/lib#7", url: "https://github.com/other/lib/issues/7" });
    expect(parseLinkTarget("#12", ctx)).toMatchObject({ ref: "acme/app#12" });
    expect(parseLinkTarget("https://acme.atlassian.net/browse/CLD-9?focusedId=1", ctx)).toEqual({
      kind: "jira",
      ref: "CLD-9",
      url: "https://acme.atlassian.net/browse/CLD-9",
    });
    expect(parseLinkTarget("cld-9", ctx)).toEqual({ kind: "jira", ref: "CLD-9", url: null });
    expect(parseLinkTarget("CLD-9", withJira)).toMatchObject({ url: "https://acme.atlassian.net/browse/CLD-9" });
  });

  it("rejects anything else", () => {
    expect(parseLinkTarget("#12", { repo: null, jiraSite: "" })).toBeNull();
    expect(parseLinkTarget("hello", ctx)).toBeNull();
    expect(parseLinkTarget("https://example.com/pull/4", ctx)).toBeNull();
  });
});

describe("Jira sites", () => {
  it("normalizes what the user types", () => {
    expect(normalizeJiraSite("acme.atlassian.net")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://ACME.atlassian.net/")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://acme.atlassian.net/browse/CLD-1")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://example.com/jira/")).toBe("https://example.com/jira");
    expect(normalizeJiraSite("  ")).toBe("");
    expect(normalizeJiraSite("not a site")).toBeNull();
    expect(normalizeJiraSite("ftp://acme.atlassian.net")).toBeNull();
  });

  it("finds an Atlassian Cloud site in text", () => {
    expect(findJiraSite('{"self":"https://Acme.atlassian.net/rest/api/3/issue/1"}')).toBe("https://acme.atlassian.net");
    expect(findJiraSite("https://acme.atlassian.network")).toBeNull();
  });
});

describe("jiraKeyInBranch", () => {
  it("takes an uppercase key, or a lowercase one in a Jira project already linked", () => {
    expect(jiraKeyInBranch("rigidity/CLD-1234-fix", new Set())).toBe("CLD-1234");
    expect(jiraKeyInBranch("nimis/cld-1234-fix-abc123", new Set(["CLD"]))).toBe("CLD-1234");
    expect(jiraKeyInBranch("nimis/fix-2-bugs-abc123", new Set(["CLD"]))).toBeNull();
    expect(jiraKeyInBranch("nimis/cld-1234-fix", new Set())).toBeNull();
    expect(jiraKeyInBranch("nimis/UTF-8-support", new Set())).toBeNull();
  });
});

describe("shellCommands", () => {
  it("splits command lines and removes quotes", () => {
    expect(shellCommands(`cd "my dir" && gh pr view 12 --json title | jq '.title'; echo $(gh issue view 3)`)).toEqual([
      ["cd", "my dir"],
      ["gh", "pr", "view", "12", "--json", "title"],
      ["jq", ".title"],
      ["echo"],
      ["gh", "issue", "view", "3"],
    ]);
  });
});

describe("gh commands", () => {
  it("links the PR a gh pr command names, with the role the subcommand implies", () => {
    expect(bash("gh pr view 12")).toMatchObject([{ kind: "github-pr", ref: "acme/app#12", url: "https://github.com/acme/app/pull/12", role: "reviewing" }]);
    expect(bash("gh pr diff 12 | head")).toMatchObject([{ role: "reviewing" }]);
    expect(bash("gh pr checkout 12")).toMatchObject([{ role: "reviewing" }]);
    expect(bash("gh pr edit 12 --body 'x'")).toMatchObject([{ role: "implementing" }]);
    expect(bash("gh pr merge 12 --squash")).toMatchObject([{ role: "implementing" }]);
    expect(bash("gh issue view 5 --comments")).toMatchObject([{ kind: "github-issue", ref: "acme/app#5", role: "implementing" }]);
  });

  it("honours -R/--repo, URLs and flags that take values", () => {
    expect(bash("gh pr view -R other/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view 12 --repo=github.com/other/lib")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view -Rother/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr review --body 'Looks good' 12 --approve")).toMatchObject([{ ref: "acme/app#12", role: "reviewing" }]);
    expect(bash("gh pr view https://github.com/x/y/pull/3", "", { repo: null, jiraSite: "" })).toMatchObject([{ ref: "x/y#3" }]);
  });

  it("ignores branch names, lists, other subcommands, and numbers with no repository to resolve them in", () => {
    expect(bash("gh pr view my-branch")).toEqual([]);
    expect(bash("gh pr view")).toEqual([]);
    expect(bash("gh pr list --limit 50")).toEqual([]);
    expect(bash("gh issue list")).toEqual([]);
    expect(bash("gh api repos/acme/app/pulls/12")).toEqual([]);
    expect(bash("gh pr view 12 -R ghe.example.com/acme/app")).toEqual([]);
    expect(bash("gh pr view 12", "", { repo: null, jiraSite: "" })).toEqual([]);
    expect(bash("echo gh pr view 12")).toEqual([]);
    expect(bash("GH_PAGER= gh pr view 12")).toMatchObject([{ ref: "acme/app#12" }]);
  });

  it("links the PR gh pr create opened, as implementing", () => {
    expect(bash('gh pr create --title "x" --body "Fixes #3"', "Creating pull request\nhttps://github.com/acme/app/pull/13\n")).toMatchObject([
      { kind: "github-pr", ref: "acme/app#13", role: "implementing" },
    ]);
    expect(bash("gh pr create --fill", "")).toEqual([]);
  });

  it("takes the title and state from what a single view printed", () => {
    expect(bash("gh pr view 12 --json title,state,isDraft", '{"title":"Fix it","state":"OPEN","isDraft":true}')).toMatchObject([
      { title: "Fix it", state: "draft" },
    ]);
    expect(bash("gh pr view 12", "title:\tFix it\nstate:\tMERGED\nauthor:\tme\n")).toMatchObject([{ title: "Fix it", state: "merged" }]);
  });
});

describe("MCP calls", () => {
  const mcp = (name: string, input: Record<string, unknown>, result = "", c = ctx) => linksInToolCall({ name, input }, result, c);

  it("links the PR or issue a GitHub MCP call names", () => {
    expect(mcp("mcp__github__pull_request_read", { owner: "o", repo: "r", pullNumber: 4, method: "get" }).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#4", role: "reviewing" },
    ]);
    expect(mcp("mcp__github__merge_pull_request", { owner: "o", repo: "r", pullNumber: 4 }).links).toMatchObject([{ role: "implementing" }]);
    expect(mcp("mcp__plugin_github_github__issue_read", { owner: "o", repo: "r", issue_number: 9 }).links).toMatchObject([
      { kind: "github-issue", ref: "o/r#9", role: "implementing" },
    ]);
    expect(mcp("mcp__github__list_pull_requests", { owner: "o", repo: "r" }).links).toEqual([]);
  });

  it("links the PR create_pull_request opened", () => {
    const result = JSON.stringify({ html_url: "https://github.com/o/r/pull/5", title: "New", state: "open", draft: false });
    expect(mcp("mcp__github__create_pull_request", { owner: "o", repo: "r", title: "New" }, result).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#5", role: "implementing", title: "New", state: "open" },
    ]);
  });

  it("links the Jira ticket an Atlassian MCP call names, and learns the site", () => {
    const result = JSON.stringify({ key: "CLD-7", self: "https://acme.atlassian.net/rest/api/3/issue/1", fields: { summary: "Do it", status: { name: "In Progress" } } });
    const found = mcp("mcp__claude_ai_Atlassian__executeRead", { name: "getJiraIssue", cloudId: "x", inputs: { issueIdOrKey: "cld-7" } }, result);
    expect(found.jiraSite).toBe("https://acme.atlassian.net");
    expect(found.links).toEqual([
      { kind: "jira", ref: "CLD-7", url: "https://acme.atlassian.net/browse/CLD-7", role: "implementing", title: "Do it", state: "In Progress" },
    ]);
    // A numeric id isn't a key.
    expect(mcp("mcp__atlassian__getJiraIssue", { issueIdOrKey: "10023" }).links).toEqual([]);
  });

  it("remembers only the calls that can link", () => {
    expect(["Bash", "mcp__github__issue_read", "mcp__claude_ai_Atlassian__getJiraIssue", "Read", "mcp__slack__post"].map(mayLink)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("githubDetails", () => {
  it("reads GitHub's states", () => {
    expect(githubDetails('{"state":"closed","merged":true}')).toEqual({ state: "merged" });
    expect(githubDetails('{"state":"closed","merged_at":"2026-01-01"}')).toEqual({ state: "merged" });
    expect(githubDetails('{"state":"CLOSED"}')).toEqual({ state: "closed" });
    expect(githubDetails("not json")).toEqual({});
  });
});

describe("mergeLink", () => {
  const fresh = { id: "new", threadId: "t", now: 2 };
  const record = (over: Partial<LinkRecord> = {}): LinkRecord => ({
    id: "l",
    threadId: "t",
    kind: "github-pr",
    ref: "o/r#1",
    url: "https://github.com/o/r/pull/1",
    role: "reviewing",
    source: "auto",
    title: null,
    state: null,
    createdAt: 1,
    updatedAt: 1,
    dismissed: false,
    ...over,
  });
  const pr = { kind: "github-pr" as const, ref: "o/r#1", url: "https://github.com/o/r/pull/1" };

  it("adds a new link, implementing unless a role was given", () => {
    expect(mergeLink(undefined, pr, "user", fresh)).toMatchObject({ change: "added", record: { id: "new", role: "implementing", source: "user" } });
    expect(mergeLink(undefined, { ...pr, role: "reviewing" }, "auto", fresh)).toMatchObject({ change: "added", record: { role: "reviewing" } });
  });

  it("lets detection upgrade its own link to implementing, never downgrade it", () => {
    expect(mergeLink(record(), { ...pr, role: "implementing" }, "auto", fresh)).toMatchObject({ change: "updated", record: { role: "implementing", updatedAt: 2 } });
    expect(mergeLink(record({ role: "implementing" }), { ...pr, role: "reviewing" }, "auto", fresh).change).toBeNull();
  });

  it("never changes the role of a link the user or an agent set", () => {
    expect(mergeLink(record({ source: "user" }), { ...pr, role: "implementing" }, "auto", fresh).change).toBeNull();
    expect(mergeLink(record({ source: "agent" }), { ...pr, role: "implementing" }, "auto", fresh).change).toBeNull();
  });

  it("never brings back a removed link on its own, but adding it by hand does", () => {
    const removed = record({ dismissed: true });
    expect(mergeLink(removed, { ...pr, role: "implementing", title: "x" }, "auto", fresh)).toEqual({ record: removed, change: null });
    expect(mergeLink(removed, pr, "agent", fresh)).toMatchObject({ change: "added", record: { dismissed: false, source: "agent", role: "reviewing" } });
  });

  it("fills in facts from any source: a PR that was an issue, a URL, a title and state", () => {
    const issue = record({ kind: "github-issue", url: "https://github.com/o/r/issues/1", source: "user" });
    expect(mergeLink(issue, { ...pr, role: "reviewing", title: "T", state: "open" }, "auto", fresh).record).toMatchObject({
      kind: "github-pr",
      url: "https://github.com/o/r/pull/1",
      role: "reviewing",
      source: "user",
      title: "T",
      state: "open",
    });
    // An issue sighting doesn't turn a PR back into an issue.
    expect(mergeLink(record(), { ...pr, kind: "github-issue", url: "https://github.com/o/r/issues/1", role: "reviewing" }, "auto", fresh).change).toBeNull();
    const jira = record({ kind: "jira", ref: "CLD-1", url: null, role: "implementing" });
    expect(mergeLink(jira, { kind: "jira", ref: "CLD-1", url: "https://a.atlassian.net/browse/CLD-1", role: "implementing" }, "auto", fresh).record.url).toBe(
      "https://a.atlassian.net/browse/CLD-1",
    );
  });

  it("makes an existing link the user's when they add it, keeping its role unless they gave one", () => {
    expect(mergeLink(record(), pr, "user", fresh)).toMatchObject({ change: "updated", record: { source: "user", role: "reviewing" } });
    expect(mergeLink(record({ source: "user" }), pr, "user", fresh).change).toBeNull();
  });
});
