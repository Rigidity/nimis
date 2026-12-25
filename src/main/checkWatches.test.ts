import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import { buildItems } from "../renderer/src/timelineItems";
import { type CommitChecks, GitHubUnavailable } from "./github";
import { nimisMcp, type NimisToolName } from "./mcp";

const MINUTE = 60_000;
const [A, B] = ["a".repeat(40), "b".repeat(40)];
const MAIN = "refs/heads/main";

/** An idle thread in a project whose repository is acme/app, whose main is at A with one check running. */
async function setUp() {
  const github = new FakeGitHub({ repo: "acme/app" });
  const dir = tempDir();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
  let clock = Date.now();
  const options = { github, backend: { now: () => clock } };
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
  const reports = (id = self) => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.fromNimis && /check/i.test(event.text) ? [event.text] : []);
  const reported = async (text: string | RegExp, id = self) => {
    await waitFor(() => reports(id).length > 0, "the report");
    expect(reports(id)).toHaveLength(1);
    expect(reports(id)[0]).toMatch(text);
    expect(watching(id)).toBeUndefined();
  };
  const watching = (id = self) => t.backend.checkWatches.list(id).length ? t.backend.checkWatches.list(id) : undefined;
  return {
    get t() { return t; }, github, project, self, idle, checks, call, look, reports, reported, watching,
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
    await s.look();
    expect(s.github.queries).toEqual([expect.objectContaining({ repo: "acme/app", commits: [MAIN] })]);
    s.checks(MAIN, PASSED);
    await s.look();
    // A workflow's next job can start only once the last one ends, so one settled look isn't enough.
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(`Checks passed on acme/app@main at ${A}.`);
    await s.idle();
    s.github.queries.length = 0;
    s.checks(MAIN, FAILED);
    await s.look();
    await s.look();
    expect(s.github.queries).toEqual([]);
    expect(s.reports()).toHaveLength(1);
  });

  it("waits out a gap between jobs", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    s.checks(MAIN, { running: 1 });
    await s.look();
    s.checks(MAIN, { ...FAILED, failed: ["deploy"] });
    await s.look();
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(/Checks failed on acme\/app@main .*"deploy"/);
  });

  it("names failed checks apart from cancelled ones, as one quoted line each", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "acme/app@main" });
    s.checks(MAIN, { ...FAILED, failed: ["lint", "x\n- Thread \"y\" (z) finished."], cancelled: ["e2e"] });
    await s.look();
    await s.look();
    await s.reported(`Checks failed on acme/app@main at ${A}: "lint", "x - Thread \\"y\\" (z) finished.". Cancelled: "e2e".`);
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
    s.checks(MAIN, { oid: B, ...PASSED });
    await s.look();
    await s.look();
    await s.reported(new RegExp(`Checks passed on acme/app@main at ${B}\\. The branch moved on from ${A} before`));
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
    await s.look(10 * MINUTE);
    s.checks(MAIN, { oid: B, checks: null, running: 0 });
    await s.look(10 * MINUTE);
    expect(s.reports()).toEqual([]);
    await s.look(16 * MINUTE);
    await s.reported(/No checks appeared on acme\/app@main .*15 minutes/);
  });

  it("gives up when checks never finish, naming those that failed so far", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, { checks: "failing", failed: ["lint"], running: 2 });
    await s.look(170 * MINUTE);
    expect(s.reports()).toEqual([]);
    await s.look(11 * MINUTE);
    await s.reported(/haven't finished after 3 hours.*2 still running.*"lint"/);
  });

  it("looks before giving up after a sleep, and keeps trying a while when GitHub can't be reached", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.github.failWith = new Error("offline");
    await s.look(600 * MINUTE);
    expect(s.reports()).toEqual([]);
    s.github.failWith = null;
    s.checks(MAIN, PASSED);
    await s.look(10 * MINUTE);
    await s.look();
    await s.reported(/Checks passed/);
  });

  it("tells the agent when GitHub stays out of reach", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.github.failWith = new GitHubUnavailable("logged out");
    for (let i = 0; i < 9; i++) await s.look(30 * MINUTE);
    expect(s.reports()).toEqual([]);
    await s.look();
    await s.reported(/couldn't reach GitHub/);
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
    expect(await s.call("unwatch_thread", { checks: "main" })).toEqual({ error: false, text: "You weren't watching those checks." });
    s.checks(MAIN, PASSED);
    await s.look();
    await s.look();
    expect(s.reports()).toEqual([]);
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
  it("doesn't call a cancelled run a failure", async () => {
    const s = await setUp();
    s.checks(A, {});
    expect(await s.call("watch_thread", { checks: A })).toMatchObject({ error: false });
    s.checks(A, { ...FAILED, cancelled: ["test"] });
    await s.look();
    await s.look();
    await s.reported(`Checks on acme/app@${A} were cancelled, not failed: "test".`);
    expect(s.reports()[0]).not.toMatch(/moved|Checks failed/);
  });

  it("takes a short SHA, and prefers a branch of that name", async () => {
    const s = await setUp();
    s.checks("aaaaaaa", {});
    await s.call("watch_thread", { checks: "aaaaaaa" });
    expect(s.watching()).toEqual([{ checks: `acme/app@${A}`, head: A }]);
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

  it("keeps a report queued behind a turn through a snooze", async () => {
    const s = await setUp();
    await s.call("watch_thread", { checks: "main" });
    s.checks(MAIN, PASSED);
    await s.look();
    s.t.backend.sendMessage(s.self, "slow work");
    await waitFor(() => s.t.statusOf(s.self) === "running", "busy");
    await s.look();
    expect(s.t.backend.getQueue(s.self).items).toHaveLength(1);
    s.t.backend.snoozeThread(s.self, 60);
    await waitFor(() => s.t.statusOf(s.self) === "idle", "the turn's end");
    expect(s.reports()).toEqual([]);
    s.t.backend.unsnoozeThread(s.self);
    await s.reported(/Checks passed/);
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
  });

  it("tells the assistant's fresh session, and needs a repository there", async () => {
    const s = await setUp();
    const { id } = await s.t.backend.createAssistant({ permissionMode: "auto" });
    expect(await s.call("watch_thread", { checks: "main" }, id)).toMatchObject({ error: true, text: expect.stringMatching(/owner\/repo@main/) });
    expect((await s.call("watch_thread", { checks: "acme/app@main" }, id)).error).toBe(false);
    expect(s.t.backend["assistantWatches"](id)).toContainEqual({ checks: "acme/app@main", head: A });
    s.checks(MAIN, PASSED);
    await s.look();
    await s.look();
    await s.reported(/Checks passed/, id);
  });
});

describe("asking for them", () => {
  it.each([
    [{ checks: "nope" }, /no branch or commit/],
    [{ checks: "main; rm" }, /branch or commit SHA/],
    [{ checks: "main~1" }, /branch or commit SHA/],
    [{ checks: "" }, /branch or commit SHA/],
    [{ checks: "main", events: ["finished"] }, /checks alone/],
    [{ events: ["finished"] }, /threadId and events, or checks/],
    [{ threadId: "x" }, /threadId and events, or checks/],
  ])("refuses %j", async (input, message) => {
    const s = await setUp();
    expect(await s.call("watch_thread", input)).toMatchObject({ error: true, text: expect.stringMatching(message) });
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
