import { describe, expect, it } from "vitest";
import { setUp } from "../test/watching";
import { holdNextTurn, makeProject, waitFor, withhold } from "../test/helpers";
import { resetFakeUsage } from "../sandbox/fakeRunner";
import { coveredInputs } from "./resume";
import { watchFields } from "./watchDelivery";
import { watchReport } from "./watches";
import { FIRST_VISIT_MS, nextLook, SAME_VISIT_MS } from "./dashboardPage";

describe("nextLook", () => {
  it("goes back a day the first time", () => {
    expect(nextLook(null, FIRST_VISIT_MS + 5)).toEqual({ at: FIRST_VISIT_MS + 5, since: 5 });
  });

  it("keeps what's done listed through one visit, and starts another after a break", () => {
    const first = { at: 1000, since: 10 };
    const same = nextLook(first, 1000 + SAME_VISIT_MS - 1);
    expect(same).toEqual({ at: 1000 + SAME_VISIT_MS - 1, since: 10 });
    expect(nextLook(same, same.at + SAME_VISIT_MS)).toEqual({ at: same.at + SAME_VISIT_MS, since: same.at });
  });

  it("copes with a clock that went back", () => {
    expect(nextLook({ at: 9000, since: 8000 }, 500)).toEqual({ at: 500, since: 500 });
  });
});

describe("the dashboard's reads", () => {
  it("records a look only when the user is looking", async () => {
    const t = await makeProject();
    t.store.setSetting("dashboardLook", { at: 1000, since: 10 });
    expect(t.backend.dashboardLive(false).since).toBe(1000);
    expect(t.store.getValue("dashboardLook")).toEqual({ at: 1000, since: 10 });
    expect(t.backend.dashboardLive(true).since).toBe(1000);
    const saved = t.store.getValue<{ at: number; since: number }>("dashboardLook")!;
    expect(saved.since).toBe(1000);
    expect(Date.now() - saved.at).toBeLessThan(60_000);
    // Still the same visit, for every device that asks.
    expect(t.backend.dashboardLive(false).since).toBe(1000);
  });

  it("says which open thread hears when another finishes, and what it last replied", async () => {
    const t = await makeProject();
    const start = async (prompt: string) => {
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
      await waitFor(() => t.statusOf(id) === "idle", "the turn");
      return id;
    };
    const [lead, worker, other] = [await start("hello"), await start("hello"), await start("hello")];
    t.backend.watchThread(lead, worker, ["finished"]);
    t.backend.watchThread(lead, other, ["failed"]);
    const heardBy = (id = worker) => t.backend.dashboardLive(false).open[id].heardBy;
    expect(heardBy(other)).toEqual([]);
    expect(heardBy()).toEqual([lead]);
    expect(t.backend.latestReply(worker)?.text).toBe("You said: hello");
    // The user's own message gets its answer on the page.
    t.backend.sendUserMessage(worker, "hello again");
    await waitFor(() => t.backend.latestReply(worker)?.text === "You said: hello again" && t.statusOf(worker) === "idle", "the answer");
    expect(heardBy()).toEqual([]);
    t.backend.sendMessage(worker, "carry on", lead);
    await waitFor(() => t.backend.latestReply(worker)?.text.includes("carry on") === true && t.statusOf(worker) === "idle", "the delegated turn");
    expect(heardBy()).toEqual([lead]);
    expect(t.backend.dashboardLive(false).open[worker].coordinators).toEqual([lead]);
    withhold(t.store, lead);
    expect(t.backend.dashboardLive(false).open[worker]).toMatchObject({ coordinators: [], heardBy: [] });
  });

  it("counts only watch updates delivered to the active turn, including queued updates", async () => {
    const t = await setUp();
    const worker = await t.start();
    const other = await t.start();
    const status = { head: "abc", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0 };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.refreshLinks(worker);
    for (const id of [worker, other]) t.backend.watchThread(t.self, id, ["finished", "pr-ci"]);
    const open = () => t.backend.dashboardLive(false).open;
    const finish = holdNextTurn(t.runners[0]);
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.statusOf(t.self) === "running", "CI update");
    expect(open()[worker].attendedBy).toMatchObject([{ id: t.self, pr: "acme/app#1" }]);
    t.backend.sendMessage(other, "continue", t.self);
    await waitFor(() => t.backend.getQueue(t.self).items.length > 0, "queued report");
    expect(open()[other].attendedBy).toBeUndefined();
    const release = holdNextTurn(t.runners[0]);
    finish();
    await waitFor(() => t.notes(t.self).length === 2, "delivered report");
    expect(open()[worker].attendedBy).toBeUndefined();
    expect(open()[other].attendedBy).toMatchObject([{ id: t.self }]);
    t.backend["trackTask"](t.self, { kind: "task", change: "started", taskId: "job", background: true });
    release();
    await waitFor(() => t.idle(t.self), "report handled");
    expect(open()[other].attendedBy).toMatchObject([{ id: t.self }]);
    t.backend["trackTask"](t.self, { kind: "task", change: "ended", taskId: "job", status: "completed" });
    expect(open()[other].attendedBy).toMatchObject([{ id: t.self }]);
    t.backend["onAgentEvent"](t.self, { type: "turn-start" });
    expect(open()[other].attendedBy).toMatchObject([{ id: t.self }]);
    t.github.setStatus("acme/app", 1, { checks: "passing" });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.backend.getQueue(t.self).items.length > 0, "another CI update");
    const resume = holdNextTurn(t.runners[0]);
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.self).items[0].id, "steer");
    expect(open()[worker].attendedBy).toMatchObject([{ id: t.self, pr: "acme/app#1" }]);
    expect(open()[other].attendedBy).toMatchObject([{ id: t.self }]);
    t.backend["onAgentEvent"](t.self, { type: "record", event: { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null } });
    expect(open()[other].attendedBy).toBeUndefined();
    resume();
    await waitFor(() => t.idle(t.self), "steered report handled");
    expect(open()[worker].attendedBy).toBeUndefined();
  });

  it("retains a PR-specific report when resuming interrupted messages", async () => {
    const t = await setUp();
    const id = await t.start();
    t.backend.watchThread(t.self, id, ["finished", "pr"]);
    const ref = "Acme/App#2";
    const links = [1, 2].map(n => ({ kind: "github-pr", role: "implementing", title: "Work", ref: `Acme/App#${n}`, url: null } as const));
    const report = watchReport({ id, title: "Worker", links }, { kind: "pr", ref, change: "stalled" })!;
    const fields = watchFields([{ ...report, event: "pr", source: ref, key: "stalled", urgent: true }]);
    t.store.appendEvent(t.self, { kind: "user", uuid: "news", text: report.line, fromNimis: true, ...fields });
    const covered = coveredInputs(t.backend.getEvents(t.self), ["news"]);
    t.store.appendEvent(t.self, { kind: "resumed", uuid: "resume", covers: ["news"] });
    t.backend["startTurn"](t.self, "continue", "resume", 1, false, undefined, covered);
    expect(t.backend.dashboardLive(false).open[id].attendedBy).toMatchObject([{ id: t.self, pr: "acme/app#2" }]);
    await waitFor(() => t.idle(t.self), "resumed turn");
    expect(t.backend.dashboardLive(false).open[id].attendedBy).toBeUndefined();
  });

  it("counts only a coordinator that can hear of it, and tells stopped work from finished", async () => {
    const t = await makeProject();
    const create = async (prompt: string) => (await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" })).id;
    const [first, second, worker] = [await create("hello"), await create("hello"), await create("hello")];
    await waitFor(() => [first, second, worker].every((id) => t.statusOf(id) === "idle"), "the turns");
    t.backend.watchThread(first, worker, ["finished"]);
    t.backend.watchThread(second, worker, ["finished"]);
    const of = (id: string) => t.backend.dashboardLive(false).open[id];
    expect(of(worker)).toEqual({ stopped: false, coordinators: [first, second], heardBy: [first, second] });
    t.backend["queuePaused"].set(first, "Paused.");
    expect(of(worker)).toMatchObject({ coordinators: [first, second], heardBy: [second] });
    t.backend.sendMessage(worker, "slow", second);
    await waitFor(() => t.statusOf(worker) === "running", "the slow turn");
    expect(of(worker).stopped).toBeNull();
    await t.backend.interruptThread(worker);
    await waitFor(() => t.statusOf(worker) === "idle", "the stop");
    expect(of(worker).stopped).toBe(true);
    // As after a restart, which forgets what only the running app knew.
    t.backend["lastTurnStopped"].delete(worker);
    expect(of(worker).stopped).toBe(true);
    // As a quit in the middle of a turn leaves it.
    t.store.appendEvent(second, { kind: "user", text: "more" });
    t.store.appendEvent(second, { kind: "error", text: "Nimis quit during this turn." });
    expect(of(second).stopped).toBe(true);
    expect(t.backend.latestReply(second)).toMatchObject({ text: "", error: "Nimis quit during this turn." });
    // A notice after a finished turn, as when a PR's conflicts couldn't be resolved, isn't how it ended.
    t.store.appendEvent(first, { kind: "error", text: "Paused conflict resolution." });
    expect(of(first).stopped).toBe(false);
    expect(t.backend.latestReply(first)?.text).toBe("You said: hello");
  });

  it("remembers across a restart that work after a finished turn was cut off", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    const stopped = () => t.backend.dashboardLive(false).open[id].stopped;
    expect(stopped()).toBe(false);
    // As when its background work, or a turn resumed for it, is lost to a quit.
    t.backend["cutOff"](id, "Nimis quit while its background work ran.");
    expect(stopped()).toBe(true);
    t.backend["lastTurnStopped"].delete(id);
    expect(stopped()).toBe(true);
    expect(t.backend.latestReply(id)).toMatchObject({ text: "You said: hello", error: "Nimis quit while its background work ran." });
    t.backend.sendMessage(id, "carry on");
    await waitFor(() => t.backend.latestReply(id)?.text === "You said: carry on" && t.statusOf(id) === "idle", "the next turn");
    expect(stopped()).toBe(false);
    // What only the running app knows counts as well.
    t.backend["lastTurnStopped"].add(id);
    expect(stopped()).toBe(true);
  });

  it("doesn't count on a coordinator that the usage limit has stopped", async () => {
    resetFakeUsage();
    const t = await makeProject();
    const create = async () => (await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" })).id;
    const [lead, worker] = [await create(), await create()];
    await waitFor(() => [lead, worker].every((id) => t.statusOf(id) === "idle"), "the turns");
    t.backend.watchThread(lead, worker, ["finished"]);
    const heardBy = () => t.backend.dashboardLive(false).open[worker].heardBy;
    expect(heardBy()).toEqual([lead]);
    await t.backend.updateSettings({ usageStopPercent: 10 });
    expect(heardBy()).toEqual([]);
    await t.backend.updateSettings({ usageStopPercent: null });
    expect(heardBy()).toEqual([lead]);
  });

  it("passes on what Codex asked along with its reply", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(t.backend.latestReply(id)).not.toHaveProperty("optional");
    const optional = [{ title: "Tidy the tests too?", options: ["Yes", "Later"] }];
    t.store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "Done.", optionalQuestions: optional }] });
    expect(t.backend.latestReply(id)).toMatchObject({ text: "Done.", optional });
  });

  it("doesn't take the reply before a failed turn for its report", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    t.backend.sendMessage(id, "fail");
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    expect(t.backend.latestReply(id)).toBeNull();
  });

  it("knows which PRs merged since the last look, not ones linked after they merged", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const link = { threadId: id, kind: "github-pr", url: null, role: "implementing", source: "user", title: null, dismissed: false } as const;
    const save = (id: string, ref: string, state: string, createdAt: number, updatedAt: number) => t.store.saveLink({ ...link, id, ref, state, createdAt, updatedAt } as unknown as Parameters<typeof t.store.saveLink>[0]);
    const now = Date.now();
    save("1", "Acme/web#1", "open", now - 9000, now - 9000);
    save("1", "Acme/web#1", "merged", now - 9000, now - 1000);
    save("2", "acme/web#2", "merged", now - 500, now - 500);
    expect(t.backend.dashboardLive(false).merged).toEqual({ "acme/web#1": now - 1000 });
    t.store.setSetting("dashboardLook", { at: now - 500, since: now - 500 });
    expect(t.backend.dashboardLive(false).merged).toEqual({});
  });
});
