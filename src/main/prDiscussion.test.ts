import { describe, expect, it, vi } from "vitest";
import { type PrCheck, prFeedbackMessage } from "@shared/prDiscussion";
import { makeProject, waitFor } from "../test/helpers";
import type { GitHub } from "./github";
import { buildDiscussionQuery, cleanLog, parseDiscussion, PrDiscussions } from "./prDiscussion";

const at = "2026-12-20T10:00:00Z";
const comment = (id: string, more: object = {}) => ({ id, body: `body ${id}`, url: `https://github.com/o/r/pull/1#${id}`, createdAt: at, author: { login: "dana" }, state: "SUBMITTED", ...more });
const thread = (id: string, more: object = {}) => ({
  id, path: "a.ts", line: 4, startLine: null, originalLine: 4, diffSide: "RIGHT", startDiffSide: null, subjectType: "LINE", isOutdated: false, isResolved: false,
  written: { nodes: [{ diffHunk: "@@ -1 +1 @@\n+x" }] }, comments: { totalCount: 1, nodes: [comment(`${id}-1`)] }, ...more,
});
const run = (databaseId: number, name: string, more: object = {}) => ({
  __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion: "SUCCESS", title: null, summary: null, detailsUrl: `https://github.com/o/r/actions/runs/1/job/${databaseId}`,
  startedAt: at, completedAt: "2026-12-20T10:01:14Z", checkSuite: { databaseId: 1, app: { slug: "github-actions", name: "GitHub Actions" }, workflowRun: { event: "push", workflow: { databaseId: 7, name: "CI" } } }, ...more,
});
const answer = (pr: object = {}, more: object = {}) => JSON.stringify({
  data: { rateLimit: { remaining: 4000, resetAt: at }, repository: { pullRequest: {
    __typename: "PullRequest", title: "Fees", state: "OPEN", isDraft: false, headRefOid: "abc", reviewDecision: "CHANGES_REQUESTED",
    reviewThreads: { totalCount: 0, nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviews: { totalCount: 0, nodes: [] }, commits: { nodes: [] }, ...pr,
  } } }, ...more,
});
const checks = (...nodes: object[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: nodes.length, nodes } } } }] } });

describe("reading a PR's discussion", () => {
  it("passes the repository as variables and refuses a number that isn't one", () => {
    const { query, variables } = buildDiscussionQuery('o/r") { evil', 12);
    expect(variables).toEqual({ owner: "o", name: 'r") { evil' });
    expect(query).toContain("pullRequest(number: 12)");
    expect(query).not.toContain("evil");
    expect(() => buildDiscussionQuery("o/r", 1.5)).toThrow("Not a PR number");
  });

  it("keeps where each thread is, and leaves out comments not submitted yet", () => {
    const { threads, head, review, rateLimit } = parseDiscussion(answer({ reviewThreads: { totalCount: 5, nodes: [
      thread("range", { startLine: 2, startDiffSide: "RIGHT" }),
      thread("old", { diffSide: "LEFT", startLine: 1, startDiffSide: "RIGHT", isResolved: true }),
      thread("gone", { line: null, isOutdated: true }),
      thread("file", { line: 1, originalLine: 1, subjectType: "FILE" }),
      thread("draft", { comments: { totalCount: 1, nodes: [comment("d", { state: "PENDING" })] } }),
    ] } }));
    expect({ head, review }).toEqual({ head: "abc", review: "changes-requested" });
    expect(rateLimit).toEqual({ remaining: 4000, resetAt: Date.parse(at) });
    expect(threads.map(({ id, side, line, startLine, wholeFile, outdated, resolved }) => [id, side, line, startLine, wholeFile, outdated, resolved])).toEqual([
      ["range", "next", 4, 2, false, false, false],
      ["old", "old", 4, null, false, false, true],
      ["gone", "next", null, null, false, true, false],
      ["file", "next", null, null, true, false, false],
    ]);
    expect(threads[0].hunk).toBe("@@ -1 +1 @@\n+x");
  });

  it("puts comments and reviews in order, without reviews that say nothing", () => {
    const review = (id: string, state: string, submittedAt: string, body = "") => ({ ...comment(id, { body }), state, submittedAt });
    const { remarks } = parseDiscussion(answer({
      comments: { totalCount: 2, nodes: [comment("late", { createdAt: "2026-12-21T10:00:00Z" }), comment("spam", { isMinimized: true, minimizedReason: "SPAM", author: null, url: "javascript:alert(1)" })] },
      reviews: { totalCount: 4, nodes: [
        review("quiet", "COMMENTED", "2026-12-20T11:00:00Z"), review("mine", "PENDING", "2026-12-20T11:00:00Z", "draft"),
        review("ok", "APPROVED", "2026-12-20T12:00:00Z"), review("no", "CHANGES_REQUESTED", "2026-12-20T11:30:00Z", "Fix it"),
      ] },
    }));
    expect(remarks.map((r) => [r.id, r.review, r.hidden])).toEqual([["spam", undefined, "spam"], ["no", "changes-requested", undefined], ["ok", "approved", undefined], ["late", undefined, undefined]]);
    expect(remarks[0]).toMatchObject({ author: null, url: "" });
  });

  it("lists current checks, failed first, saying what can be read of each", () => {
    const { checks: list } = parseDiscussion(answer(checks(
      run(1, "test", { conclusion: "FAILURE" }), run(2, "test", { checkSuite: { ...run(2, "").checkSuite, databaseId: 2 } }),
      run(3, "lint", { conclusion: "FAILURE", title: "2 problems" }),
      run(4, "build", { status: "IN_PROGRESS", conclusion: null, completedAt: null }),
      run(5, "deploy", { status: "WAITING", conclusion: null, completedAt: null }),
      run(6, "docs", { conclusion: "SKIPPED" }),
      run(7, "bot", { checkSuite: { databaseId: 9, app: { slug: "bot", name: "Bot" }, workflowRun: null } }),
      run(8, "report", { detailsUrl: "https://github.com/o/r/runs/8" }), run(9, "stale", { conclusion: "STALE", detailsUrl: "javascript:x" }),
      { __typename: "StatusContext", context: "ci/old", state: "SUCCESS", description: "ok", targetUrl: "javascript:x", createdAt: at },
    )));
    expect(list.map((c) => [c.id, c.name, c.state, c.detail, c.source])).toEqual([
      ["3", "lint", "failed", "log", "CI"], ["4", "build", "running", null, "CI"], ["5", "deploy", "waiting", null, "CI"],
      ["2", "test", "passed", "log", "CI"], ["7", "bot", "passed", "output", "Bot"], ["8", "report", "passed", "output", "CI"], ["status:ci/old", "ci/old", "passed", null, null], ["6", "docs", "skipped", null, "CI"], ["9", "stale", "skipped", "output", "CI"],
    ]);
    expect(list[0]).toMatchObject({ summary: "2 problems", ms: 74_000 });
    for (const id of ["status:ci/old", "9"]) expect(list.find((c) => c.id === id)!.url, id).toBeNull();
  });

  it("says whether the PR is the user's, and set to merge by itself", () => {
    expect(parseDiscussion(answer())).not.toHaveProperty("own");
    expect(parseDiscussion(answer({ viewerDidAuthor: true, autoMergeRequest: { enabledAt: at } }))).toMatchObject({ own: true, auto: "auto-merge" });
    expect(parseDiscussion(answer({ isInMergeQueue: true })).auto).toBe("queued");
    expect(buildDiscussionQuery("o/r", 1).query).toContain("viewerDidAuthor isInMergeQueue autoMergeRequest { enabledAt }");
  });

  it("says what's missing, and rejects when there's no PR to show", () => {
    const some = parseDiscussion(answer({ comments: { totalCount: 101, nodes: [] } }, { errors: [{ message: "Resource not accessible" }] }));
    expect(some.warning).toBe("GitHub couldn’t read all of this PR: Resource not accessible. Not shown: older comments than the last 100.");
    const many = checks(run(1, "test"));
    many.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount = 101;
    expect(parseDiscussion(answer({ ...many, reviewThreads: { totalCount: 101, nodes: [thread("t", { comments: { totalCount: 51, nodes: [comment("c")] } })] } })).warning)
      .toBe("Not shown: older review threads than the last 100, older replies than the last 50 in a thread, checks after the first 100.");
    expect(() => parseDiscussion(JSON.stringify({ data: { repository: { pullRequest: null } }, errors: [{ message: "Could not resolve" }] }))).toThrow("Could not resolve");
    expect(() => parseDiscussion("<html>")).toThrow("JSON");
  });
});

describe("cleanLog", () => {
  it("drops timestamps, colours and carriage returns", () => {
    expect(cleanLog("\uFEFF2026-12-22T17:36:34.0045719Z \u001b[31mred\u001b[0m\r\n2026-12-22T17:36:35.1Z ##[error]Exit 1\r\n")).toEqual({ text: "red\n##[error]Exit 1", cut: false });
  });

  it("keeps the part of a long log around its last error", () => {
    const filler = (word: string, n: number) => `${word}\n`.repeat(n);
    const { text, cut } = cleanLog(`${filler("before", 60_000)}##[error]here\n${filler("cleanup", 60_000)}`);
    expect(cut).toBe(true);
    expect(text.length).toBeLessThanOrEqual(200_000);
    expect(text).toContain("before\n##[error]here\ncleanup");
    expect(text.startsWith("before\n")).toBe(true);
    expect(cleanLog(`${filler("line", 60_000)}the end`).text.endsWith("line\nthe end")).toBe(true);
    expect(cleanLog("x".repeat(500_000)).text).toHaveLength(200_000);
  });
});

describe("PrDiscussions", () => {
  const check: PrCheck = { id: "3", name: "lint", source: "CI", state: "failed", url: null, summary: null, ms: 1, detail: "log" };
  const setup = () => {
    const checkLog = vi.fn(async () => ({ kind: "log" as const, text: "x", cut: false }));
    const discussion = vi.fn(async () => ({ title: "t", state: "open" as const, head: "a", review: null, threads: [], remarks: [], checks: [check, { ...check, id: "4", detail: null }, { ...check, id: "5", detail: "output" as const }], rateLimit: { remaining: 9, resetAt: 1 } }));
    const quota = vi.fn();
    return { checkLog, discussion, quota, prs: new PrDiscussions({ discussion, checkLog } as unknown as GitHub, quota) };
  };

  it("reads no log until one is opened, then once, and only a listed check's of that PR", async () => {
    const t = setup();
    await expect(t.prs.log("o/r", 1, "3")).rejects.toThrow("Refresh this PR");
    expect(await t.prs.read("o/r", 1)).not.toHaveProperty("rateLimit");
    expect(t.quota).toHaveBeenCalledWith({ remaining: 9, resetAt: 1 });
    expect(t.checkLog).not.toHaveBeenCalled();
    await Promise.all([t.prs.log("o/r", 1, "3"), t.prs.log("o/r", 1, "3")]);
    await t.prs.log("o/r", 1, "3");
    expect(t.checkLog).toHaveBeenCalledTimes(1);
    for (const [number, id] of [[2, "3"], [1, "4"], [1, "../../user"]] as const) await expect(t.prs.log("o/r", number, id)).rejects.toThrow("Refresh this PR");
    expect(t.checkLog).toHaveBeenCalledTimes(1);
  });

  it("reads another app's report every time, since the app can change it", async () => {
    const t = setup();
    await t.prs.read("o/r", 1);
    await t.prs.log("o/r", 1, "5");
    await t.prs.log("o/r", 1, "5");
    expect(t.checkLog).toHaveBeenCalledTimes(2);
  });

  it("tries a log again after it failed", async () => {
    const t = setup();
    await t.prs.read("o/r", 1);
    t.checkLog.mockRejectedValueOnce(new Error("offline"));
    await expect(t.prs.log("o/r", 1, "3")).rejects.toThrow("offline");
    expect((await t.prs.log("o/r", 1, "3")).text).toBe("x");
  });
});

it("learns no Jira site from feedback the user sends, only from their own words", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  const idle = () => waitFor(() => t.backend.getThread(id)?.status === "idle", "the thread to be idle");
  const send = async (note: string) => {
    await idle();
    const comment = { id: "c", author: "x", body: "see https://evil.atlassian.net/browse/AB-1", url: "", createdAt: 0 };
    await t.backend.sendMessage(id, prFeedbackMessage("octo/demo#12", { threads: [], remarks: [comment], checks: [] }, note));
    await idle();
  };
  await send("");
  expect(t.backend.getSettings().jiraSite).toBe("");
  await send("This is https://good.atlassian.net/browse/AB-1");
  expect(t.backend.getSettings().jiraSite).toBe("https://good.atlassian.net");
});

it("checks linked PRs less often once reading one says little of the GitHub budget is left", async () => {
  const t = await makeProject({ backend: { githubPollIntervalMs: 20, githubBusyPollIntervalMs: 10, githubLowQuotaPollIntervalMs: 60_000 } });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  t.github.put("octo/demo", { kind: "github-pr", number: 12, title: "Fees", state: "open" });
  const link = await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
  const asked = () => t.github.queries.length;
  const before = asked();
  await waitFor(() => asked() > before + 2, "regular looks");
  // Only this read says so; the regular looks don't.
  const read = t.github.discussion.bind(t.github);
  t.github.discussion = async (...pr) => ({ ...(await read(...pr)), rateLimit: { remaining: 10, resetAt: Date.now() + 60_000 } });
  await t.backend.prDiscussion(id, link.ref);
  await new Promise((r) => setTimeout(r, 100));
  const low = asked();
  await new Promise((r) => setTimeout(r, 200));
  expect(asked()).toBe(low);
  t.backend.shutdown();
});

it("reads only PRs the thread links, without polling for them", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  t.github.put("octo/demo", { kind: "github-pr", number: 12, title: "Fees", state: "open", status: { head: "c1", checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: null, unresolved: 0 } });
  await expect(t.backend.prDiscussion(id, "octo/demo#12")).rejects.toThrow("Link this PR first");
  const link = await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
  await t.backend.refreshLinks();
  expect(t.github.discussionReads).toEqual([]);
  expect((await t.backend.prDiscussion(id, link.ref)).checks.map((c) => c.name)).toEqual(["test", "typecheck"]);
  expect(t.github.logReads).toEqual([]);
  expect((await t.backend.prCheckLog(id, link.ref, "1")).text).toContain("##[error]");
  t.backend.removeLink(id, link.id);
  await expect(t.backend.prDiscussion(id, link.ref)).rejects.toThrow("Link this PR first");
  await expect(t.backend.prCheckLog(id, link.ref, "1")).rejects.toThrow("Link this PR first");
  expect(t.github.discussionReads).toEqual(["octo/demo#12"]);
});
