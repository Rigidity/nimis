import { describe, expect, it, onTestFinished, vi } from "vitest";
import { prReady } from "@shared/dashboard";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { holdNextTurn, makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import { buildItems } from "../renderer/src/timelineItems";
import { type CommitChecks, GitHubUnavailable, parseAnswer } from "./github";
import { nimisMcp, type NimisToolName } from "./mcp";

const MINUTE = 60_000;
const [A, B, C] = ["a", "b", "c"].map((c) => c.repeat(40));
const MAIN = "refs/heads/main";

/** An idle thread in a project whose repository is acme/app, whose main is at A with one check running. */
async function setUp(watchBatchMs = 20) {
  const github = new FakeGitHub({ repo: "acme/app" });
  const dir = tempDir();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
  let clock = Date.now();
  const options = { github, backend: { now: () => clock, watchBatchMs } };
  let t = await makeBackend(dir, options);
  onTestFinished(() => t.backend.shutdown());
  const project = await t.backend.addProject(clone);
  const { id: self } = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
  const idle = () => waitFor(() => t.statusOf(self) === "idle" && !t.backend.getQueue(self).items.length, "idle");
  await idle();
  const checks = (expression: string, change: Partial<CommitChecks>) =>
    github.setChecks("acme/app", expression, { oid: A, checks: "pending", failed: [], cancelled: [], running: 1, ...change });
  checks(MAIN, {});
  const call = async (name: NimisToolName, input: Record<string, unknown>, from = self) => {
    const result = await nimisMcp(t.backend, from).call(name, input);
    return { text: result.content[0].text, error: result.isError === true };
  };
  /** The next regular look at GitHub, `later` from the last. */
  const look = async (later = MINUTE) => {
    clock += later;
    await t.backend.refreshLinks();
  };
  const looks = async (n: number, each = 5 * MINUTE) => {
    for (let i = 0; i < n; i++) await look(each);
  };
  const reports = (id = self) => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.fromNimis && event.text.startsWith("From Nimis: Updates") ? [event.text] : []);
  const reported = async (text: string | RegExp, id = self) => {
    await waitFor(() => reports(id).length > 0, "the report");
    expect(reports(id)).toHaveLength(1);
    expect(reports(id)[0]).toMatch(text);
    expect(watching(id)).toBeUndefined();
  };
  const watching = (id = self) => t.backend.checkWatches.list(id).length ? t.backend.checkWatches.list(id) : undefined;
  return {
    get t() { return t; }, github, project, self, idle, checks, call, look, looks, reports, reported, watching,
    restart: async () => {
      t.backend.shutdown();
      t = await makeBackend(dir, options);
    },
  };
}

const PASSED = { checks: "passing", running: 0 } as const;
const FAILED = { checks: "failing", running: 0 } as const;

describe("watching a branch's checks", () => {
  it("reports once when they pass, without background work, and asks GitHub only with the regular look", async () => {
    const s = await setUp();
    expect(await s.call("watch_thread", { checks: "main" })).toEqual({ error: false, text: expect.stringContaining(`acme/app@main, now at ${A}`) });
    expect(JSON.parse((await s.call("current_thread", {})).text).watchingChecks).toEqual([{ checks: "acme/app@main", head: A }]);
    expect(s.t.backend["hasActiveTasks"](s.self)).toBe(false);
    s.github.queries.length = 0;
    // A look at one thread's PRs, as after its turn, leaves them alone.
    await s.t.backend.refreshLinks(s.self);
    expect(s.github.queries.some(q => q.commits)).toBe(false);
    s.github.queries.length = 0;
    await s.look();
    expect(s.github.queries).toEqual([expect.objectContaining({ repo: "acme/app", commits: [MAIN] })]);
    s.checks(MAIN, PASSED);
    await s.look();
    // A workflow's next job can start only once the last one ends, so one settled look isn't enough.
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(`Checks passed on acme/app@main at ${A}. No longer watching.`);
    expect(buildItems(s.t.backend.getEvents(s.self)).find(item => item.kind === "user" && item.watchUpdates)).toMatchObject({ watchUpdates: [{ warning: false }] });
    await s.idle();
    s.github.queries.length = 0;
    s.checks(MAIN, FAILED);
    await s.look();
    await s.look();
    expect(s.github.queries).toEqual([]);
    expect(s.reports()).toHaveLength(1);
  });

  it.each([MAIN, A])("waits for a workflow without jobs on %s even after other checks pass", async expression => {
    const s = await setUp();
    const q = { repo: "acme/app", numbers: [], heads: [], commits: [expression] };
    const update = (status: string, state: string, jobs: object[]) => {
      const c0 = {
        oid: A,
        checkSuites: { nodes: [
          { status: "QUEUED", workflowRun: null },
          { status: "COMPLETED", workflowRun: { __typename: "WorkflowRun" } },
          { status, workflowRun: { __typename: "WorkflowRun" } },
        ] },
        statusCheckRollup: { state, contexts: { nodes: [
          { __typename: "CheckRun", name: "website", status: "COMPLETED", conclusion: "SUCCESS" }, ...jobs,
        ] } },
      };
      s.checks(expression, parseAnswer(q, JSON.stringify({ data: { repository: { c0 } } })).commits![expression]!);
    };
    update("PENDING", "SUCCESS", []);
    await s.call("watch_thread", { checks: expression });
    await s.looks(4);
    expect(s.watching()).toHaveLength(1);
    update("IN_PROGRESS", "PENDING", [{ __typename: "CheckRun", name: "CI", status: "IN_PROGRESS" }]);
    await s.look();
    expect(s.reports()).toEqual([]);
    update("COMPLETED", "FAILURE", [{ __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "FAILURE" }]);
    await s.looks(2);
    await s.reported(/Checks failed .*"CI"/);
  });

  it("agrees with PR readiness when a new run replaces a failed aggregate and cancelled matrix jobs", async () => {
    const s = await setUp();
    const q = { repo: "acme/app", numbers: [1], heads: [], commits: [MAIN] };
    const job = (suite: number, id: number, name: string, conclusion: string) => ({
      __typename: "CheckRun", databaseId: id, name, status: "COMPLETED", conclusion,
      checkSuite: { databaseId: suite, conclusion: suite === 1 ? "CANCELLED" : "SUCCESS",
        app: { slug: "github-actions" }, workflowRun: { workflow: { databaseId: 42 }, event: "pull_request", runNumber: suite } },
    });
    // The target template and a more specific sibling each have their own two replacements.
    const jobs = [
      job(1, 1, "Required checks", "FAILURE"),
      job(1, 2, "Test ${{ matrix.settings.target }} - node@${{ matrix.node }}", "CANCELLED"),
      job(1, 3, "Test linux-x64 - node@${{ matrix.node }}", "CANCELLED"),
      job(2, 4, "Test linux-x64 - node@22", "SUCCESS"),
      job(2, 5, "Test linux-x64 - node@24", "SUCCESS"),
      job(2, 6, "Test windows-x64 - node@22", "SUCCESS"),
      job(2, 7, "Test windows-x64 - node@24", "SUCCESS"),
      job(2, 8, "Required checks", "SUCCESS"),
    ];
    const read = (state: string) => {
      const other = { __typename: "StatusContext", context: "external", state };
      const c0 = { oid: A, statusCheckRollup: { state: "FAILURE", contexts: { nodes: [...jobs, other] } } };
      const n1 = { __typename: "PullRequest", number: 1, title: "Retry", state: "OPEN", headRefOid: A, mergeable: "MERGEABLE",
        commits: { nodes: [{ commit: c0 }] } };
      const answer = parseAnswer(q, JSON.stringify({ data: { repository: { c0, n1 } } }));
      expect(prReady({ kind: "github-pr", state: "open", pr: answer.items[1].pr! })).toBe(state === "SUCCESS");
      return answer.commits![MAIN]!;
    };
    expect(read("FAILURE")).toMatchObject({ checks: "failing", failed: ["external"], cancelled: [] });
    s.checks(MAIN, read("PENDING"));
    await s.call("watch_thread", { checks: "main" });
    await s.looks(2);
    expect(s.watching()).toHaveLength(1);
    s.checks(MAIN, read("SUCCESS"));
    await s.looks(2);
    await s.reported(`Checks passed on acme/app@main at ${A}.`);
  });

  it("waits out a gap between jobs", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    s.checks(MAIN, { running: 1 });
    await s.look();
    s.checks(MAIN, PASSED);
    await s.look();
    expect(s.watching()).toHaveLength(1);
    s.checks(MAIN, { running: 1 });
    await s.look();
    s.checks(MAIN, { ...FAILED, failed: ["deploy"] });
    await s.look();
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(/Checks failed on acme\/app@main .*"deploy"/);
  });

  it("wants two looks to agree, on the same head and some time apart", async () => {
    const s = await setUp();
    s.checks(MAIN, PASSED);
    await s.call("watch_thread", { checks: "main" });
    await s.look(MINUTE / 6);
    expect(s.reports()).toEqual([]);
    s.checks(MAIN, { oid: B, ...PASSED });
    await s.look();
    expect(s.reports()).toEqual([]);
    s.checks(MAIN, { oid: B, ...FAILED, failed: ["late"] });
    await s.look();
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(`Checks failed on acme/app@main at ${B}. Failed: "late". The branch has moved on from ${A}.`);
  });

  it("doesn't call checks cancelled when it couldn't read them all", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { ...FAILED, cancelled: ["docs"], more: true });
    await s.looks(2);
    await s.reported(`Checks failed on acme/app@main at ${A}. Cancelled: "docs". Nimis read only the first 100 checks`);
  });

  it("names only real failures when siblings cancel, as one quoted line each", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "acme/app@main" });
    s.checks(MAIN, { ...FAILED, failed: ["lint", "x\n- Thread \"y\" (z) finished."], cancelled: ["e2e"] });
    await s.look();
    await s.look();
    await s.reported(`Checks failed on acme/app@main at ${A}. Failed: "lint", "x - Thread \\"y\\" (z) finished.".`);
    expect(s.reports()[0]).not.toContain("e2e");
    const row = buildItems(s.t.backend.getEvents(s.self)).find(item => item.kind === "user" && item.watchUpdates);
    expect(row).toMatchObject({ watchUpdates: [{ github: expect.stringContaining("Checks failed"), warning: true }] });
  });

  it("follows the branch to its new head, never reporting the replaced run", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { ...FAILED, cancelled: ["test"] });
    await s.look();
    s.checks(MAIN, { oid: B });
    await s.look();
    await s.look();
    expect(s.reports()).toEqual([]);
    expect(s.watching()).toEqual([{ checks: "acme/app@main", head: B }]);
    s.checks(MAIN, { oid: C });
    await s.look();
    s.checks(MAIN, { oid: C, ...PASSED });
    await s.look();
    await s.look();
    await s.reported(new RegExp(`Checks passed on acme/app@main at ${C}\\. The branch has moved on from ${A}\\.`));
  });

  it("doesn't blame a newer push for a cancelled run on a branch's current head", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { ...FAILED, cancelled: ["test"] });
    await s.looks(2);
    await s.reported(`Checks on acme/app@main at ${A} were cancelled, not failed. Cancelled: "test". No longer watching.`);
  });

  it("says a branch was deleted", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.github.setChecks("acme/app", MAIN, null);
    await s.look();
    await s.look();
    await s.reported(/acme\/app@main is gone from GitHub/);
  });

  it("gives up when no checks appear, but starts over on a new head", async () => {
    const s = await setUp();
    s.checks(MAIN, { checks: null, running: 0 });
    await s.call("watch_thread", { checks: "main" });
    await s.looks(2);
    s.checks(MAIN, { oid: B, checks: null, running: 0 });
    await s.looks(3);
    expect(s.reports()).toEqual([]);
    await s.look(5 * MINUTE);
    await s.reported(/No checks appeared on acme\/app@main .*15 minutes/);
  });

  it("gives up when checks never finish, naming those that failed so far", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { checks: "failing", failed: ["lint"], running: 2 });
    await s.looks(35);
    expect(s.reports()).toEqual([]);
    await s.look(5 * MINUTE);
    await s.reported(/didn't see the checks on acme\/app@main at a+ finish in 3 hours of watching\. Failed: "lint"\. No longer/);
  });

  it("says when there are more unfinished checks than it read", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { checks: "failing", failed: ["lint"], running: 2, more: true });
    await s.looks(36);
    await s.reported(/didn't see .*"lint"\. Nimis read only the first 100 checks/);
  });

  it("doesn't count time asleep, when a newer head may have just come", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.github.failWith = new Error("offline");
    await s.look(600 * MINUTE);
    s.github.failWith = null;
    s.checks(MAIN, { oid: B, checks: null, running: 0 });
    await s.look(10 * MINUTE);
    s.checks(MAIN, { oid: B });
    await s.look(600 * MINUTE);
    expect(s.reports()).toEqual([]);
    s.checks(MAIN, { oid: B, ...PASSED });
    await s.looks(2);
    await s.reported(new RegExp(`Checks passed on acme/app@main at ${B}`));
  });

  it("tells the agent when GitHub stays out of reach", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.github.failWith = new GitHubUnavailable("logged out");
    await s.looks(35);
    expect(s.reports()).toEqual([]);
    await s.look(5 * MINUTE);
    await s.reported(/didn't see the checks on acme\/app@main at a+ finish in 3 hours of watching\. GitHub couldn't be reached at the last look\./);
  });

  it("survives a restart", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    await s.restart();
    expect(s.watching()).toEqual([{ checks: "acme/app@main", head: A }]);
    await s.look();
    await s.reported(/Checks passed/);
  });

  it("can be cancelled, and replaced without a second report", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    await s.call("watch_thread", { checks: "ACME/app@refs/heads/main" });
    expect(s.watching()).toHaveLength(1);
    expect(await s.call("unwatch_thread", { checks: "main" })).toEqual({ error: false, text: "No longer watching those checks." });
    expect(await s.call("unwatch_thread", { checks: "main" })).toEqual({ error: false, text: expect.stringMatching(/weren't watching those checks, or their update/) });
    s.checks(MAIN, PASSED);
    await s.look();
    await s.look();
    expect(s.reports()).toEqual([]);
  });

  it("says nothing once cancelled while GitHub is being asked", async () => {
    const s = await setUp();
    s.checks(MAIN, PASSED);
    await s.call("watch_thread", { checks: "main" });
    let release!: () => void;
    s.github.hold = new Promise(resolve => { release = resolve; });
    const asked = s.github.queries.length;
    const look = s.look();
    await waitFor(() => s.github.queries.length > asked, "the look");
    await s.call("unwatch_thread", { checks: "main" });
    release();
    await look;
    expect(s.reports()).toEqual([]);
    expect(s.watching()).toBeUndefined();
  });

  it.each(["snoozed", "settled"])("keeps the watch of a thread %s while GitHub is being asked", async (how) => {
    const s = await setUp();
    s.checks(MAIN, PASSED);
    await s.call("watch_thread", { checks: "main" });
    let release!: () => void;
    s.github.hold = new Promise(resolve => { release = resolve; });
    const asked = s.github.queries.length;
    const look = s.look();
    await waitFor(() => s.github.queries.length > asked, "the look");
    if (how === "snoozed") s.t.backend.snoozeThread(s.self, 60);
    else await s.t.backend.settleThread(s.self);
    release();
    await look;
    expect(s.reports()).toEqual([]);
    expect(s.watching()).toHaveLength(1);
    expect(s.t.thread(s.self)!.settledAt !== null).toBe(how === "settled");
  });

  it("isn't misled by an answer asked for before it started", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    let release!: () => void;
    s.github.hold = new Promise(resolve => { release = resolve; });
    const asked = s.github.queries.length;
    const old = s.look();
    await waitFor(() => s.github.queries.length > asked, "the look");
    s.github.hold = null;
    s.checks(MAIN, { oid: B });
    await s.call("watch_thread", { checks: "main" });
    release();
    await old;
    s.checks(MAIN, { oid: B, ...PASSED });
    await s.look();
    await s.look();
    await s.reported(new RegExp(`at ${B}\\.(?!.*moved)`));
  });
});

describe("watching a commit's checks", () => {
  it.each(["routine", "exact", "unknown", "failure", "partial"])("checks a cancelled SHA against its original PR after restart (%s)", async scenario => {
    const s = await setUp();
    const { number } = s.github.openPr("feature", "Test");
    s.checks(A, { pull: number });
    expect((await s.call("watch_thread", { checks: A, userRequested: scenario === "exact" })).error).toBe(false);
    await s.restart();
    if (scenario === "exact") await s.call("watch_thread", { checks: A });
    s.github.setStatus("acme/app", number, { head: scenario === "unknown" ? null : B });
    s.checks(A, { ...FAILED, cancelled: ["test"], ...(scenario === "failure" && { failed: ["lint"] }), ...(scenario === "partial" && { more: true }) });
    await s.looks(2);
    if (scenario === "failure" || scenario === "partial") return s.reported(/Checks failed/);
    if (scenario !== "routine") return s.reported(/were cancelled/);
    expect(s.reports()).toEqual([]);
    expect(s.watching()).toEqual([{ checks: "acme/app@" + B, head: B }]);
    expect(JSON.parse((await s.call("current_thread", {})).text).supersededChecks).toMatchObject([{ head: A, replacement: B }]);
    s.checks(B, { oid: B, ...PASSED });
    await s.looks(2);
    await s.reported("Checks passed on acme/app@" + B);
  });

  it.each(["stop", "snooze"])("honors %s before a queued cancellation is replaced", async scenario => {
    const s = await setUp();
    const { number } = s.github.openPr("feature", "Test");
    s.github.setStatus("acme/app", number, { head: A });
    s.checks(A, { pull: number });
    await s.call("watch_thread", { checks: A });
    s.t.backend.pauseForUser(s.self);
    s.checks(A, { ...FAILED, cancelled: ["test"] });
    await s.looks(2);
    expect(s.t.queued(s.self)).toHaveLength(1);
    if (scenario === "stop") expect((await s.call("unwatch_thread", { checks: A })).text).toContain("No longer watching");
    else s.t.backend.snoozeThread(s.self, 30);
    s.github.setStatus("acme/app", number, { head: B });
    if (scenario === "snooze") {
      // A different refresh may finish first. Resume the queue before catch-up.
      const { id } = await s.t.backend.createThread({ projectId: s.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => s.t.statusOf(id) === "idle", "idle");
      await s.t.backend.addLink(id, "acme/app#" + number, "reviewing");
      let release!: () => void;
      s.github.hold = new Promise(resolve => { release = resolve; });
      const count = s.github.queries.length;
      const pending = s.t.backend.refreshLinks(id);
      await waitFor(() => s.github.queries.length > count, "unrelated refresh");
      s.t.backend.unsnoozeThread(s.self);
      s.t.backend.resumeQueue(s.self);
      s.github.hold = null;
      release();
      await pending;
    }
    await s.look();
    expect(s.t.queued(s.self)).toEqual([]);
    s.t.backend.resumeQueue(s.self);
    expect(s.watching()).toEqual(scenario === "stop" ? undefined : [{ checks: "acme/app@" + B, head: B }]);
    expect(s.reports()).toEqual([]);
  });

  it("withdraws a branch cancellation before the new head has checks", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.t.backend.pauseForUser(s.self);
    s.checks(MAIN, { ...FAILED, cancelled: ["test"] });
    await s.looks(2);
    expect(s.t.queued(s.self)).toHaveLength(1);
    s.checks(MAIN, { oid: B, checks: null, running: 0 });
    await s.look();
    expect(s.t.queued(s.self)).toEqual([]);
    s.t.backend.resumeQueue(s.self);
    expect(s.reports()).toEqual([]);
    expect(s.watching()).toMatchObject([{ head: B }]);
    s.checks(MAIN, { oid: B, ...PASSED });
    await s.looks(2);
    await s.reported("Checks passed on acme/app@main at " + B);
  });

  it.each(["push", "rerun", "edited"])("rechecks only untouched cancellations in a mixed queue (%s)", async scenario => {
    const s = await setUp();
    const { number } = s.github.openPr("feature", "Test");
    s.github.setStatus("acme/app", number, { head: A });
    s.checks(A, { pull: number });
    await s.call("watch_thread", { checks: A });
    await s.call("watch_thread", { checks: "main" });
    s.t.backend.pauseForUser(s.self);
    s.checks(A, { ...FAILED, cancelled: ["test"] });
    s.checks(MAIN, { ...FAILED, failed: ["lint"] });
    await s.looks(2);
    const queued = () => s.t.backend.getQueue(s.self).items[0];
    expect(queued().text).toContain("cancelled");
    if (scenario === "edited") s.t.backend.updateQueuedMessage(queued().id, { editor: "test", text: "My message" });
    if (scenario === "rerun") s.checks(A, {});
    else s.github.setStatus("acme/app", number, { head: B });
    await s.look();
    if (scenario === "edited") {
      expect(queued().text).toBe("My message");
      expect(s.watching()).toBeUndefined();
      return;
    }
    expect(queued().text).toContain("lint");
    expect(queued().text).not.toContain("cancelled");
    const head = scenario === "push" ? B : A;
    expect(s.watching()).toMatchObject([{ head }]);
    if (scenario === "rerun") expect(s.t.backend.checkWatches.history(s.self)).toEqual([]);
    s.checks(head, { oid: head, ...FAILED, failed: ["deploy"] });
    await s.looks(2);
    s.t.backend.resumeQueue(s.self);
    await s.reported(/lint.*deploy/s);
  });

  it("doesn't call a cancelled run a failure", async () => {
    const s = await setUp();
    s.checks(A, {});
    expect(await s.call("watch_thread", { checks: A })).toMatchObject({ error: false });
    s.checks(A, { ...FAILED, cancelled: ["test"] });
    await s.look();
    await s.look();
    await s.reported(`Checks on acme/app@${A} were cancelled, not failed. Cancelled: "test".`);
    expect(s.reports()[0]).not.toMatch(/moved|Checks failed/);
  });

  it("takes a short SHA, and prefers a branch of that name", async () => {
    const s = await setUp();
    s.checks("aaaaaaa", {});
    await s.call("watch_thread", { checks: "aaaaaaa" });
    expect(s.watching()).toEqual([{ checks: `acme/app@${A}`, head: A }]);
    // A branch can be named like the start of a SHA.
    await s.call("unwatch_thread", { checks: "a" });
    expect(s.watching()).toHaveLength(1);
    expect((await s.call("unwatch_thread", { checks: "aaaaaaa" })).text).toBe("No longer watching those checks.");
    s.checks("refs/heads/aaaaaaa", { oid: B });
    await s.call("watch_thread", { checks: "aaaaaaa" });
    expect(s.watching()).toEqual([{ checks: "acme/app@aaaaaaa", head: B }]);
  });
});

describe("who hears of the checks", () => {
  it("waits while the thread is snoozed, and asks GitHub nothing for it", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    s.t.backend.snoozeThread(s.self, 60);
    s.github.queries.length = 0;
    await s.look();
    await s.look();
    expect(s.github.queries).toEqual([]);
    expect(s.reports()).toEqual([]);
    s.t.backend.unsnoozeThread(s.self);
    await s.look();
    await s.look();
    await s.reported(/Checks passed/);
  });

  it("puts a report into the turn that's running", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    const release = holdNextTurn(s.t.runners.at(-1)!);
    s.t.backend.sendMessage(s.self, "work");
    await s.look();
    expect([s.reports().length, s.t.backend.getQueue(s.self).items.length, s.t.statusOf(s.self)]).toEqual([1, 0, "running"]);
    release();
    await s.idle();
    await s.reported(/Checks passed/);
  });

  it("keeps a report queued behind a turn through a snooze", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    // A turn that can take the report gets it at once (see steering.test.ts).
    vi.spyOn(s.t.backend as unknown as { canJoinTurn(): boolean }, "canJoinTurn").mockReturnValue(false);
    s.t.backend.sendMessage(s.self, "slow work");
    await waitFor(() => s.t.statusOf(s.self) === "running", "busy");
    await s.look();
    expect(s.t.backend.getQueue(s.self).items).toHaveLength(1);
    s.t.backend.snoozeThread(s.self, 60);
    await waitFor(() => s.t.statusOf(s.self) === "idle", "the turn's end");
    // Held now, which a restart must not take for an older version's updates from GitHub.
    await s.restart();
    s.t.backend.snoozeThread(s.self, 90);
    expect(s.reports()).toEqual([]);
    s.t.backend.unsnoozeThread(s.self);
    await s.reported(/Checks passed/);
    expect(s.t.backend.getEvents(s.self).findLast(({ event }) => event.kind === "user")!.event)
      .toMatchObject({ watchUpdates: [{ github: expect.stringContaining("Checks passed") }] });
  });

  it.each([false, true])("drops a report still waiting when the thread is settled (snoozed: %s)", async (snoozed) => {
    const s = await setUp();
    const { id: other } = await s.t.backend.createThread({ projectId: s.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    // A turn that can take the report gets it at once (see steering.test.ts).
    vi.spyOn(s.t.backend as unknown as { canJoinTurn(): boolean }, "canJoinTurn").mockReturnValue(false);
    s.t.backend.sendMessage(s.self, "slow work");
    await waitFor(() => s.t.statusOf(s.self) === "running", "busy");
    await s.look();
    expect(s.t.backend.getQueue(s.self).items).toHaveLength(1);
    // Queued, or held while it's snoozed. Stopping its turn leaves the queue paused.
    if (snoozed) s.t.backend.snoozeThread(s.self, 60);
    await s.t.backend.interruptThread(s.self, { pauseQueue: true });
    await waitFor(() => s.t.statusOf(s.self) === "idle", "stopped");
    expect((await s.call("settle_thread", { threadId: s.self, userRequested: true }, other)).text).toBe("Settled.\nCleared:\n- 1 undelivered watch update dropped.");
    expect(s.t.backend.getQueue(s.self).items).toEqual([]);
    s.t.backend.unsettleThread(s.self);
    await s.looks(2);
    expect(s.reports()).toEqual([]);
  });

  it("keeps each thread's watch its own, and tells one of several at once", async () => {
    const s = await setUp();
    const start = async () => (await s.t.backend.createThread({ projectId: s.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" })).id;
    const [unwatched, deleted] = [await start(), await start()];
    await waitFor(() => [unwatched, deleted].every((id) => s.t.statusOf(id) === "idle"), "idle");
    for (let i = 0; i < 9; i++) {
      s.checks("refs/heads/b" + i, {});
      await s.call("watch_thread", { checks: "b" + i });
    }
    for (const id of [s.self, unwatched, deleted]) expect((await s.call("watch_thread", { checks: "main" }, id)).error).toBe(false);
    await s.call("unwatch_thread", { checks: "main" }, unwatched);
    await s.t.backend.deleteThread(deleted, false);
    expect(s.watching()).toHaveLength(10);
    s.checks("refs/heads/b0", PASSED);
    s.checks(MAIN, PASSED);
    await s.looks(2);
    await waitFor(() => s.reports().length > 0, "the report");
    expect(s.reports()).toEqual([expect.stringMatching(/^- Checks passed on acme\/app@b0 .*\n- Checks passed on acme\/app@main /m)]);
    expect(s.watching()).toHaveLength(8);
    expect(s.reports(unwatched)).toEqual([]);
  });

  it("pauses while settled, and goes with a deleted thread", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    expect((await s.call("settle_thread", { threadId: s.self })).text).toMatch(/Pending work/);
    await s.t.backend.settleThread(s.self);
    await s.look();
    await s.look();
    expect(s.reports()).toEqual([]);
    expect(s.t.thread(s.self)?.settledAt).not.toBeNull();
    expect(JSON.parse((await s.call("current_thread", {})).text)).not.toHaveProperty("watchingChecks");
    s.t.backend.unsettleThread(s.self);
    await s.look();
    await s.look();
    await s.reported(/Checks passed/);
    await s.call("watch_thread", { checks: "main" });
    await s.t.backend.deleteThread(s.self, false);
    expect(s.t.store.getValue("checkWatches.v1")).toEqual([]);
  });

  it("tries again when the report can't be sent", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    const blocked = vi.spyOn(s.t.backend["watchDelivery"], "deliverWatchNews").mockImplementationOnce(() => { throw new Error("not now"); });
    await s.look();
    expect(blocked).toHaveBeenCalled();
    expect(s.watching()).toHaveLength(1);
    await s.look();
    await s.reported(/Checks passed/);
    // But not for ever.
    await s.call("watch_thread", { checks: "main" });
    blocked.mockImplementation(() => { throw new Error("never"); });
    await s.looks(71);
    expect(s.watching()).toHaveLength(1);
    await s.look(5 * MINUTE);
    expect(s.watching()).toBeUndefined();
  });

  it.each(["pass", "failure", "user input"])("delivers the actual checks alongside pending worker and PR reports when safe (%s)", async scenario => {
    const s = await setUp(60_000);
    const { backend } = s.t;
    const { id } = await backend.createAssistant({});
    const status = { head: A, checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0 };
    s.github.put("acme/app", { kind: "github-pr", number: 1, title: "Search", state: "open", status });
    await backend.addLink(s.self, "acme/app#1", "implementing");
    backend.watchThread(id, s.self, ["finished", "pr-ci"]);
    s.checks(A, {});
    expect((await s.call("watch_thread", { checks: "acme/app@" + A }, id)).error).toBe(false);
    const outcome = scenario === "failure" ? FAILED : PASSED;
    s.checks(A, outcome);
    await s.look();
    backend.sendMessage(s.self, "Ready at " + A, id);
    await s.idle();
    await waitFor(() => backend["watchDelivery"].gathering(id), "worker report pending");
    if (scenario === "user input") {
      backend.sendUserMessage(id, "Do not ship");
      await waitFor(() => s.t.statusOf(id) === "idle", "direct turn");
    }
    s.github.setStatus("acme/app", 1, outcome);
    await s.look();
    expect(s.watching(id)).toBeUndefined();
    expect(s.reports(id)[0]).toContain(scenario === "failure" ? "Checks failed" : "Checks passed");
    await waitFor(() => s.t.statusOf(id) === "idle", "check turn finished");
    // Fire the existing deadline if the batch still needs a turn.
    backend["watchDelivery"]["sendWatchNews"](id);
    await waitFor(() => s.t.statusOf(id) === "idle", "watch turns finished");
    const rows = backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? event.watchUpdates ?? [] : []);
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual(expect.objectContaining({ id: s.self, status: "Finished", body: expect.stringContaining(A) }));
    expect(rows).toContainEqual(expect.objectContaining({ id: s.self, rollup: { kind: "ci", ref: "acme/app#1", head: A } }));
    expect(rows).toContainEqual(expect.objectContaining({ github: expect.stringContaining(A), warning: scenario === "failure" }));
    expect(s.reports(id)).toHaveLength(scenario === "pass" ? 1 : 2);
    expect(s.t.results(id)).toHaveLength(s.reports(id).length + Number(scenario === "user input"));
    if (scenario === "pass") {
      expect(s.reports(id)[0]).toMatch(/finished:.*Ready[^]*CI rollup passing[^]*Checks passed/);
      const before = s.reports(id);
      await s.restart();
      await s.look();
      expect(s.reports(id)).toEqual(before);
      expect(s.watching(id)).toBeUndefined();
    }
  });

  it("keeps the worker report on its timer if the combined check turn cannot start", async () => {
    const s = await setUp(60_000);
    const { backend } = s.t;
    const { id } = await backend.createAssistant({});
    backend.watchThread(id, s.self, ["finished"]);
    expect((await s.call("watch_thread", { checks: "acme/app@main" }, id)).error).toBe(false);
    s.checks(MAIN, PASSED);
    await s.look();
    const delivery = backend["watchDelivery"];
    delivery.tellWatchers(s.self, { kind: "finished", lastReply: "Finding to investigate" });
    const create = backend["createRunner"];
    backend["createRunner"] = () => { throw new Error("No session"); };
    try {
      await s.look();
    } finally {
      backend["createRunner"] = create;
    }
    expect(s.reports(id)[0]).toContain("Finding to investigate");
    expect(s.watching(id)).toHaveLength(1);
    expect(delivery.gathering(id)).toBe(true);
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => { sent.mockRestore(); });
    delivery["sendWatchNews"](id);
    await waitFor(() => s.t.statusOf(id) === "idle", "worker report delivered");
    await s.look();
    expect(sent.mock.calls.map(([input]) => input.text)).toEqual([
      expect.stringContaining("Finding to investigate"), expect.stringContaining("Checks passed"),
    ]);
    expect(s.watching(id)).toBeUndefined();
  });

  it("keeps both PR revisions when a queued report starts the next turn", async () => {
    const s = await setUp(60_000);
    const { backend } = s.t;
    const { id } = await backend.createAssistant({});
    const status = { head: A, checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0 };
    s.github.put("acme/app", { kind: "github-pr", number: 1, title: "Search", state: "open", status });
    await backend.addLink(s.self, "acme/app#1", "implementing");
    backend.watchThread(id, s.self, ["pr-ci"]);
    await s.look();
    backend.sendUserMessage(id, "Follow this");
    await waitFor(() => s.t.statusOf(id) === "idle", "assistant");
    const release = holdNextTurn(s.t.runners.at(-1)!);
    backend.sendUserMessage(id, "Check progress");
    s.github.setStatus("acme/app", 1, PASSED);
    await s.look();
    backend["watchDelivery"]["sendWatchNews"](id);
    expect(s.t.queued(id)).toEqual([expect.stringContaining(A)]);
    s.github.setStatus("acme/app", 1, { head: B });
    await s.look();
    release();
    await waitFor(() => s.t.statusOf(id) === "idle" && !s.t.queued(id).length, "watch turn finished");
    expect(s.reports(id)).toHaveLength(1);
    expect(s.reports(id)[0]).toContain(A);
    expect(s.reports(id)[0]).toContain(B);
    expect(s.reports(id)[0].indexOf(A)).toBeLessThan(s.reports(id)[0].indexOf(B));
  });

  it("leaves a direct status request in charge when checks join the assistant's turn", async () => {
    const s = await setUp();
    const { id } = await s.t.backend.createAssistant({ permissionMode: "auto" });
    expect((await s.call("watch_thread", { checks: "acme/app@main" }, id)).error).toBe(false);
    s.t.backend.sendUserMessage(id, "hello");
    await waitFor(() => s.t.statusOf(id) === "idle", "assistant ready");
    const runner = s.t.runners.at(-1)!;
    const release = holdNextTurn(runner);
    s.t.backend.sendUserMessage(id, "What's the status?");
    s.checks(MAIN, PASSED);
    await s.looks(2);
    await s.reported(/Checks passed/, id);
    const [input, , priority] = vi.mocked(runner.send).mock.calls[1];
    expect(priority).toBe("next");
    expect(input.origin).toBe("From Nimis: Automated input.");
    release();
  });

  it("reaches the assistant's fresh session, which hears of the watch, and needs a repository there", async () => {
    const s = await setUp();
    const { id } = await s.t.backend.createAssistant({ permissionMode: "auto" });
    expect(await s.call("watch_thread", { checks: "main" }, id)).toMatchObject({ error: true, text: expect.stringMatching(/owner\/repo@main/) });
    expect((await s.call("watch_thread", { checks: "acme/app@main" }, id)).error).toBe(false);
    s.t.backend.sendMessage(id, "hello");
    await waitFor(() => s.t.results(id).length > 0 && s.t.statusOf(id) === "idle", "the first turn");
    const session = s.t.thread(id)!.sessionId;
    await s.t.backend.startNewSession(id);
    const told = () => s.t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.includes("this is a new session") ? [event.text] : []);
    await waitFor(() => told().length === 1 && s.t.statusOf(id) === "idle" && s.t.thread(id)!.sessionId !== session, "the fresh session");
    expect(told()[0]).toContain("Checks you're watching: acme/app@main.");
    s.checks(MAIN, PASSED);
    await s.look();
    await s.look();
    await s.reported(/Checks passed/, id);
  });
});

describe("alongside linked PRs", () => {
  it("shares their request", async () => {
    const s = await setUp();
    s.github.put("acme/app", { kind: "github-pr", number: 7, title: "Seven", state: "open" });
    expect((await s.call("link", { target: "acme/app#7" })).error).toBe(false);
    s.checks(MAIN, {});
    await s.call("watch_thread", { checks: "main" });
    s.github.queries.length = 0;
    await s.look();
    expect(s.github.queries).toEqual([expect.objectContaining({ numbers: [7], commits: [MAIN] })]);
  });

  async function endUnsuccessfully(s: Awaited<ReturnType<typeof setUp>>, stop: boolean) {
    s.t.backend.sendMessage(s.self, stop ? "slow" : "fail");
    if (stop) await s.t.backend.interruptThread(s.self);
    await waitFor(() => s.t.statusOf(s.self) === (stop ? "idle" : "error"), "earlier turn ended");
  }

  function silenceReport(s: Awaited<ReturnType<typeof setUp>>) {
    const runner = s.t.runners[0];
    const send = runner.send.bind(runner);
    vi.spyOn(runner, "send").mockImplementationOnce((input, uuid) => send({ ...input, text: "silent" }, uuid));
  }

  it("rechecks a finished PR without carrying an unmerged closure through checks", async () => {
    const s = await setUp();
    await s.t.backend.updateSettings({ autoLink: false });
    s.github.put("acme/app", { kind: "github-pr", number: 7, title: "Seven", state: "open" });
    await s.call("link", { target: "acme/app#7" });
    await s.look();
    await s.call("watch_thread", { checks: "main" });
    s.github.setState("acme/app", 7, "closed");
    await s.look();
    expect(s.t.thread(s.self)!.links).toMatchObject([{ state: "closed" }]);
    s.github.setState("acme/app", 7, "open");
    s.checks(MAIN, PASSED);
    await s.looks(2);
    await s.reported(/Checks passed/);
    await s.idle();
    expect(s.t.thread(s.self)!.settledAt).toBeNull();
  });

  it.each(["warning", "warning then pass", "stop", "error", "both pass", "silent"])("rechecks a merge first seen after a report (%s)", async outcome => {
    const s = await setUp();
    s.github.put("acme/app", { kind: "github-pr", number: 7, title: "Seven", state: "open" });
    await s.call("link", { target: "acme/app#7" });
    await s.look();
    await s.call("watch_thread", { checks: "main" });
    const another = outcome !== "warning";
    if (another) {
      s.checks(B, { oid: B });
      await s.call("watch_thread", { checks: B });
    }
    if (outcome === "stop" || outcome === "error") await endUnsuccessfully(s, outcome === "stop");
    if (outcome === "silent") silenceReport(s);
    const warning = outcome.startsWith("warning");
    s.checks(MAIN, warning ? FAILED : PASSED);
    await s.looks(2);
    await s.idle();
    expect(s.reports()[0]).toMatch(warning ? /Checks failed/ : /Checks passed/);
    expect(!!s.t.store.finalReply(s.self, s.t.store.lastSuccessfulEnd(s.self))).toBe(outcome !== "silent");
    s.github.setState("acme/app", 7, "merged");
    await s.look();
    expect(s.t.thread(s.self)!.links).toMatchObject([{ state: "merged" }]);
    if (another) {
      s.checks(B, { oid: B, ...PASSED });
      await s.looks(2);
      await s.idle();
      expect(s.reports()[1]).toMatch(/Checks passed/);
    }
    expect(s.t.thread(s.self)!.settledAt !== null).toBe(outcome === "both pass");
  });

  it.each(["pass", "fail", "cancel", "new input", "opt out", "default off", "same poll failure", "restart", "no reply", "prior failure", "prior stop", "restart after stop"])(
    "rechecks a merge after the watch report (%s)", async outcome => {
      const s = await setUp();
      s.github.put("acme/app", { kind: "github-pr", number: 7, title: "Seven", state: "open" });
      await s.call("link", { target: "acme/app#7" });
      await s.look();
      await s.call("watch_thread", { checks: "main" });
      if (outcome === "prior failure" || outcome === "prior stop" || outcome === "restart after stop") {
        await endUnsuccessfully(s, outcome !== "prior failure");
      }
      if (outcome === "restart after stop") {
        await s.restart();
        expect(s.t.store.stoppedSinceMessage(s.self)).toBe(true);
      }
      const fails = outcome === "fail" || outcome === "same poll failure";
      if (outcome === "same poll failure") {
        s.checks(MAIN, FAILED);
        await s.look();
      }
      s.github.setState("acme/app", 7, "merged");
      await s.look();
      expect(s.t.thread(s.self)!.links).toMatchObject([{ state: "merged" }]);
      expect(s.t.thread(s.self)!.settledAt).toBeNull();
      if (outcome === "restart") await s.restart();
      if (outcome === "opt out") {
        s.t.backend.setAutoSettle(s.self, false);
        s.t.backend.setAutoSettle(s.self, true);
      }
      if (outcome === "default off") {
        await s.t.backend.updateSettings({ autoSettleMerged: false });
        await s.t.backend.updateSettings({ autoSettleMerged: true });
      }
      if (outcome === "no reply") silenceReport(s);
      if (outcome === "new input") {
        s.t.backend.sendMessage(s.self, "Another assignment");
        await s.idle();
      }
      if (outcome === "cancel") await s.call("unwatch_thread", { checks: "main" });
      else {
        s.checks(MAIN, fails ? FAILED : PASSED);
        await s.looks(2);
        await s.reported(fails ? /failed/i : /Checks passed/);
        await s.idle();
      }
      await s.look();
      if (outcome === "no reply") {
        expect(s.t.store.lastTurnSucceeded(s.self)).toBe(true);
        expect(s.t.store.listMessageEvents(s.self, 1)[0].event.kind).toBe("user");
      }
      const done = outcome === "pass" || outcome === "restart";
      expect(s.t.thread(s.self)!.settledAt !== null).toBe(done);
      expect(s.t.eventKinds(s.self).filter(k => k === "auto-settled")).toHaveLength(done ? 1 : 0);
      if (!done) {
        expect((await s.call("settle_thread", { threadId: s.self })).error).toBe(false);
        await waitFor(() => s.t.thread(s.self)!.settledAt !== null, "settled");
      }
    });

  it("is named when the thread is settled at the user's request", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    const { id: other } = await s.t.backend.createThread({ projectId: s.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => s.t.statusOf(other) === "idle", "idle");
    expect((await s.call("settle_thread", { threadId: s.self, userRequested: true }, other)).text)
      .toBe("Settled.\nLeft as is:\n- Its watch on the checks of acme/app@main is paused until it's reopened.");
  });
});

describe("asking for them", () => {
  it("refuses what it can't watch", async () => {
    const s = await setUp();
    for (const [input, message] of [
      [{ checks: "nope" }, /no branch or commit/],
      [{ checks: "main; rm" }, /branch or commit SHA/],
      [{ checks: "main~1" }, /branch or commit SHA/],
      [{ checks: "" }, /branch or commit SHA/],
      [{ checks: "main", events: ["finished"] }, /checks alone/],
      [{ events: ["finished"] }, /threadId and events, or checks/],
      [{ threadId: "x" }, /threadId and events, or checks/],
    ] as const) {
      expect(await s.call("watch_thread", input), JSON.stringify(input)).toMatchObject({ error: true, text: expect.stringMatching(message) });
      expect(s.watching()).toBeUndefined();
    }
  });

  it("doesn't call a branch missing when GitHub failed to read it", async () => {
    const s = await setUp();
    vi.spyOn(s.github, "query").mockResolvedValueOnce({ items: {}, heads: {} });
    expect(await s.call("watch_thread", { checks: "main" })).toEqual({ error: true, text: expect.stringMatching(/couldn't read those checks. Try again/) });
    expect(s.watching()).toBeUndefined();
  });

  it("starts no watch once the call was abandoned", async () => {
    const s = await setUp();
    let release!: () => void;
    s.github.hold = new Promise(resolve => { release = resolve; });
    const abort = new AbortController();
    const asked = s.github.queries.length;
    const watching = s.t.backend.checkWatches.watch(s.self, "main", abort.signal);
    await waitFor(() => s.github.queries.length > asked, "the lookup");
    abort.abort();
    release();
    await expect(watching).rejects.toThrow();
    expect(s.watching()).toBeUndefined();
  });

  it("says why GitHub couldn't be asked, and limits how many run at once", async () => {
    const s = await setUp();
    s.github.failWith = new Error("offline");
    expect(await s.call("watch_thread", { checks: "main" })).toMatchObject({ error: true, text: expect.stringMatching(/offline/) });
    s.github.failWith = null;
    for (let i = 0; i < 10; i++) {
      s.checks("refs/heads/b" + i, {});
      expect((await s.call("watch_thread", { checks: "b" + i })).error).toBe(false);
    }
    expect(await s.call("watch_thread", { checks: "main" })).toMatchObject({ error: true, text: expect.stringMatching(/at most 10/) });
    expect((await s.call("watch_thread", { checks: "b1" })).error).toBe(false);
  });
});
