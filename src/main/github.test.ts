import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { buildQuery, GhCli, type GitHub, type GitHubAnswer, GitHubAsker, type GitHubQuery, GitHubUnavailable, parseAnswer } from "./github";

/** What gh printed for a query like buildQuery's against cli/cli (numbers 1 and 99999999, branch "trunk"), shortened. */
const CLI_OUTPUT = JSON.stringify({
  data: {
    viewer: { login: "Me" },
    repository: {
      n1: { __typename: "PullRequest", number: 1, title: "interactive pr list", state: "MERGED", isDraft: false },
      n99999999: null,
      h0: {
        nodes: [
          { number: 15005, title: "Someone's fork", state: "CLOSED", isDraft: false, headRepositoryOwner: { login: "stranger" } },
          { number: 14000, title: "Mine, from my fork", state: "OPEN", isDraft: true, headRepositoryOwner: { login: "me" } },
          { number: 13000, title: "From the repository itself", state: "OPEN", isDraft: false, headRepositoryOwner: { login: "cli" } },
          { number: 12000, title: "From a deleted fork", state: "OPEN", isDraft: false, headRepositoryOwner: null },
        ],
      },
    },
  },
  errors: [{ type: "NOT_FOUND", path: ["repository", "n99999999"], message: "Could not resolve to an issue or pull request with the number of 99999999." }],
});

/** What an open PR with no checks and no reviews reads as. */
const NO_STATUS = { head: null, checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: null };

describe("buildQuery", () => {
  it("asks for each number and branch, passing names only as variables", () => {
    const { query, variables } = buildQuery({ repo: "acme/app", numbers: [12, 3], heads: ['x") { evil }', "main"] });
    expect(variables).toEqual({ owner: "acme", name: "app", h0: 'x") { evil }', h1: "main" });
    expect(query).toContain("n12: issueOrPullRequest(number: 12)");
    expect(query).toContain("n3: issueOrPullRequest(number: 3)");
    expect(query).toContain("h1: pullRequests(headRefName: $h1,");
    expect(query).toContain("headRefOid headRefName headRepository { nameWithOwner } baseRefName baseRefOid baseRepository { nameWithOwner defaultBranchRef { name } } baseRef { associatedPullRequests(first: 100, states: OPEN) { nodes { number repository { nameWithOwner } } } } mergeable");
    // Without these, checks a newer run replaced count again (see currentChecks).
    // The newest threads: a PR can have more than one page, and the first ones are usually resolved.
    expect(query).toMatch(/reviewThreads\(last: \d+\)/);
    expect(query).toContain("pageInfo { hasNextPage }");
    expect(query).toContain("on CheckRun { databaseId name");
    expect(query).toContain("checkSuite { databaseId conclusion app { slug } workflowRun { runNumber event workflow { databaseId } } }");
    expect(query).toContain("targetUrl createdAt }");
    expect(query).toMatch(/commits\(last: 1\) \{ nodes \{ commit \{ oid statusCheckRollup .* checkSuites\(first: 100\)/);
    expect(query).not.toContain("evil");
    expect(query).toMatch(/^query\(\$owner: String!, \$name: String!, \$h0: String!, \$h1: String!\) \{ rateLimit \{ remaining resetAt \} viewer \{ login \} repository\(owner: \$owner, name: \$name\)/);
  });

  it("refuses anything but a positive whole number", () => {
    expect(() => buildQuery({ repo: "a/b", numbers: [1.5], heads: [] })).toThrow();
    expect(() => buildQuery({ repo: "a/b", numbers: [0], heads: [] })).toThrow();
  });
});

describe("a commit's checks", () => {
  const q = { repo: "a/b", numbers: [], heads: [], commits: ["refs/heads/main", "abc", "slow"] };
  const run = (name: string, id: number, over: object = {}) => ({ __typename: "CheckRun", databaseId: id, name, status: "COMPLETED", conclusion: "SUCCESS",
    checkSuite: { databaseId: id, app: { slug: "github-actions" }, workflowRun: { event: "push", workflow: { databaseId: 1 } } }, ...over });
  const read = (nodes: object[], state = "FAILURE", hasNextPage = false) => parseAnswer({ ...q, commits: ["abc"] }, JSON.stringify({ data: { repository: {
    c0: { oid: "abcdef", statusCheckRollup: { state, contexts: { pageInfo: { hasNextPage }, nodes } } } } } })).commits!.abc;

  it("is asked for by a name passed only as a variable", () => {
    const { query, variables } = buildQuery({ ...q, commits: ['x") { evil }'] });
    expect(variables).toEqual({ owner: "a", name: "b", c0: 'x") { evil }' });
    expect(query).toContain("$c0: String!");
    expect(query).toContain("c0: object(expression: $c0) { ... on Commit { oid statusCheckRollup {");
    expect(query).toContain("checkSuites(first: 100) { pageInfo { hasNextPage } nodes { status workflowRun { __typename } } }");
  });

  it("associates only a unique open PR at this SHA in this repository", () => {
    const pr = { number: 2, headRefOid: "abcdef", repository: { nameWithOwner: "A/B" }, state: "OPEN" };
    const pull = (...nodes: object[]) => parseAnswer(q, JSON.stringify({ data: { repository: {
      c1: { oid: "abcdef", associatedPullRequests: { nodes } },
    } } })).commits!.abc?.pull;
    expect(pull(pr)).toBe(2);
    expect(pull(pr, { ...pr, number: 3 })).toBeUndefined();
    expect(pull({ ...pr, state: "MERGED" })).toBeUndefined();
    expect(pull({ ...pr, headRefOid: "def" })).toBeUndefined();
    expect(pull({ ...pr, repository: { nameWithOwner: "other/b" } })).toBeUndefined();
  });

  it("waits even without a rollup and only passes once all workflow suites are accounted for", () => {
    const readSuites = (status: string, hasNextPage: boolean, success: boolean) => {
      const checkSuites = { pageInfo: { hasNextPage }, nodes: [{ status, workflowRun: { __typename: "WorkflowRun" } }] };
      const c0 = { oid: "abcdef", checkSuites, statusCheckRollup: success ? { state: "SUCCESS" } : null };
      return parseAnswer(q, JSON.stringify({ data: { repository: { c0 } } })).commits!["refs/heads/main"]?.checks;
    };
    expect(readSuites("QUEUED", false, false)).toBe("pending");
    expect(readSuites("COMPLETED", true, true)).toBe("pending");
    expect(readSuites("COMPLETED", false, true)).toBe("passing");
  });

  it("keeps cancellations uncertain with unseen suites and waits for a visible rerun", () => {
    const read = (status: string, hasNextPage: boolean, extra: object[] = []) => {
      const checkSuites = { pageInfo: { hasNextPage }, nodes: [{ status, workflowRun: { __typename: "WorkflowRun" } }] };
      const nodes = [run("test", 1, { conclusion: "CANCELLED" }), ...extra];
      const c0 = { oid: "abcdef", checkSuites, statusCheckRollup: { state: "FAILURE", contexts: { nodes } } };
      return parseAnswer(q, JSON.stringify({ data: { repository: { c0 } } })).commits!["refs/heads/main"];
    };
    expect(read("COMPLETED", true)).toMatchObject({ checks: "failing", uncertain: true });
    expect(read("QUEUED", false)).toMatchObject({ checks: "pending" });
    expect(read("QUEUED", true, [run("lint", 2, { conclusion: "FAILURE" })])).toMatchObject({ checks: "failing", failed: ["lint"] });
  });

  it("tells a missing commit from one GitHub failed to read", () => {
    const answer = parseAnswer(q, JSON.stringify({ data: { repository: { c0: { oid: "abcdef", statusCheckRollup: null }, c1: null, c2: null } },
      errors: [{ message: "timeout", path: ["repository", "c2", "statusCheckRollup"] }] }));
    expect(answer.commits).toEqual({ "refs/heads/main": { oid: "abcdef", checks: null, failed: [], cancelled: [], running: 0 }, abc: null });
  });

  it("still reports failures alongside a deployment waiting for approval", () => {
    const checkSuites = { nodes: [{ status: "WAITING", workflowRun: { __typename: "WorkflowRun" } }] };
    const nodes = [run("test", 1, { conclusion: "FAILURE" }), run("deploy", 2, { status: "WAITING", conclusion: null })];
    const c0 = { oid: "abcdef", checkSuites, statusCheckRollup: { state: "FAILURE", contexts: { nodes } } };
    expect(parseAnswer(q, JSON.stringify({ data: { repository: { c0 } } })).commits!["refs/heads/main"])
      .toMatchObject({ checks: "failing", failed: ["test"], running: 0 });
  });

  it("keeps cancelled checks apart from failed ones, without runs a newer one replaced", () => {
    expect(read([run("lint", 1, { conclusion: "CANCELLED" }), run("lint", 2), run("test", 3, { conclusion: "FAILURE" }), run("e2e", 4, { conclusion: "CANCELLED" }),
      { __typename: "StatusContext", context: "legacy", state: "ERROR", createdAt: "2026-01-01T00:00:00Z" }]))
      .toEqual({ oid: "abcdef", checks: "failing", failed: ["test", "legacy"], cancelled: ["e2e"], running: 0 });
    expect(read([run("e2e", 4, { conclusion: "CANCELLED" })], "FAILURE", true)).toEqual({ oid: "abcdef", checks: "failing", failed: [], cancelled: ["e2e"], running: 0, more: true });
  });
});

describe("parseAnswer", () => {
  const q = { repo: "cli/cli", numbers: [1, 99999999], heads: ["trunk"] };

  it("requires a live head repository and both revisions for conflict work", () => {
    const answer = (headRepository: { nameWithOwner: string } | null) => {
      const n1 = { __typename: "PullRequest", number: 1, state: "OPEN", title: "Change", isDraft: false,
        headRefName: "topic", headRepository, headRefOid: "head", baseRefName: "main", baseRefOid: "base", mergeable: "CONFLICTING" };
      return parseAnswer({ repo: q.repo, numbers: [1], heads: [] }, JSON.stringify({ data: { repository: { n1 } } })).items[1]?.pr;
    };
    expect(answer({ nameWithOwner: q.repo })).toMatchObject({
      head: "head", conflicts: true, target: { repo: q.repo, branch: "topic", base: "main", baseHead: "base" },
    });
    expect(answer(null)?.target).toBeUndefined();
  });

  it("says which open PR one is stacked on, and which branch it merges into", () => {
    const read = (baseRefName: string | undefined, baseRef: object | null) => {
      const n1 = { __typename: "PullRequest", number: 1, state: "OPEN", title: "Change", isDraft: false, baseRefName, baseRepository: { nameWithOwner: "cli/cli", defaultBranchRef: { name: "main" } }, baseRef };
      const { below, into } = parseAnswer({ repo: q.repo, numbers: [1], heads: [] }, JSON.stringify({ data: { repository: { n1 } } })).items[1]!.pr!;
      return [below, into];
    };
    const from = (...prs: [number, string?][]) => ({ associatedPullRequests: { nodes: prs.map(([number, nameWithOwner = "cli/cli"]) => ({ number, repository: { nameWithOwner } })) } });
    expect([read("lower", from([7])), read("lower", from()), read("lower", null)]).toEqual([[7, "lower"], [null, "lower"], [null, "lower"]]);
    // A fork can have a PR from the same branch.
    expect([read("lower", from([1, "me/cli"], [7])), read("lower", from([1, "me/cli"]))]).toEqual([[7, "lower"], [null, "lower"]]);
    // A release PR from the default branch isn't below everything that merges into it.
    expect(read("main", from([9]))).toEqual([null, undefined]);
    expect(read(undefined, from([7]))).toEqual([undefined, undefined]);
  });

  it("reads states and kinds, leaves out numbers GitHub doesn't know, and keeps only the repository's or the user's branch PRs", () => {
    expect(parseAnswer(q, CLI_OUTPUT)).toEqual({
      items: { 1: { kind: "github-pr", number: 1, title: "interactive pr list", state: "merged", pr: null } },
      missing: [99999999],
      heads: {
        trunk: [
          { kind: "github-pr", number: 14000, title: "Mine, from my fork", state: "draft", pr: NO_STATUS },
          { kind: "github-pr", number: 13000, title: "From the repository itself", state: "open", pr: NO_STATUS },
        ],
      },
    });
  });

  it("counts a number as missing only when GitHub says it isn't found", () => {
    const timedOut = JSON.stringify({
      data: { viewer: { login: "me" }, repository: { n5: null, n6: null } },
      errors: [
        { type: "TIMEOUT", path: ["repository", "n5"], message: "Timeout on validation of query" },
        { type: "NOT_FOUND", path: ["repository", "n6"], message: "Could not resolve to an issue or pull request with the number of 6." },
      ],
    });
    expect(parseAnswer({ repo: "a/b", numbers: [5, 6], heads: [] }, timedOut)).toEqual({ items: {}, heads: {}, missing: [6] });
  });

  it("reads an open PR's checks and reviews", () => {
    const pr = {
      __typename: "PullRequest",
      number: 7,
      title: "Retry",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc",
      reviewDecision: "CHANGES_REQUESTED",
      reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }] },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                  nodes: [
                    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", title: "2 failed", summary: "x".repeat(400), detailsUrl: "https://ci/1" },
                    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", title: null, summary: null, detailsUrl: "https://ci/2" },
                    { __typename: "CheckRun", name: "slow", status: "IN_PROGRESS", conclusion: null, title: null, summary: null, detailsUrl: null },
                    { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "TIMED_OUT", title: "", summary: null, detailsUrl: null },
                    { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", description: "Broke", targetUrl: "https://legacy/3" },
                    { __typename: "StatusContext", context: "ci/ok", state: "SUCCESS", description: null, targetUrl: null },
                    { __typename: "StatusContext", context: "ci/queued", state: "PENDING", description: null, targetUrl: null },
                    // Waiting on something that may never come: not running.
                    { __typename: "CheckRun", name: "later", status: "PENDING", conclusion: null, title: null, summary: null, detailsUrl: null },
                    { __typename: "CheckRun", name: "deploy", status: "WAITING", conclusion: null, title: null, summary: null, detailsUrl: null },
                    { __typename: "StatusContext", context: "ci/required", state: "EXPECTED", description: null, targetUrl: null },
                  ],
                },
              },
            },
          },
        ],
      },
    };
    const item = parseAnswer({ repo: "a/b", numbers: [7], heads: [] }, JSON.stringify({ data: { repository: { n7: pr } } })).items[7];
    expect(item.pr).toMatchObject({ head: "abc", checks: "failing", running: 3, review: "changes-requested", unresolved: 2, conflicts: null });
    expect(item.pr!.failed.map((c) => [c.name, c.url])).toEqual([["test", "https://ci/1"], ["e2e", null], ["ci/legacy", "https://legacy/3"]]);
    expect(item.pr!.failed[0].summary).toMatch(/^2 failed: x+…$/);
    expect(item.pr!.failed[0].summary).toHaveLength(300);
    expect(item.pr!.failed[1].summary).toBeNull();
    expect(item.pr!.failed[2].summary).toBe("Broke");
    // Pending, approved, and a commit with no checks at all.
    const answer = (over: object) => parseAnswer({ repo: "a/b", numbers: [7], heads: [] }, JSON.stringify({ data: { repository: { n7: { ...pr, ...over } } } })).items[7].pr;
    expect(answer({ reviewDecision: "APPROVED", headRefOid: "d", commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING", contexts: { nodes: [] } } } }] } })).toEqual({
      head: "d",
      checks: "pending",
      failed: [],
      running: 0,
      review: "approved",
      unresolved: 2,
      conflicts: null,
    });
    // Checks of the commit before, which GitHub can still give just after a push, aren't the head's.
    const lagging = (oid: string) => answer({ headRefOid: "new", commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] } })?.checks;
    expect([lagging("old"), lagging("new")]).toEqual(["pending", "passing"]);
    // An Actions workflow that hasn't started has nothing in GitHub's rollup yet, unlike an app that never reports.
    const suite = (status: string, workflowRun: object | null, state: string | null = "SUCCESS") => answer({ headRefOid: "new", commits: { nodes: [{ commit: { oid: "new",
      statusCheckRollup: state && { state, contexts: { nodes: [] } }, checkSuites: { nodes: [{ status, workflowRun }] } } }] } })?.checks;
    expect([suite("QUEUED", {}), suite("QUEUED", {}, null), suite("QUEUED", {}, "FAILURE"), suite("QUEUED", null), suite("COMPLETED", {})]).toEqual(["pending", "pending", "failing", "passing", "passing"]);
    // Whether it conflicts with its base; UNKNOWN (or nothing) while GitHub works it out.
    expect(answer({ mergeable: "CONFLICTING" })?.conflicts).toBe(true);
    expect(answer({ mergeable: "MERGEABLE" })?.conflicts).toBe(false);
    expect(answer({ mergeable: "UNKNOWN" })?.conflicts).toBeNull();
    expect(answer({ reviewDecision: null, reviewThreads: null, headRefOid: "e", commits: null })).toEqual({ ...NO_STATUS, head: "e" });
    // A closed PR has none.
    expect(answer({ state: "CLOSED" })).toBeNull();
  });

  describe("checks a newer run replaced", () => {
    const run = (name: string, suite: number, conclusion: string | null, over: { app?: string; workflow?: number | null; event?: string; status?: string; id?: number } = {}) => ({
      __typename: "CheckRun", databaseId: over.id ?? suite * 100, name, status: over.status ?? (conclusion ? "COMPLETED" : "IN_PROGRESS"), conclusion, title: null, summary: null, detailsUrl: `https://ci/${suite}/${name}`,
      checkSuite: {
        databaseId: suite, app: { slug: over.app ?? "github-actions" },
        workflowRun: over.workflow === null ? null : { event: over.event ?? "pull_request", workflow: { databaseId: over.workflow ?? 1 } },
      },
    });
    const status = (context: string, createdAt: string, state: string) => ({ __typename: "StatusContext", context, state, description: null, targetUrl: null, createdAt });
    const read = (state: string, nodes: object[], hasNextPage = false) => {
      const commits = { nodes: [{ commit: { statusCheckRollup: { state, contexts: { pageInfo: { hasNextPage }, nodes } } } }] };
      const n7 = { __typename: "PullRequest", number: 7, title: "Retry", state: "OPEN", isDraft: false, headRefOid: "abc", commits };
      const { checks, failed, running } = parseAnswer({ repo: "a/b", numbers: [7], heads: [] }, JSON.stringify({ data: { repository: { n7 } } })).items[7].pr!;
      return { checks, failed: failed.map((c) => c.url), running };
    };
    const cancelled = ["build", "test", "linux", "package"].map((name) => run(name, 10, "CANCELLED"));

    it("recognizes a cancelled matrix before expansion only in a later successful run of that workflow", () => {
      const job = (name: string, n: number, result = "SUCCESS", over = {}) => {
        const c = run(name, n, result, over);
        return { ...c, checkSuite: { ...c.checkSuite, conclusion: n === 10 ? "CANCELLED" : "SUCCESS",
          workflowRun: { ...c.checkSuite.workflowRun, runNumber: n } } };
      };
      const template = "Node.js / Test ${{ matrix.settings.target }} - node@${{ matrix.node }}";
      const old = job(template, 10, "CANCELLED");
      const expanded = [22, 24].map(n => job("Node.js / Test linux-x64 - node@" + n, 11));
      const jobs = [old, job("Required", 10, "FAILURE"), ...expanded, job("Required", 11)];
      expect(read("FAILURE", jobs.reverse())).toEqual({ checks: "passing", failed: [], running: 0 });
      const linux = job("Node.js / Test linux-x64 - node@${{ matrix.node }}", 10, "CANCELLED");
      expect(read("FAILURE", [...jobs, linux]).failed).toEqual([old.detailsUrl]);
      expect(read("FAILURE", [old, expanded[0]]).checks).toBe("failing");
      expect(read("FAILURE", jobs, true).checks).toBe("failing");
      for (const extra of [job("other", 10, "CANCELLED"), job(template, 10, "FAILURE"),
        job(template, 10, "CANCELLED", { workflow: 2 }), job(template, 10, "CANCELLED", { event: "push" }),
        job(template, 12, "CANCELLED"), job(template.replace(".", "+"), 10, "CANCELLED")]) {
        expect(read("FAILURE", [...jobs, extra]).failed).toEqual([extra.detailsUrl]);
      }
      expect(read("FAILURE", [old, ...expanded.map(c => job(c.name, 9))]).checks).toBe("failing");
      expect(read("FAILURE", [old, ...expanded, ...expanded.map(c => job(c.name, 10, "CANCELLED"))]).checks).toBe("failing");
      expect(read("FAILURE", [...jobs, run("waiting", 11, null)]).checks).toBe("pending");
    });

    it("passes when every job in the newer run passed, in either order", () => {
      const nodes = [...cancelled, ...["build", "test", "linux", "package"].map((name) => run(name, 11, "SUCCESS"))];
      expect(read("FAILURE", nodes)).toEqual({ checks: "passing", failed: [], running: 0 });
      expect(read("FAILURE", nodes.reverse())).toEqual({ checks: "passing", failed: [], running: 0 });
    });

    it("goes by when each job was created, since GitHub can number suites out of order and a re-run keeps its suite", () => {
      // PR #444's head: two runs created in the same second, the cancelled one with the higher suite.
      expect(read("FAILURE", [run("build", 136245609545, "CANCELLED", { id: 155550413643 }), run("build", 136245609508, "SUCCESS", { id: 155550415052 })]))
        .toEqual({ checks: "passing", failed: [], running: 0 });
      // The older run was run again after the newer one.
      expect(read("FAILURE", [run("test", 10, "FAILURE", { id: 1200 }), run("test", 11, "SUCCESS")])).toEqual({ checks: "failing", failed: ["https://ci/10/test"], running: 0 });
      expect(read("FAILURE", [run("test", 10, "SUCCESS", { id: 1200 }), run("test", 11, "FAILURE")])).toEqual({ checks: "passing", failed: [], running: 0 });
    });

    it("counts every job of the same name in the newest run", () => {
      expect(read("FAILURE", [run("test", 10, "CANCELLED"), run("test", 11, "FAILURE", { id: 1100 }), run("test", 11, "SUCCESS", { id: 1101 })]))
        .toEqual({ checks: "failing", failed: ["https://ci/11/test"], running: 0 });
    });

    it("counts only the real failure in the newer run", () => {
      const nodes = [...cancelled, run("build", 11, "SUCCESS"), run("test", 11, "SUCCESS"), run("linux", 11, "SKIPPED"), run("package", 11, "FAILURE")];
      expect(read("FAILURE", nodes)).toEqual({ checks: "failing", failed: ["https://ci/11/package"], running: 0 });
    });

    it("is pending while the newer run is going, even after a real failure in either", () => {
      expect(read("FAILURE", [run("build", 10, "FAILURE"), run("test", 10, "CANCELLED"), run("build", 11, "SUCCESS"), run("test", 11, null)])).toEqual({ checks: "pending", failed: [], running: 1 });
      expect(read("FAILURE", [run("build", 10, "CANCELLED"), run("test", 10, "CANCELLED"), run("build", 11, "FAILURE"), run("test", 11, null)]))
        .toEqual({ checks: "pending", failed: ["https://ci/11/build"], running: 1 });
      // Waiting on an approval isn't running, but it hasn't passed.
      expect(read("FAILURE", [run("deploy", 10, "CANCELLED"), run("deploy", 11, null, { status: "WAITING" })])).toEqual({ checks: "pending", failed: [], running: 0 });
    });

    it("doesn't pass when the newest run was cancelled, or an older pass was replaced by a failure", () => {
      expect(read("FAILURE", [run("test", 10, "SUCCESS"), run("test", 11, "CANCELLED")])).toEqual({ checks: "failing", failed: ["https://ci/11/test"], running: 0 });
      expect(read("FAILURE", [run("test", 10, "SUCCESS"), run("test", 11, "FAILURE")])).toEqual({ checks: "failing", failed: ["https://ci/11/test"], running: 0 });
    });

    it("keeps same-named checks from other workflows, events and apps, and those it can't place", () => {
      const failed = (node: object) => read("FAILURE", [run("test", 9, "CANCELLED"), node, run("test", 11, "SUCCESS")]);
      for (const over of [{ workflow: 2 }, { event: "push" }, { app: "other-ci", workflow: null }, { workflow: null }])
        expect(failed(run("test", 10, "FAILURE", over))).toEqual({ checks: "failing", failed: ["https://ci/10/test"], running: 0 });
      expect(failed({ ...run("test", 10, "FAILURE"), checkSuite: null })).toMatchObject({ checks: "failing", failed: ["https://ci/10/test"] });
      // Another app's check has no workflow, and is still replaced by its own newer run.
      expect(read("FAILURE", [run("test", 10, "FAILURE", { app: "other-ci", workflow: null }), run("test", 11, "SUCCESS", { app: "other-ci", workflow: null })]).checks).toBe("passing");
    });

    it("goes by the newest legacy status of each context, apart from check runs of the same name", () => {
      const old = status("test", "2026-12-22T14:00:00Z", "FAILURE");
      expect(read("FAILURE", [status("test", "2026-12-22T15:00:00Z", "SUCCESS"), old])).toEqual({ checks: "passing", failed: [], running: 0 });
      expect(read("FAILURE", [old, status("test", "2026-12-22T15:00:00Z", "PENDING")])).toEqual({ checks: "pending", failed: [], running: 1 });
      expect(read("FAILURE", [old, run("test", 10, "CANCELLED"), run("test", 11, "SUCCESS")])).toMatchObject({ checks: "failing", failed: [null] });
    });

    it("doesn't call it passing when there are more checks than it read", () => {
      expect(read("FAILURE", [run("test", 10, "CANCELLED"), run("test", 11, "SUCCESS")], true)).toEqual({ checks: "failing", failed: [], running: 0 });
    });
  });

  it("reads what's left of the rate limit, if GitHub says", () => {
    const repo = { n5: { __typename: "Issue", number: 5, title: "Bug", state: "OPEN" } };
    const read = (rateLimit: unknown) => parseAnswer({ repo: "a/b", numbers: [5], heads: [] }, JSON.stringify({ data: { rateLimit, repository: repo } })).rateLimit;
    expect(read({ remaining: 812, resetAt: "2026-12-11T18:00:00Z" })).toEqual({ remaining: 812, resetAt: Date.parse("2026-12-11T18:00:00Z") });
    expect(read(null)).toBeUndefined();
    expect(read({ remaining: 812, resetAt: "soon" })).toBeUndefined();
  });

  it("reads issues", () => {
    const output = JSON.stringify({ data: { repository: { n5: { __typename: "Issue", number: 5, title: "Bug", state: "CLOSED" }, n6: { __typename: "Issue", number: 6, title: "Other", state: "OPEN" } } } });
    expect(parseAnswer({ repo: "a/b", numbers: [5, 6], heads: [] }, output).items).toEqual({
      5: { kind: "github-issue", number: 5, title: "Bug", state: "closed" },
      6: { kind: "github-issue", number: 6, title: "Other", state: "open" },
    });
  });

  it("throws when the repository couldn't be read, or the output isn't JSON", () => {
    const missing = JSON.stringify({ data: { viewer: { login: "me" }, repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository with the name 'a/b'." }] });
    expect(() => parseAnswer({ repo: "a/b", numbers: [1], heads: [] }, missing)).toThrow("Could not resolve to a Repository");
    expect(() => parseAnswer({ repo: "a/b", numbers: [1], heads: [] }, "gh: not json")).toThrow();
  });
});

describe("GhCli", () => {
  /** A stand-in gh that saves its arguments, one per line, prints `stdout` and exits with `code`. */
  function fakeGh(stdout: string, code: number, stderr = "") {
    const dir = tempDir();
    const args = join(dir, "args");
    const gh = join(dir, "gh");
    writeFileSync(join(dir, "out"), stdout);
    writeFileSync(join(dir, "err"), stderr);
    writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\ncat '${join(dir, "out")}'\ncat '${join(dir, "err")}' >&2\nexit ${code}\n`);
    chmodSync(gh, 0o755);
    return { gh: new GhCli(gh), dir, args: () => readFileSync(args, "utf8").split("\n").slice(0, -1) };
  }
  const signal = new AbortController().signal;

  it("reads a PR's description, and refuses a partial answer", async () => {
    const pullRequest = { number: 7, state: "OPEN", headRefOid: "tip", baseRefOid: "main", headRefName: "fix", baseRefName: "main", headRepository: { nameWithOwner: "a/b" }, body: "Words" };
    const data = { rateLimit: { remaining: 9, resetAt: "2027-01-01T00:00:00Z" }, repository: { nameWithOwner: "A/b", pullRequest } };
    const { gh, args } = fakeGh(JSON.stringify({ data }), 0);
    expect(await gh.description("a/b", 7, signal)).toMatchObject({ pull: pullRequest, rateLimit: { remaining: 9 } });
    expect(args().join(" ")).toMatch(/graphql.*pullRequest\(number: 7\).* body /s);
    await expect(gh.description("a/b", 8, signal)).rejects.toThrow("PR unavailable.");
    await expect(gh.description("a/c", 7, signal)).rejects.toThrow("Incomplete");
    await expect(gh.description("a/b", 7.5, signal)).rejects.toThrow("Invalid");
    await expect(fakeGh(JSON.stringify({ data, errors: [{ message: "partial" }] }), 0).gh.description("a/b", 7, signal)).rejects.toThrow();
  });

  it("compares pinned PR revisions and reads old names and deletions at the merge base", async () => {
    const { gh, dir } = fakeGh("", 0);
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
 *repos/a/b/pulls/7) echo '{"head":{"sha":"tip"},"base":{"sha":"main"},"changed_files":4}' ;;
 *repos/a/b/compare/main...tip?per_page=1) echo '{"merge_base_commit":{"sha":"fork"},"files":[{"filename":"new","previous_filename":"old","status":"renamed"},{"filename":"gone","status":"removed"},{"filename":"large","status":"added"}]}' ;;
 *expression=fork:old|*expression=fork:gone) echo '{"data":{"repository":{"tree":{"entries":[{"name":"old","mode":33188},{"name":"gone","mode":33188}]},"object":{"text":"original"}}}}' ;;
 *expression=tip:new) echo '{"data":{"repository":{"tree":{"entries":[{"name":"new","mode":33261}]},"object":{"text":"updated"}}}}' ;;
 *expression=tip:large) echo '{"data":{"repository":{"object":{"text":"partial","isTruncated":true}}}}' ;;
 *) exit 1 ;;
esac`);
    const review = await gh.review("a/b", 7);
    expect(review.warning).toContain("first 3");
    expect(await review.read(review.files[0])).toEqual({ before: "original", after: "updated", oldMode: "100644", mode: "100755" });
    expect(await review.read(review.files[1])).toEqual({ before: "original", after: "", oldMode: "100644", mode: "000000" });
    await expect(review.read(review.files[2])).rejects.toThrow("complete file");
  });

  it("gets binary PR sides only by the pinned GitHub blob IDs and keeps the available side", async () => {
    const { gh, dir } = fakeGh("", 0);
    const oid = "a".repeat(40);
    const next = "c".repeat(40);
    const gif = Buffer.from("GIF89a\0");
    const bytes = Buffer.from("RIFF\0\0\0\0WEBP");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
 *repos/a/b/pulls/7) echo '{"head":{"sha":"tip"},"base":{"sha":"main"},"changed_files":2}' ;;
 *repos/a/b/compare/main...tip?per_page=1) echo '{"merge_base_commit":{"sha":"fork"},"files":[{"filename":"new","previous_filename":"old","status":"renamed"},{"filename":"art","status":"modified"}]}' ;;
 *expression=fork:old) echo '{"data":{"repository":{"tree":{"entries":[{"name":"old","mode":33188}]},"object":{"isBinary":true,"oid":"${oid}","byteSize":12}}}}' ;;
 *expression=tip:new) if [ ! -e "$0.seen" ]; then touch "$0.seen"; exit 1; fi; echo '{"data":{"repository":{"tree":{"entries":[{"name":"new","mode":33188}]},"object":{"isBinary":true,"oid":"${"b".repeat(40)}","byteSize":9000000}}}}' ;;
 *expression=fork:art) echo '{"data":{"repository":{"tree":{"entries":[{"name":"art","mode":33188}]},"object":{"isBinary":true,"oid":"${oid}","byteSize":12}}}}' ;;
 *expression=tip:art) echo '{"data":{"repository":{"tree":{"entries":[{"name":"art","mode":33188}]},"object":{"isBinary":null,"oid":"${next}","byteSize":7}}}}' ;;
 *repos/a/b/git/blobs/${next}) echo '{"encoding":"base64","sha":"${next}","content":"${gif.toString("base64")}"}' ;;
 *repos/a/b/git/blobs/${oid}) echo '{"encoding":"base64","sha":"${oid}","content":"${bytes.toString("base64")}"}' ;;
 *) exit 1 ;;
esac`);
    const review = await gh.review("a/b", 7);
    expect(await review.read(review.files[1])).toMatchObject({
      binary: true, before: "data:image/webp;base64," + bytes.toString("base64"), after: "data:image/gif;base64," + gif.toString("base64"),
    });
    expect(await review.read(review.files[0])).toMatchObject({
      binary: true, before: "data:image/webp;base64," + bytes.toString("base64"), after: expect.stringContaining("unavailable"),
    });
    expect(await review.read(review.files[0])).toMatchObject({
      binary: true, before: "data:image/webp;base64," + bytes.toString("base64"), after: expect.stringContaining("5 MiB"),
    });
  });

  it("finds a branch's open PR from the pushed owner's repository, not another fork's", async () => {
    const prs = [
      { number: 3, url: "https://github.com/up/demo/pull/3", title: "Theirs", headRepositoryOwner: { login: "bob" } },
      { number: 4, url: "https://github.com/up/demo/pull/4", title: "Mine", headRepositoryOwner: { login: "Alice" } },
    ];
    const { gh, dir, args } = fakeGh(JSON.stringify(prs), 0);
    expect(await gh.branchPr(dir, "fix", "alice", signal)).toEqual({ number: 4, url: "https://github.com/up/demo/pull/4", title: "Mine" });
    expect(args()).toEqual(["pr", "list", "--head", "fix", "--state", "open", "--limit", "30", "--json", "number,url,title,headRepositoryOwner"]);
    expect(await gh.branchPr(dir, "fix", null, signal)).toMatchObject({ number: 3 });
    expect(await gh.branchPr(dir, "fix", "carol", signal)).toBeNull();
  });

  it("opens a PR with the text as plain arguments, and reports gh's whole complaint", async () => {
    const ok = fakeGh("https://github.com/up/demo/pull/9\n", 0, "Creating pull request for alice:fix into main in up/demo\n");
    const out = await ok.gh.createPr(ok.dir, { head: "alice:fix", base: "main", title: "Fix $(it)", body: "- `a`", draft: true }, signal);
    expect(out).toBe("Creating pull request for alice:fix into main in up/demo\nhttps://github.com/up/demo/pull/9");
    expect(ok.args()).toEqual(["pr", "create", "--head", "alice:fix", "--base", "main", "--title", "Fix $(it)", "--body", "- `a`", "--draft"]);
    const bad = fakeGh("", 1, "pull request create failed: GraphQL: No commits between main and fix\nsecond line");
    await expect(bad.gh.createPr(bad.dir, { head: "fix", base: "main", title: "t", body: "", draft: false }, signal)).rejects.toThrow("No commits between main and fix\nsecond line");
    expect(bad.args()).not.toContain("--draft");
    const loggedOut = fakeGh("", 4, "To get started with GitHub CLI, please run: gh auth login");
    await expect(loggedOut.gh.createPr(loggedOut.dir, { head: "fix", base: "main", title: "t", body: "", draft: false }, signal)).rejects.toThrow("gh isn't logged in. Run `gh auth login`");
  });

  it("runs gh api graphql with each value as a plain string, and reads its answer even when it exits with an error", async () => {
    const { gh, dir, args } = fakeGh(CLI_OUTPUT, 1, "gh: Could not resolve to an issue or pull request with the number of 99999999.");
    const answer = await gh.query({ repo: "cli/cli", numbers: [1, 99999999], heads: ["trunk"] }, dir, signal);
    expect(Object.keys(answer.items)).toEqual(["1"]);
    const a = args();
    expect(a.slice(0, 5)).toEqual(["api", "--hostname", "github.com", "graphql", "-f"]);
    expect(a[5]).toMatch(/^query=query\(/);
    expect(a.slice(6)).toEqual(["-f", "owner=cli", "-f", "name=cli", "-f", "h0=trunk"]);
  });

  it("lists and reads issues, even when a number that isn't one makes gh exit with an error", async () => {
    // What gh 2.x printed for these queries against cli/cli, shortened.
    const node = { number: 14929, title: "Preserve literal Unicode escape text in JSON string values", state: "OPEN", updatedAt: "2026-12-20T10:00:00Z", author: { login: "someone" },
      repository: { nameWithOwner: "cli/cli" }, labels: { nodes: [{ name: "bug" }] }, assignees: { nodes: [] }, comments: { totalCount: 1 } };
    const list = fakeGh(JSON.stringify({
      data: { rateLimit: { remaining: 4253, resetAt: "2026-12-23T23:00:00Z" }, repository: { nameWithOwner: "cli/cli", hasIssuesEnabled: true, issue: null }, search: { issueCount: 304, pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29yOjI=" }, nodes: [node] } },
      errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: "Could not resolve to an Issue with the number of 9000." }],
    }), 1, "gh: Could not resolve to an Issue with the number of 9000.");
    const page = await list.gh.issues({ repo: "cli/cli", state: "open", mine: false, text: "9000", after: "@c" }, signal);
    expect(page).toMatchObject({ repo: "cli/cli", total: 304, next: "Y3Vyc29yOjI=", issues: [{ ref: "cli/cli#14929", comments: 1 }], rateLimit: { remaining: 4253 } });
    expect(list.args().filter(a => !a.startsWith("query="))).toEqual(["api", "--hostname", "github.com", "graphql", "-f", "-f", "owner=cli", "-f", "name=cli", "-f", "q=repo:cli/cli is:issue is:open sort:updated-desc 9000", "-f", "after=@c"]);
    const one = fakeGh(JSON.stringify({ data: { repository: { nameWithOwner: "cli/cli", issue: { ...node, body: "Text" } } } }), 0);
    expect((await one.gh.issue("cli/cli", 14929, signal)).issue).toMatchObject({ ref: "cli/cli#14929", body: "Text" });
  });

  // Reads a public repository: NIMIS_TEST_GH=1 pnpm test src/main/github.test.ts
  it.runIf(process.env.NIMIS_TEST_GH)("asks the real GitHub for issues with queries it accepts", async () => {
    const gh = new GhCli();
    const page = await gh.issues({ repo: "cli/cli", state: "closed", mine: true, text: "", after: null }, signal);
    expect(page).toMatchObject({ repo: "cli/cli", enabled: true });
    const found = await gh.issues({ repo: "cli/cli", state: "open", mine: false, text: "label:bug", after: null }, signal);
    expect(found.issues.length).toBeGreaterThan(0);
    expect((await gh.issues({ repo: "cli/cli", state: "open", mine: false, text: "label:bug", after: found.next }, signal)).issues[0]?.number).not.toBe(found.issues[0].number);
    const { number } = found.issues[0];
    expect((await gh.issues({ repo: "cli/cli", state: "closed", mine: false, text: `#${number}`, after: null }, signal)).issues[0].number).toBe(number);
    expect((await gh.issue("cli/cli", number, signal)).issue).toMatchObject({ number, labels: expect.arrayContaining(["bug"]) });
  }, 60_000);

  it("says gh can't be used when it isn't installed or isn't logged in", async () => {
    const missing = new GhCli(join(tempDir(), "no-gh-here"));
    await expect(missing.query({ repo: "a/b", numbers: [1], heads: [] }, tempDir(), signal)).rejects.toBeInstanceOf(GitHubUnavailable);
    const loggedOut = fakeGh("", 4, "To get started with GitHub CLI, please run:  gh auth login");
    await expect(loggedOut.gh.query({ repo: "a/b", numbers: [1], heads: [] }, loggedOut.dir, signal)).rejects.toBeInstanceOf(GitHubUnavailable);
  });

  it("runs gh from the home folder when the project's folder is gone, rather than taking that for gh missing", async () => {
    const { gh, args } = fakeGh(CLI_OUTPUT, 0);
    await expect(gh.query({ repo: "cli/cli", numbers: [1], heads: [] }, join(tempDir(), "gone"), signal)).resolves.toMatchObject({ items: { 1: { state: "merged" } } });
    expect(args()[0]).toBe("api");
  });

  it("fails with gh's reason for anything else", async () => {
    const offline = fakeGh("", 1, "error connecting to api.github.com\ncheck your internet connection");
    const err = await offline.gh.query({ repo: "a/b", numbers: [1], heads: [] }, offline.dir, signal).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GitHubUnavailable);
    expect((err as Error).message).toBe("error connecting to api.github.com");
  });
});

describe("GitHubAsker", () => {
  /** A GitHub that answers each number with an open PR and each branch with none, unless `fail` is set. */
  function stub() {
    const calls: GitHubQuery[] = [];
    const signals: AbortSignal[] = [];
    let fail: Error | null = null;
    let hold: Promise<void> | null = null;
    let rateLimit: GitHubAnswer["rateLimit"];
    const github: GitHub = {
      async query(q, _cwd, signal): Promise<GitHubAnswer> {
        calls.push(q);
        signals.push(signal);
        if (hold) await hold;
        if (fail) throw fail;
        return {
          items: Object.fromEntries(q.numbers.map((n) => [n, { kind: "github-pr", number: n, title: `#${n}`, state: "open" }])),
          heads: Object.fromEntries(q.heads.map((h) => [h, []])),
          ...(q.commits && { commits: Object.fromEntries(q.commits.map((c) => [c, null])) }),
          ...(rateLimit ? { rateLimit } : {}),
        };
      },
    };
    let clock = 0;
    const asker = new GitHubAsker(github, () => clock);
    return {
      asker,
      calls,
      signals,
      fail: (err: Error | null) => (fail = err),
      hold: (p: Promise<void> | null) => (hold = p),
      tick: (ms: number) => (clock += ms),
      rateLimit: (r: GitHubAnswer["rateLimit"]) => (rateLimit = r),
    };
  }
  const ask = (asker: GitHubAsker, numbers = [1], heads: string[] = []) => asker.ask("acme/app", "/", numbers, heads);

  it("is low on quota while little of the rate limit is left, until it resets", async () => {
    const s = stub();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(s.asker.lowOnQuota).toBe(false);
    s.rateLimit({ remaining: 4000, resetAt: 1000 });
    await ask(s.asker);
    expect(s.asker.lowOnQuota).toBe(false);
    s.rateLimit({ remaining: 999, resetAt: 1000 });
    await ask(s.asker);
    expect(s.asker.lowOnQuota).toBe(true);
    // Said once, as it starts.
    await ask(s.asker);
    expect(warn).toHaveBeenCalledTimes(1);
    s.tick(1000);
    expect(s.asker.lowOnQuota).toBe(false);
    // An answer that doesn't say keeps what was known.
    s.tick(-1000);
    s.rateLimit(undefined);
    await ask(s.asker);
    expect(s.asker.lowOnQuota).toBe(true);
    warn.mockRestore();
  });

  it("asks in batches of at most 50 numbers and 20 branches, and puts the answers together", async () => {
    const t = stub();
    const numbers = Array.from({ length: 120 }, (_, i) => i + 1);
    const heads = Array.from({ length: 45 }, (_, i) => `b${i}`);
    const answer = await ask(t.asker, numbers, heads);
    expect(t.calls.map((c) => [c.numbers.length, c.heads.length])).toEqual([
      [50, 20],
      [50, 20],
      [20, 5],
    ]);
    expect(Object.keys(answer!.items)).toHaveLength(120);
    expect(Object.keys(answer!.heads)).toHaveLength(45);
    t.calls.length = 0;
    const watched = await t.asker.ask("acme/app", "/", [1], [], heads.slice(0, 21));
    expect(t.calls.map((c) => [c.numbers.length, c.commits?.length])).toEqual([[1, 20], [0, 1]]);
    expect(Object.keys(watched!.commits!)).toHaveLength(21);
  });

  it("backs a repository off after a failure, doubling, and starts over after a success, logging each run of failures once", async () => {
    const t = stub();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.fail(new Error("offline"));
    expect(await ask(t.asker)).toBeNull();
    expect(await ask(t.asker)).toBeNull();
    expect(t.calls).toHaveLength(1);
    t.tick(5 * 60_000);
    expect(await ask(t.asker)).toBeNull();
    t.tick(5 * 60_000);
    expect(await ask(t.asker)).toBeNull();
    expect(t.calls).toHaveLength(2); // Ten minutes after the second failure.
    t.tick(5 * 60_000);
    t.fail(null);
    expect(await ask(t.asker)).not.toBeNull();
    t.fail(new Error("offline"));
    expect(await ask(t.asker)).toBeNull();
    t.tick(5 * 60_000);
    expect(await ask(t.asker)).toBeNull();
    expect(t.calls).toHaveLength(5); // Five minutes again after a success.
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("asks nothing for 15 minutes when gh can't be used, logging each outage once", async () => {
    const t = stub();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.fail(new GitHubUnavailable("gh isn't installed"));
    expect(await ask(t.asker)).toBeNull();
    expect(t.asker.unavailable).toBe(true);
    expect(await t.asker.ask("other/repo", "/", [1], [])).toBeNull();
    expect(t.calls).toHaveLength(1);
    t.tick(15 * 60_000);
    t.fail(null);
    expect(await ask(t.asker)).not.toBeNull();
    t.fail(new GitHubUnavailable("gh isn't installed"));
    expect(await ask(t.asker)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("cancels a call in progress when stopped, and asks nothing after", async () => {
    const t = stub();
    let release!: () => void;
    t.hold(new Promise((r) => (release = r)));
    const pending = ask(t.asker);
    await Promise.resolve();
    t.asker.stop();
    expect(t.signals[0].aborted).toBe(true);
    t.fail(new Error("aborted"));
    release();
    expect(await pending).toBeNull();
    expect(await ask(t.asker)).toBeNull();
    expect(t.calls).toHaveLength(1);
  });
});
