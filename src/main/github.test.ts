import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { buildQuery, GhCli, type GitHub, type GitHubAnswer, GitHubAsker, type GitHubQuery, GitHubUnavailable, parseAnswer, patchHunks } from "./github";
import type { PrCheck } from "@shared/prDiscussion";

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
    expect(query).toContain("headRefOid headRefName headRepository { nameWithOwner } baseRefName baseRefOid mergeable");
    // Without these, checks a newer run replaced count again (see currentChecks).
    expect(query).toContain("pageInfo { hasNextPage }");
    expect(query).toContain("on CheckRun { databaseId name");
    expect(query).toContain("checkSuite { databaseId app { slug } workflowRun { event workflow { databaseId } } }");
    expect(query).toContain("targetUrl createdAt }");
    expect(query).not.toContain("evil");
    expect(query).toMatch(/^query\(\$owner: String!, \$name: String!, \$h0: String!, \$h1: String!\) \{ rateLimit \{ remaining resetAt \} viewer \{ login \} repository\(owner: \$owner, name: \$name\)/);
  });

  it("refuses anything but a positive whole number", () => {
    expect(() => buildQuery({ repo: "a/b", numbers: [1.5], heads: [] })).toThrow();
    expect(() => buildQuery({ repo: "a/b", numbers: [0], heads: [] })).toThrow();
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

  it("compares pinned PR revisions and reads old names and deletions at the merge base", async () => {
    const { gh, dir } = fakeGh("", 0);
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
 *repos/a/b/pulls/7) echo '{"head":{"sha":"tip"},"base":{"sha":"main"},"changed_files":4}' ;;
 *repos/a/b/compare/main...tip?per_page=1) echo '{"merge_base_commit":{"sha":"fork"},"files":[{"filename":"new","previous_filename":"old","status":"renamed","patch":"@@ -3,7 +3,8 @@ fn"},{"filename":"gone","status":"removed"},{"filename":"large","status":"added"}]}' ;;
 *expression=fork:old|*expression=fork:gone) echo '{"data":{"repository":{"tree":{"entries":[{"name":"old","mode":33188},{"name":"gone","mode":33188}]},"object":{"text":"original"}}}}' ;;
 *expression=tip:new) echo '{"data":{"repository":{"tree":{"entries":[{"name":"new","mode":33261}]},"object":{"text":"updated"}}}}' ;;
 *expression=tip:large) echo '{"data":{"repository":{"object":{"text":"partial","isTruncated":true}}}}' ;;
 *) exit 1 ;;
esac`);
    const review = await gh.review("a/b", 7);
    expect(review.warning).toContain("first 3");
    expect(review.files.map((f) => f.hunks)).toEqual([[{ old: [3, 9], next: [3, 10] }], undefined, undefined]);
    // The Changes panel compares the first part with the commit a PR's comments are on (pushedSince).
    expect(review.revision).toBe("tip.fork");
    expect(await review.read(review.files[0])).toEqual({ before: "original", after: "updated", oldMode: "100644", mode: "100755" });
    expect(await review.read(review.files[1])).toEqual({ before: "original", after: "", oldMode: "100644", mode: "000000" });
    await expect(review.read(review.files[2])).rejects.toThrow("complete file");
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

  it("reads a PR's discussion, asking for every field its parser needs", async () => {
    const { gh, args } = fakeGh(JSON.stringify({ data: { repository: { pullRequest: { __typename: "PullRequest", title: "Fees", state: "OPEN", isDraft: false, headRefOid: "abc", reviewDecision: "APPROVED" } } } }), 0);
    expect(await gh.discussion("a/b", 7)).toMatchObject({ title: "Fees", state: "open", head: "abc", review: "approved", threads: [], checks: [] });
    const query = args().join("\n");
    // Without a comment's state, the user's unsent review comments would show.
    expect(query).toMatch(/reviewThreads\(.*\{ id path line startLine originalLine diffSide startDiffSide subjectType isOutdated isResolved/);
    expect(query).toMatch(/written: comments\(first: 1\) \{ nodes \{ diffHunk/);
    expect(query).toMatch(/comments\(last: 50\) \{ totalCount nodes \{ .*isMinimized minimizedReason .*createdAt state/);
    expect(query).toMatch(/reviews\(.*submittedAt state/);
    expect(query).toMatch(/databaseId name status conclusion .*detailsUrl/);
  });

  it("reads a job's log or another check's report, and says why it can't", async () => {
    const check: PrCheck = { id: "42", name: "test", source: "CI", state: "failed", url: null, summary: null, ms: 1, detail: "log" };
    const log = fakeGh("2026-12-22T17:36:34.1Z boom\n", 0);
    expect(await log.gh.checkLog("a/b", check)).toEqual({ kind: "log", text: "boom", cut: false });
    expect(log.args()).toEqual(["api", "--hostname", "github.com", "repos/a/b/actions/jobs/42/logs"]);
    const report = fakeGh(JSON.stringify({ output: { title: "2 failed", summary: "**a**", text: null } }), 0);
    expect(await report.gh.checkLog("a/b", { ...check, detail: "output" })).toEqual({ kind: "output", text: "2 failed\n\n**a**", cut: false });
    expect(report.args().at(-1)).toBe("repos/a/b/check-runs/42");
    await expect(fakeGh("", 1, "gh: Not Found (HTTP 404)").gh.checkLog("a/b", check)).rejects.toThrow("doesn’t have this log any more");
    const big = fakeGh("", 0);
    const print = (mb: number) => writeFileSync(join(big.dir, "gh"), `#!/bin/sh\nyes xxxxxxxx | head -c ${mb * 1024 * 1024}\n`);
    print(9);
    expect(await big.gh.checkLog("a/b", check)).toMatchObject({ cut: true });
    print(65);
    await expect(big.gh.checkLog("a/b", check)).rejects.toThrow("too big to show here");
    await expect(fakeGh("", 1, "error connecting to api.github.com").gh.checkLog("a/b", check)).rejects.toThrow("error connecting");
  });

  /** A stand-in gh that also saves what it reads. */
  function fakeWriter(stdout: string, code = 0, stderr = "") {
    const fake = fakeGh(stdout, code, stderr);
    const script = readFileSync(join(fake.dir, "gh"), "utf8");
    writeFileSync(join(fake.dir, "gh"), script.replace("#!/bin/sh\n", `#!/bin/sh\ncat > '${join(fake.dir, "in")}'\n`));
    return { ...fake, sent: () => JSON.parse(readFileSync(join(fake.dir, "in"), "utf8")) };
  }

  it("posts a review in one call, with its text on stdin only, and reports GitHub's reason", async () => {
    const review = { event: "comment" as const, head: "c1", body: "", comments: [{ path: "a.ts", start: { side: "next" as const, line: 2 }, end: { side: "next" as const, line: 2 }, body: "@secret `x`" }] };
    const ok = fakeWriter('{"html_url":"https://github.com/a/b/pull/7#pullrequestreview-1"}');
    expect(await ok.gh.postReview("a/b", 7, review)).toEqual({ url: "https://github.com/a/b/pull/7#pullrequestreview-1" });
    expect(ok.args()).toEqual(["api", "--hostname", "github.com", "--method", "POST", "repos/a/b/pulls/7/reviews", "--input", "-"]);
    expect(ok.sent()).toEqual({ commit_id: "c1", event: "COMMENT", comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "@secret `x`" }] });
    const bad = fakeWriter('{"message":"Unprocessable Entity","errors":["Line could not be resolved"]}', 1, "gh: Unprocessable Entity (HTTP 422)");
    await expect(bad.gh.postReview("a/b", 7, review)).rejects.toThrow("Line could not be resolved");
    await expect(fakeGh("", 1, "error connecting to api.github.com").gh.postReview("a/b", 7, review)).rejects.toThrow("error connecting");
    // Not the whole command, which is what Node says.
    const slow = fakeGh("", 0);
    writeFileSync(join(slow.dir, "gh"), "#!/bin/sh\nexec sleep 5\n");
    await expect(new GhCli(join(slow.dir, "gh"), 200).postReview("a/b", 7, review)).rejects.toThrow(/^GitHub didn’t answer in time\.$/);
    await expect(fakeGh("", 4, "please run: gh auth login").gh.postReview("a/b", 7, { ...review, body: "x".repeat(1_000_000) })).rejects.toBeInstanceOf(GitHubUnavailable);
  });

  it("merges pinned to the head commit, now or once GitHub's requirements are met", async () => {
    const ok = fakeWriter('{"data":{}}');
    await ok.gh.merge("PR_1", { head: "c1", method: "squash", auto: false });
    expect(ok.args()).toEqual(["api", "--hostname", "github.com", "graphql", "--input", "-"]);
    expect(ok.sent()).toEqual({ query: expect.stringMatching(/^mutation\(\$input: MergePullRequestInput!\) \{ mergePullRequest\(/), variables: { input: { pullRequestId: "PR_1", expectedHeadOid: "c1", mergeMethod: "SQUASH" } } });
    await ok.gh.merge("PR_1", { head: "c1", method: null, auto: true });
    expect(ok.sent()).toEqual({ query: expect.stringMatching(/^mutation\(\$input: EnablePullRequestAutoMergeInput!\) \{ enablePullRequestAutoMerge\(/), variables: { input: { pullRequestId: "PR_1", expectedHeadOid: "c1" } } });
    await ok.gh.merge("PR_1", { head: "c1", method: "rebase", auto: true });
    expect(ok.sent()).toMatchObject({ variables: { input: { mergeMethod: "REBASE" } } });
    await ok.gh.stopAutoMerge("PR_1");
    expect(ok.sent()).toEqual({ query: expect.stringContaining("disablePullRequestAutoMerge("), variables: { input: { pullRequestId: "PR_1" } } });
    // GraphQL refuses with a 200, and gh can exit with 0 or 1.
    for (const code of [0, 1]) await expect(fakeWriter('{"data":{"mergePullRequest":null},"errors":[{"message":"Head branch was modified. Review and try the merge again."}]}', code).gh.merge("PR_1", { head: "c1", method: "merge", auto: false })).rejects.toThrow("Head branch was modified");
  });

  it("asks what it needs to know before posting or merging", async () => {
    const pullRequest = { id: "PR_1", __typename: "PullRequest", title: "Fees", state: "OPEN", isDraft: false, headRefOid: "c1", baseRefName: "main", mergeStateStatus: "CLEAN" };
    const { gh, args } = fakeGh(JSON.stringify({ data: { repository: { viewerPermission: "WRITE", squashMergeAllowed: true, pullRequest } } }), 0);
    expect(await gh.mergeStatus("a/b", 7)).toMatchObject({ id: "PR_1", head: "c1", methods: ["squash"], blocked: null });
    // Without isRequired, a check that has to pass would look optional.
    const query = args().join("\n");
    expect(query.match(/isRequired\(pullRequestNumber: 7\)/g)).toHaveLength(2);
    for (const field of ["isArchived", "viewerPermission", "viewerDefaultMergeMethod", "autoMergeAllowed", "mergeCommitAllowed", "squashMergeAllowed", "rebaseMergeAllowed", "defaultBranchRef { name }", "state isDraft headRefOid baseRefName mergeStateStatus reviewDecision",
      "isMergeQueueEnabled isInMergeQueue viewerCanEnableAutoMerge autoMergeRequest {", "stack {", "reviewThreads(first: 100) { nodes { isResolved } }", "pageInfo { hasNextPage }"]) expect(query, field).toContain(field);
    expect(await gh.ownReviews("a/b", 7)).toMatchObject({ head: "c1", own: false, pending: false, reviews: [] });
    expect(args().join("\n")).toMatch(/pending: reviews\(first: 1, states: PENDING\).*reviews\(last: 100\) \{ nodes \{ state body url viewerDidAuthor commit \{ oid \} comments\(first: 100\) \{ totalCount nodes \{ path originalLine body/);
  });

  it("knows which lines a patch shows", () => {
    expect(patchHunks("@@ -1 +1,2 @@\n-a\n+b\n+@@ -5 +5 @@\n@@ -0,0 +9,3 @@ x")).toEqual([{ old: [1, 1], next: [1, 2] }, { old: [0, -1], next: [9, 11] }]);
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
          ...(rateLimit ? { rateLimit } : {}),
        };
      },
      activity: () => Promise.reject(new Error("Not asked here.")),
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
