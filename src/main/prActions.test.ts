import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type PrReview, reviewProblem } from "@shared/prActions";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { makeProject, waitFor } from "../test/helpers";
import { createHandlers } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { NIMIS_TOOL_NAMES } from "./mcp";
import { checkReview, findPosted, type OwnReview, parseMergeStatus, parseOwnReviews, PrActions, refusal, reviewPayload } from "./prActions";

const line = (n: number, side: "old" | "next" = "next") => ({ side, line: n });
const review = (more: Partial<PrReview> = {}): PrReview => ({ event: "comment", head: "c1", body: "Looks close", comments: [{ path: "a.ts", start: line(3), end: line(4), body: "Why?" }], ...more });

describe("a review for GitHub", () => {
  it("sends the verdict and each line on its side, with a start only for a range", () => {
    expect(reviewPayload(review({ event: "request-changes", comments: [
      { path: "a.ts", start: line(3), end: line(4), body: "range" },
      { path: "a.ts", start: line(9, "old"), end: line(9, "old"), body: "one" },
      { path: "b.ts", start: line(2, "old"), end: line(2), body: "replaced" },
    ] }))).toEqual({ commit_id: "c1", event: "REQUEST_CHANGES", body: "Looks close", comments: [
      { path: "a.ts", body: "range", line: 4, side: "RIGHT", start_line: 3, start_side: "RIGHT" },
      { path: "a.ts", body: "one", line: 9, side: "LEFT" },
      { path: "b.ts", body: "replaced", line: 2, side: "RIGHT", start_line: 2, start_side: "LEFT" },
    ] });
    expect(reviewPayload(review({ event: "approve", body: "", comments: [] }))).toEqual({ commit_id: "c1", event: "APPROVE", comments: [] });
  });

  it("refuses one that isn't complete, or isn't a review", () => {
    // The indent stays: it can make a code block.
    const [c] = review().comments;
    expect(checkReview(review({ body: "    a\r\nb \n", comments: [{ ...c, body: "    x\n" }] }))).toMatchObject({ body: "    a\nb", comments: [{ body: "    x" }] });
    expect(reviewProblem(review())).toBeNull();
    expect(reviewProblem(review({ event: "approve", body: "", comments: [] }))).toBeNull();
    expect(reviewProblem(review({ body: " ", comments: [] }))).toContain("Write a summary");
    expect(reviewProblem(review({ event: "request-changes", body: "" }))).toContain("Say what should change");
    expect(reviewProblem(review({ comments: [{ path: "a.ts", start: line(1), end: line(1), body: " " }] }))).toContain("every comment");
    for (const bad of [{ event: "merge" }, { head: "a b" }, { head: undefined }, { body: 1 }, { comments: [null] }, { comments: [{ path: "a", start: line(0), end: line(1), body: "x" }] }]) {
      expect(() => checkReview(review(bad as unknown as Partial<PrReview>)), JSON.stringify(bad)).toThrow("That isn’t a review");
    }
  });

  it("knows a review GitHub already has by its commit, verdict and every comment", () => {
    const posted: OwnReview = { event: "comment", head: "c1", body: "Looks close\r\n", url: "u", comments: [{ path: "a.ts", line: 4, body: "Why?" }], total: 1 };
    expect(findPosted([posted], review())).toEqual({ url: "u", stands: true });
    for (const other of [{ head: "c2" }, { event: "approve" as const }, { body: "x" }, { total: 2 }, { comments: [{ path: "a.ts", line: 5, body: "Why?" }] }, { comments: [{ path: "b.ts", line: 4, body: "Why?" }] }, { comments: [{ path: "a.ts", line: 4, body: "Why not?" }] }]) expect(findPosted([{ ...posted, ...other }], review())).toBeUndefined();
    const verdict = (event: OwnReview["event"]): OwnReview => ({ event, head: "c1", body: "", url: "u", comments: [], total: 0 });
    const approval = review({ event: "approve", body: "", comments: [] });
    expect(findPosted([verdict("approve"), { ...posted }], approval)).toMatchObject({ stands: true });
    // Approved, then asked for changes: approving again is a new verdict.
    expect(findPosted([verdict("approve"), verdict("request-changes")], approval)).toBeUndefined();
    expect(findPosted([verdict("dismissed")], approval)).toBeUndefined();
    // And approved once more: that one counts.
    expect(findPosted([{ ...verdict("approve"), url: "a" }, verdict("request-changes"), { ...verdict("approve"), url: "c" }], approval)).toEqual({ url: "c", stands: true });
    // Its line comments are still there, though.
    expect(findPosted([{ ...posted, event: "dismissed" }], review({ event: "approve" }))).toEqual({ url: "u", stands: false });
    expect(findPosted([{ ...posted, event: "approve" }, verdict("request-changes")], review({ event: "approve" }))).toEqual({ url: "u", stands: false });
    expect(findPosted([{ ...posted, event: "dismissed" }], review())).toBeUndefined();
  });

  it("knows one again from GitHub's answer, down to the indent", () => {
    const nodes = (indent: string) => [{ state: "COMMENTED", body: `${indent}x`, url: "u", viewerDidAuthor: true, commit: { oid: "c1" }, comments: { totalCount: 1, nodes: [{ path: "a.ts", originalLine: 4, body: `${indent}y` }] } }];
    const answer = (indent: string) => parseOwnReviews(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "c1", reviews: { nodes: nodes(indent) } } } } })).reviews;
    const ours = (indent: string) => checkReview(review({ body: `${indent}x\n`, comments: [{ ...review().comments[0], body: `${indent}y ` }] }));
    for (const [theirs, mine] of [["", ""], ["    ", "    "], ["\r\n", "\n"]]) expect(findPosted(answer(theirs), ours(mine))).toEqual({ url: "u", stands: true });
    for (const [theirs, mine] of [["    ", ""], ["", "    "]]) expect(findPosted(answer(theirs), ours(mine))).toBeUndefined();
  });

  it("reads only the user's own submitted reviews, and rejects half an answer", () => {
    const node = (more: object) => ({ state: "APPROVED", body: "ok", url: "u", viewerDidAuthor: true, commit: { oid: "c1" }, comments: { totalCount: 1, nodes: [{ path: "a.ts", originalLine: 4, body: "Why?" }] }, ...more });
    const pullRequest = { headRefOid: "c1", viewerDidAuthor: true, pending: { totalCount: 1 }, reviews: { nodes: [node({}), node({ viewerDidAuthor: false }), node({ state: "PENDING" }), node({ state: "DISMISSED" })] } };
    expect(parseOwnReviews(JSON.stringify({ data: { repository: { pullRequest } } }))).toEqual({ head: "c1", own: true, pending: true, reviews: [{ event: "approve", head: "c1", body: "ok", url: "u", comments: [{ path: "a.ts", line: 4, body: "Why?" }], total: 1 }, expect.objectContaining({ event: "dismissed" })] });
    expect(() => parseOwnReviews(JSON.stringify({ data: { repository: { pullRequest } }, errors: [{ message: "Timed out" }] }))).toThrow("Timed out");
  });

  it("finds GitHub's reason in REST's and GraphQL's answers", () => {
    expect(refusal('{"message":"Unprocessable Entity","errors":["Line could not be resolved","Line could not be resolved"]}')).toBe("Line could not be resolved");
    expect(refusal('{"data":null,"errors":[{"message":"Required status check \\"test\\" is expected."}]}')).toBe('Required status check "test" is expected.');
    expect(refusal('{"message":"Not Found"}')).toBe("Not Found");
    expect(refusal("")).toBeNull();
  });
});

describe("whether a PR can merge", () => {
  const run = (name: string, conclusion: string | null, isRequired = true) => ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, isRequired });
  const status = (pr: object = {}, repo: object = {}, checks: object[] = []) => parseMergeStatus(JSON.stringify({ data: { repository: {
    nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, viewerPermission: "ADMIN", viewerDefaultMergeMethod: "SQUASH", autoMergeAllowed: true, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false, ...repo,
    pullRequest: { id: "PR_1", __typename: "PullRequest", title: "Fees", state: "OPEN", isDraft: false, headRefOid: "c1", baseRefName: "main", mergeStateStatus: "CLEAN", reviewDecision: null, viewerCanEnableAutoMerge: true, autoMergeRequest: null,
      reviewThreads: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] }, ...pr },
  } } }));

  it("offers the repository's methods, its default first", () => {
    expect(status()).toMatchObject({ methods: ["squash", "merge"], blocked: null, autoBlocked: "Nothing is holding it back, so merge it now.", warnings: [] });
    expect(status({}, { viewerDefaultMergeMethod: "REBASE" }).methods).toEqual(["merge", "squash"]);
  });

  it("holds an admin to the base branch's rules, and says which", () => {
    const blocked = status({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", reviewThreads: { nodes: [{ isResolved: false }] } }, {}, [run("test", "FAILURE"), run("build", null), run("lint", "FAILURE", false)]);
    expect(blocked.blocked).toBe("Required checks failed: test. Required checks haven’t passed yet: build. It needs an approving review. 1 review conversation isn’t resolved.");
    expect(status({ mergeStateStatus: "BLOCKED", reviewThreads: { nodes: [{ isResolved: false }] } }).blocked).toMatch(/^1 review conversation isn’t resolved\. .*GitHub didn’t say which/);
    expect(blocked.warnings).toEqual(["Failed, but not required: lint."]);
    expect(blocked.autoBlocked).toBeNull();
    expect(status({ mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED" })).toMatchObject({ blocked: "A reviewer requested changes.", warnings: [] });
    expect(status({ mergeStateStatus: "BLOCKED" }).blocked).toContain("GitHub didn’t say which");
    expect(status({ mergeStateStatus: "SOMETHING_NEW" }).blocked).toContain("GitHub didn’t say which");
    expect(status({ mergeStateStatus: "HAS_HOOKS" }).blocked).toBeNull();
    // Whatever GitHub calls the PR as a whole.
    expect(status({ reviewDecision: "REVIEW_REQUIRED" }).blocked).toBe("It needs an approving review.");
    expect(status({ mergeStateStatus: "UNSTABLE" }, {}, [run("test", null)]).blocked).toContain("haven’t passed yet: test");
    expect(status({ mergeStateStatus: "UNSTABLE" }, {}, [run("test", "SKIPPED"), { __typename: "StatusContext", context: "ci/old", state: "EXPECTED", isRequired: true }]).blocked).toBe("Required checks haven’t passed yet: ci/old.");
  });

  it("says when there are more checks than it read", () => {
    const contexts = { pageInfo: { hasNextPage: true }, nodes: [] };
    expect(status({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } }).warnings).toEqual(["It has more than 100 checks. Only the first 100 are looked at here."]);
  });

  it("goes by a check's newest run", () => {
    const suite = (databaseId: number) => ({ databaseId, app: { slug: "github-actions" }, workflowRun: { event: "push", workflow: { databaseId: 7 } } });
    expect(status({}, {}, [{ ...run("test", "FAILURE"), databaseId: 1, checkSuite: suite(1) }, { ...run("test", "SUCCESS"), databaseId: 2, checkSuite: suite(2) }]).blocked).toBeNull();
  });

  it("lets a PR merge past checks that aren't required, saying so", () => {
    const s = status({ mergeStateStatus: "UNSTABLE", baseRefName: "feature", reviewDecision: "CHANGES_REQUESTED", reviewThreads: { nodes: [{ isResolved: false }, { isResolved: false }] } }, {}, [run("lint", "FAILURE", false), run("docs", null, false)]);
    expect(s.blocked).toBeNull();
    expect(s.warnings).toEqual(["It merges into feature, not main.", "Failed, but not required: lint.", "Still running, but not required: docs.", "A reviewer requested changes.", "2 review conversations aren’t resolved."]);
  });

  it("says what else stops it", () => {
    for (const [pr, repo, why] of [
      [{ state: "MERGED" }, {}, "already merged"], [{ state: "CLOSED" }, {}, "closed"], [{ isDraft: true }, {}, "draft"], [{}, { viewerPermission: "READ" }, "write access"],
      [{}, { isArchived: true }, "archived"], [{ stack: { number: 3 } }, {}, "gh stack merge"], [{ stack: { number: 3 }, isMergeQueueEnabled: true }, {}, "gh stack merge"],
    ] as const) {
      expect(status(pr, repo).blocked).toContain(why);
      expect(status(pr, repo).autoBlocked).toContain(why);
    }
    expect(status({ mergeStateStatus: "DIRTY" }).blocked).toBe("It conflicts with main.");
    expect(status({ mergeStateStatus: "BEHIND" }).blocked).toContain("behind main");
    expect(status({ mergeStateStatus: "UNKNOWN" })).toMatchObject({ unknown: true, blocked: expect.stringContaining("working out"), autoBlocked: expect.stringContaining("working out") });
  });

  it("says when auto-merge can't be turned on, and sends a queue's PRs through it", () => {
    const held = { mergeStateStatus: "BLOCKED" };
    expect(status(held, { autoMergeAllowed: false }).autoBlocked).toBe("Auto-merge is turned off in o/r’s settings.");
    expect(status({ ...held, viewerCanEnableAutoMerge: false }).autoBlocked).toContain("doesn’t let you");
    expect(status({ ...held, autoMergeRequest: { enabledAt: "" } }).auto).toBe("auto-merge");
    expect(status({ isMergeQueueEnabled: true }, { autoMergeAllowed: false })).toMatchObject({ queue: true, blocked: "main merges through a queue.", autoBlocked: null });
    expect(status({ isMergeQueueEnabled: true, isInMergeQueue: true }).auto).toBe("queued");
    // What holds it back is said there too.
    expect(status({ isMergeQueueEnabled: true, mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED" }, {}, [run("test", "FAILURE")]).blocked).toBe("Required checks failed: test. A reviewer requested changes. main merges through a queue.");
    expect(status({ isMergeQueueEnabled: true, mergeStateStatus: "DIRTY" }).blocked).toBe("It conflicts with main. main merges through a queue.");
    expect(status({ isMergeQueueEnabled: true, mergeStateStatus: "BLOCKED" }).blocked).toBe("main merges through a queue.");
  });
});

describe("PrActions", () => {
  const setup = (item: Parameters<FakeGitHub["change"]>[2] = {}) => {
    const github = new FakeGitHub();
    github.put("o/r", { kind: "github-pr", number: 1, title: "Fees", state: "open", author: "dana", ...item });
    return { github, prs: new PrActions(github, () => {}, 0), post: vi.spyOn(github, "postReview"), merge: vi.spyOn(github, "merge") };
  };
  // Not the repository's default method, which is squash.
  const now = { head: "c1", base: "main", method: "merge" as const, auto: false };
  const status = (more: object) => ({ status: { head: "c1", checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false, ...more } });

  it("finds a review whose answer got lost instead of posting it again", async () => {
    const t = setup();
    t.github.failWrite = { error: new Error("timed out"), after: true };
    expect(await t.prs.submitReview("o/r", 1, review(), [])).toMatchObject({ was: "posted" });
    // Offline by the time it looks, too: the next try finds it.
    const second = review({ body: "Second", comments: [] });
    t.post.mockImplementationOnce(async (...args) => {
      await FakeGitHub.prototype.postReview.apply(t.github, args);
      t.github.failWith = new Error("offline");
      throw new Error("timed out");
    });
    await expect(t.prs.submitReview("o/r", 1, second, [])).rejects.toThrow("timed out. Nimis couldn’t check whether GitHub got the review.");
    t.github.failWith = null;
    expect(await t.prs.submitReview("o/r", 1, second, [second])).toMatchObject({ was: "already", url: expect.stringContaining("pullrequestreview") });
    // Also after a push, when it would go on another commit, and after an edit, even to something incomplete.
    t.github.setStatus("o/r", 1, { head: "c2" });
    expect(await t.prs.submitReview("o/r", 1, { ...second, head: "c2" }, [second])).toMatchObject({ was: "already" });
    expect(await t.prs.submitReview("o/r", 1, { ...second, body: "Second, fixed" }, [review({ body: "never arrived" }), second])).toMatchObject({ was: "older" });
    expect(await t.prs.submitReview("o/r", 1, { ...second, body: "Second, fixed" }, [second, review({ body: "never arrived" })])).toMatchObject({ was: "older" });
    expect(await t.prs.submitReview("o/r", 1, { ...second, body: "" }, [second])).toMatchObject({ was: "older" });
    expect(t.github.writes).toHaveLength(2);
  });

  it("goes by the latest try when several arrived", async () => {
    const t = setup();
    const [first, second] = [review({ body: "One" }), review({ body: "Two" })];
    await t.prs.submitReview("o/r", 1, second, []);
    // GitHub shows this one only now.
    await t.prs.submitReview("o/r", 1, first, []);
    expect(await t.prs.submitReview("o/r", 1, second, [first, second])).toMatchObject({ was: "already" });
    expect(t.github.writes).toHaveLength(2);
  });

  it("doesn't take a comment for one moved to another commit, side or range", async () => {
    const at = (start: ReturnType<typeof line>, end = start) => review({ comments: [{ path: "a.ts", start, end, body: "Why?" }] });
    for (const moved of [at(line(4, "old")), at(line(2), line(4)), { ...at(line(4)), head: "c2" }]) {
      const t = setup();
      const first = at(line(4));
      t.github.setStatus("o/r", 1, { head: moved.head });
      await t.prs.submitReview("o/r", 1, first, []);
      expect(await t.prs.submitReview("o/r", 1, moved, [first])).toMatchObject({ was: "older" });
      // Nor once the moved one was tried as well, without getting there.
      expect(await t.prs.submitReview("o/r", 1, moved, [first, moved])).toMatchObject({ was: "older" });
      expect(t.github.writes).toHaveLength(1);
    }
  });

  it("tells texts apart by their indent, which can make a code block", async () => {
    const [flat, indented] = ["x", "    x"].map((body) => review({ body, comments: [] }));
    const t = setup();
    await t.prs.submitReview("o/r", 1, flat, []);
    expect(await t.prs.submitReview("o/r", 1, indented, [indented])).toMatchObject({ was: "posted" });
    expect(await t.prs.submitReview("o/r", 1, indented, [indented])).toMatchObject({ was: "already" });
    const line = setup();
    const [before, after] = ["x", "    x"].map((body) => review({ comments: [{ ...review().comments[0], body }] }));
    await line.prs.submitReview("o/r", 1, before, []);
    expect(await line.prs.submitReview("o/r", 1, after, [before])).toMatchObject({ was: "older" });
    expect([t.github.writes.length, line.github.writes.length]).toEqual([2, 1]);
  });

  it("doesn't take two comments alike for two that differ", async () => {
    const t = setup();
    const [same, other] = ["Same", "Other"].map((body) => ({ path: "a.ts", start: line(4), end: line(4), body }));
    const [first, second] = [review({ comments: [same, same] }), review({ comments: [same, other] })];
    await t.prs.submitReview("o/r", 1, first, []);
    expect(await t.prs.submitReview("o/r", 1, second, [second])).toMatchObject({ was: "posted" });
    expect(await t.prs.submitReview("o/r", 1, first, [first])).toMatchObject({ was: "already" });
  });

  it("approves a newer commit though an older one's approval arrived after all", async () => {
    const t = setup();
    const first = review({ event: "approve", body: "", comments: [] });
    await t.prs.submitReview("o/r", 1, first, []);
    t.github.setStatus("o/r", 1, { head: "c2" });
    const second = { ...first, head: "c2" };
    expect(await t.prs.submitReview("o/r", 1, second, [first])).toMatchObject({ was: "posted" });
    expect(await t.prs.submitReview("o/r", 1, second, [first, second])).toMatchObject({ was: "already" });
    expect(t.github.writes.map((w) => (w.did as PrReview).head)).toEqual(["c1", "c2"]);
  });

  it("never repeats the line comments of an approval that arrived, whatever became of the approval", async () => {
    const t = setup();
    const approval = review({ event: "approve" });
    await t.prs.submitReview("o/r", 1, approval, []);
    t.github.setStatus("o/r", 1, { head: "c2" });
    expect(await t.prs.submitReview("o/r", 1, { ...approval, head: "c2" }, [approval])).toMatchObject({ was: "older" });
    // A push dismissed it, so the comments are to go by themselves.
    const [own] = (await t.github.ownReviews("o/r", 1)).reviews;
    t.github.change("o/r", 1, { reviews: [{ ...own, event: "dismissed" }] });
    expect(await t.prs.submitReview("o/r", 1, review(), [approval])).toMatchObject({ was: "older" });
    expect(await t.prs.submitReview("o/r", 1, approval, [approval])).toMatchObject({ was: "older" });
    expect(t.github.writes).toHaveLength(1);
  });

  it("posts the same review again only when the user means to", async () => {
    const t = setup();
    await t.prs.submitReview("o/r", 1, review(), []);
    expect(await t.prs.submitReview("o/r", 1, review(), [])).toMatchObject({ was: "posted" });
    expect(t.github.writes).toHaveLength(2);
    // The one already there isn't taken for one that failed.
    t.github.failWrite = { error: new Error("refused"), after: false };
    await expect(t.prs.submitReview("o/r", 1, review(), [])).rejects.toThrow("refused");
  });

  it("sends one at a time, so a second try sees what the first did", async () => {
    const t = setup();
    const both = await Promise.all([t.prs.submitReview("o/r", 1, review(), []), t.prs.submitReview("O/R", 1, review(), [review()])]);
    expect(both.map((p) => p.was)).toEqual(["posted", "already"]);
    expect(t.github.writes).toHaveLength(1);
  });

  it("passes on GitHub's reason when it refuses, and can be tried again", async () => {
    const t = setup();
    t.github.failWrite = { error: new Error("Line could not be resolved"), after: false };
    await expect(t.prs.submitReview("o/r", 1, review(), [])).rejects.toThrow("Line could not be resolved");
    expect(t.github.writes).toEqual([]);
    expect(await t.prs.submitReview("o/r", 1, review(), [review()])).toMatchObject({ was: "posted" });
  });

  it("approves only the head commit the user saw, but comments on the commit the lines are from", async () => {
    const t = setup(status({ head: "c2" }));
    await expect(t.prs.submitReview("o/r", 1, review({ event: "approve" }), [])).rejects.toThrow("it’s now at c2, and you were looking at c1");
    await t.prs.submitReview("o/r", 1, review(), []);
    expect(t.github.writes).toMatchObject([{ did: { event: "comment", head: "c1" } }]);
  });

  it("leaves verdicts on the user's own PR, and one they've started on GitHub, alone", async () => {
    const own = setup({ author: "you" });
    await expect(own.prs.submitReview("o/r", 1, review({ body: "", comments: [] }), [])).rejects.toThrow("Write a summary");
    await expect(own.prs.submitReview("o/r", 1, review({ event: "approve" }), [])).rejects.toThrow("your own PR");
    await own.prs.submitReview("o/r", 1, review(), []);
    const pending = setup({ pendingReview: true });
    await expect(pending.prs.submitReview("o/r", 1, review(), [])).rejects.toThrow("isn’t submitted yet");
    expect(pending.post).not.toHaveBeenCalled();
  });

  it("merges the commit the user saw, once", async () => {
    const t = setup();
    expect(await t.prs.merge("o/r", 1, now)).toBe("merged");
    expect(await t.prs.merge("o/r", 1, now)).toBe("merged");
    expect(t.merge.mock.calls).toEqual([["o/r#1", { head: "c1", method: "merge", auto: false }]]);
    // Also when asked twice at once.
    const both = setup();
    expect(await Promise.all([both.prs.merge("o/r", 1, now), both.prs.merge("O/R", 1, now)])).toEqual(["merged", "merged"]);
    expect(both.merge).toHaveBeenCalledTimes(1);
  });

  it("never asks GitHub to merge a PR that moved, is held back, or merges another way", async () => {
    const failing = status({ checks: "failing", failed: [{ name: "test", url: null, summary: null }] });
    for (const [item, request, why] of [
      [status({ head: "c2" }), now, "New commits were pushed"],
      [{ ...status({ head: "c2" }), state: "merged" }, now, "New commits were pushed"],
      [failing, now, "Required checks failed: test."],
      [status({ review: "review-required" }), now, "approving review"],
      [status({ conflicts: true }), now, "conflicts with main"],
      [{}, { ...now, auto: true }, "merge it now"],
      [{}, { ...now, method: "rebase" as const }, "doesn’t allow that way"],
      [{}, { ...now, method: "admin" as "merge" }, "doesn’t allow that way"],
      [{}, { ...now, head: "" }, "New commits were pushed"],
      [{}, { ...now, base: "feature" }, "now merges into main, not feature"],
    ] as const) {
      const t = setup(item as Parameters<typeof setup>[0]);
      await expect(t.prs.merge("o/r", 1, request)).rejects.toThrow(why);
      expect(t.merge, why).not.toHaveBeenCalled();
    }
  });

  it("knows a merge went through though its answer got lost, and says why one didn't", async () => {
    const lost = setup();
    lost.github.failWrite = { error: new Error("timed out"), after: true };
    expect(await lost.prs.merge("o/r", 1, now)).toBe("merged");
    const auto = setup(status({ checks: "pending", running: 1 }));
    auto.github.failWrite = { error: new Error("timed out"), after: true };
    expect(await auto.prs.merge("o/r", 1, { ...now, auto: true })).toBe("auto-merge");
    const refused = setup();
    refused.github.failWrite = { error: new Error("Merge commits are not allowed"), after: false };
    await expect(refused.prs.merge("o/r", 1, now)).rejects.toThrow("Merge commits are not allowed");
    const dark = setup();
    dark.merge.mockImplementationOnce(async () => {
      dark.github.failWith = new Error("offline");
      throw new Error("timed out");
    });
    await expect(dark.prs.merge("o/r", 1, now)).rejects.toThrow("couldn’t check whether it went through. Trying again checks first.");
  });

  it("turns auto-merge on while checks run, and off again", async () => {
    const t = setup(status({ checks: "pending", running: 1 }));
    expect(await t.prs.merge("o/r", 1, { ...now, auto: true })).toBe("auto-merge");
    expect(await t.prs.merge("o/r", 1, { ...now, auto: true })).toBe("auto-merge");
    expect((await t.prs.mergeStatus("o/r", 1)).auto).toBe("auto-merge");
    await t.prs.stopAutoMerge("o/r", 1);
    await t.prs.stopAutoMerge("o/r", 1);
    expect(t.github.writes.map((w) => w.did)).toEqual([{ head: "c1", method: "merge", auto: true }, "stop"]);
    // Turned on from one device and off from another at once: the last one counts.
    await Promise.all([t.prs.merge("o/r", 1, { ...now, auto: true }), t.prs.stopAutoMerge("o/r", 1)]);
    expect((await t.prs.mergeStatus("o/r", 1)).auto).toBeNull();
    t.github.setState("o/r", 1, "merged");
    await expect(t.prs.stopAutoMerge("o/r", 1)).rejects.toThrow("already merged");
  });

  it("lets a merge queue pick the method", async () => {
    const t = setup();
    const read = t.github.mergeStatus.bind(t.github);
    t.github.mergeStatus = async (...pr) => ({ ...(await read(...pr)), queue: true, blocked: "queue", autoBlocked: null });
    expect(await t.prs.merge("o/r", 1, { ...now, auto: true })).toBe("queued");
    expect(t.merge).toHaveBeenCalledWith("o/r#1", { head: "c1", method: null, auto: true });
    t.github.mergeStatus = async (...pr) => ({ ...(await read(...pr)), auto: "queued" });
    await expect(t.prs.stopAutoMerge("o/r", 1)).rejects.toThrow("on GitHub");
  });

  it("says how much of the GitHub budget its reads leave", async () => {
    const { github } = setup();
    const quota = vi.fn();
    const rateLimit = { remaining: 9, resetAt: 1 };
    const [status, reviews] = [await github.mergeStatus("o/r", 1), await github.ownReviews("o/r", 1)];
    Object.assign(github, { mergeStatus: async () => ({ ...status, rateLimit }), ownReviews: async () => ({ ...reviews, rateLimit }) });
    const prs = new PrActions(github, quota, 0);
    expect(await prs.mergeStatus("o/r", 1)).not.toHaveProperty("rateLimit");
    await prs.submitReview("o/r", 1, review(), []);
    expect(quota.mock.calls).toEqual([[rateLimit], [rateLimit]]);
  });

  it("asks again while GitHub works out whether a PR can merge, for a while", async () => {
    const t = setup();
    const real = await t.github.mergeStatus("o/r", 1);
    const read = vi.fn(async (): Promise<typeof real> => ({ ...real, unknown: true, blocked: "working out" }));
    t.github.mergeStatus = read;
    expect((await t.prs.mergeStatus("o/r", 1)).blocked).toBe("working out");
    expect(read).toHaveBeenCalledTimes(3);
    read.mockResolvedValueOnce({ ...real, unknown: true, blocked: "working out" }).mockResolvedValueOnce(real);
    expect(await t.prs.mergeStatus("o/r", 1)).not.toHaveProperty("id");
    expect(read).toHaveBeenCalledTimes(5);
    // Merging waits for it the same way.
    read.mockResolvedValueOnce({ ...real, unknown: true, blocked: "working out" }).mockResolvedValueOnce(real);
    expect(await t.prs.merge("o/r", 1, now)).toBe("merged");
  });
});

it("acts only on PRs the thread links, and shows what came of it", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  t.github.put("octo/demo", { kind: "github-pr", number: 12, title: "Fees", state: "open", author: "dana" });
  const ref = "octo/demo#12";
  const request = { head: "c1", base: "main", method: "squash" as const, auto: false };
  for (const act of [() => t.backend.submitPrReview(id, ref, review(), []), () => t.backend.prMergeStatus(id, ref), () => t.backend.mergePr(id, ref, request), () => t.backend.stopPrAutoMerge(id, ref)]) await expect(act()).rejects.toThrow("Link this PR first");
  // Such as a linked desktop's thread, which isn't this Mac's.
  await expect(t.backend.mergePr("elsewhere", ref, request)).rejects.toThrow();
  await expect(t.backend.submitPrReview("elsewhere", ref, review(), [])).rejects.toThrow();
  expect(t.github.writes).toEqual([]);
  await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
  // So it's the review that updates the link, not the first look at a new one.
  await waitFor(() => !!t.backend.getThread(id)?.links[0].pr, "the link's first look");
  await t.backend.submitPrReview(id, ref, review({ event: "approve" }), []);
  await waitFor(() => t.backend.getThread(id)?.links[0].pr?.review === "approved", "the link to show the approval");
  expect((await t.backend.prDiscussion(id, ref)).threads[0]).toMatchObject({ path: "a.ts", line: 4, startLine: 3 });
  expect(await t.backend.mergePr(id, ref, request)).toBe("merged");
  await waitFor(() => t.backend.getThread(id)?.links[0].state === "merged", "the link to show it merged");
});

it("shows a PR merged from a settled thread, too", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.backend.getThread(id)?.status === "idle", "the thread to finish");
  t.github.put("octo/demo", { kind: "github-pr", number: 12, title: "Fees", state: "open", author: "dana" });
  await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
  await t.backend.settleThread(id);
  await t.backend.mergePr(id, "octo/demo#12", { head: "c1", base: "main", method: "squash", auto: false });
  expect(t.backend.getThread(id)).toMatchObject({ settledAt: expect.any(Number), links: [{ state: "merged" }] });
});

it("gives agents no tool to review or merge a PR", () => {
  // These only keep the user's list of finished work. They don't review or merge a PR.
  const reviewQueue = ["list_review_queue", "edit_review_queue"];
  expect(NIMIS_TOOL_NAMES.filter((name) => /merge|(^|_)review/.test(name) && !reviewQueue.includes(name))).toEqual([]);
  // Nor another tool that does it.
  expect(readFileSync(new URL("./mcp.ts", import.meta.url), "utf8")).not.toMatch(/submitPrReview|mergePr|stopPrAutoMerge|prActions/);
});

it("looks up earlier tries sent by the app before posting again, and merges as it asks", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  t.github.put("octo/demo", { kind: "github-pr", number: 12, title: "Fees", state: "open", author: "dana" });
  await t.backend.addLink(id, "https://github.com/octo/demo/pull/12", "reviewing");
  const api = createHandlers(t.backend, { pickDirectory: vi.fn(), openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}) });
  expect(await api.submitPrReview(id, "octo/demo#12", review(), [])).toMatchObject({ was: "posted" });
  expect(await api.submitPrReview(id, "octo/demo#12", review(), [review()])).toMatchObject({ was: "already" });
  expect(t.github.writes).toHaveLength(1);
  expect(await api.mergePr(id, "octo/demo#12", { head: "c1", base: "main", method: "merge", auto: false })).toBe("merged");
  expect(t.github.writes[1].did).toEqual({ head: "c1", method: "merge", auto: false });
});
