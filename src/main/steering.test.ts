import { describe, expect, it, vi } from "vitest";
import { reviewTarget } from "@shared/dashboardReview";
import type { PrStatus } from "@shared/types";
import { compactReports } from "@shared/watchNote";
import { holdNextTurn, makeProject, waitFor } from "../test/helpers";
import { ghProject } from "../test/ghProject";
import { ALL, setUp } from "../test/watching";
import { createHandlers } from "./api";
import { watchReport } from "./watches";
import { prIdentity } from "@shared/workDecision";

/** A local thread held in its turn until `release`, with what its session was sent since. */
async function busy(provider: "claude" | "codex" = "claude") {
  const t = await makeProject();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider });
  const idle = () => waitFor(() => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length, "idle");
  await idle();
  const runner = t.runners.at(-1)!;
  const release = holdNextTurn(runner);
  const sent = runner.send as ReturnType<typeof vi.fn>;
  t.backend.sendUserMessage(id, "the task");
  const api = createHandlers(t.backend, {} as never);
  return {
    ...t, id, idle, release, api,
    say: (text: string, later?: boolean) => api.sendMessage(id, text, undefined, false, undefined, later),
    /** Each message sent to the session after the task, with whether it went into the running turn. */
    sent: () => sent.mock.calls.slice(1).map(([input, , priority]) => [(input as { text: string }).text, priority === "next"]),
    queued: () => t.backend.getQueue(id).items.map((m) => m.text),
  };
}

describe("messages the user writes while a turn runs", () => {
  it("stores the two composer defaults independently and leaves other sends alone", async () => {
    const t = await busy();
    const { backend, store } = t;
    expect(backend.getSettings()).toMatchObject({ assistantAction: "steer", workerAction: "steer" });
    await backend.updateSettings({ workerAction: "queue" });
    expect(backend.getSettings()).toMatchObject({ assistantAction: "steer", workerAction: "queue" });
    await backend.updateSettings({ assistantAction: "queue" });
    for (const key of ["assistantAction", "workerAction"] as const) {
      await expect(backend.updateSettings({ [key]: "invalid" })).rejects.toThrow("Choose Steer or Queue");
      expect(backend.getSettings()[key]).toBe("queue");
      store.setSetting(key, "invalid");
      expect(backend.getSettings()[key]).toBe("steer");
      await backend.updateSettings({ [key]: "queue" });
    }
    t.say("comment on a change");
    expect(t.sent()).toEqual([["comment on a change", true]]);
    t.release();
  });

  it("keeps Queue behind a pause even when the turn ends before files finish copying", async () => {
    const t = await busy();
    t.backend.pauseForUser(t.id);
    t.release();
    await t.idle();
    t.say("later", true);
    expect(t.queued()).toEqual(["later"]);
    expect(t.sent()).toEqual([]);
    t.say("idle Send");
    expect(t.sent()).toEqual([["idle Send", false]]);
    expect(t.queued()).toEqual(["later"]);
  });

  it.each(["claude", "codex"] as const)("go into the turn once each, in order (%s)", async (provider) => {
    const t = await busy(provider);
    t.say("use tabs");
    t.say("and add a test");
    expect(t.sent()).toEqual([["use tabs", true], ["and add a test", true]]);
    expect(t.queued()).toEqual([]);
    t.release();
    await t.idle();
    expect(t.sent()).toHaveLength(2);
    expect(t.backend.unreadMessages(t.id, 0).size).toBe(0);
  });

  it("wait if the user chose to queue them, while corrections still go in", async () => {
    const t = await busy();
    t.say("then write the changelog", true);
    t.say("use tabs");
    expect(t.sent()).toEqual([["use tabs", true]]);
    expect(t.queued()).toEqual(["then write the changelog"]);
    // Editing one doesn't make it part of the current work.
    const [{ id }] = t.backend.getQueue(t.id).items;
    t.backend.updateQueuedMessage(id, { editor: "w", text: "then write the release notes" });
    t.say("no, spaces");
    expect(t.queued()).toEqual(["then write the release notes"]);
    t.release();
    await t.idle();
    expect(t.sent()).toEqual([["use tabs", true], ["no, spaces", true], ["then write the release notes", false]]);
  });

  it("go into the turn ahead of other threads' assignments, which wait", async () => {
    const t = await busy();
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    t.backend.sendMessage(t.id, "a new assignment", other.id);
    t.say("use tabs");
    expect(t.sent()).toEqual([["use tabs", true]]);
    expect(t.queued()).toEqual(["a new assignment"]);
    t.release();
  });

  it.each<[string, (t: Awaited<ReturnType<typeof busy>>) => void | Promise<void>, number?]>([
    ["queued on a linked desktop", (t) => void t.backend.sendUserMessage(t.id, "other work")],
    ["a command", (t) => void t.say("/context")],
    ["another thread's that they edited", (t) => {
      t.backend.sendMessage(t.id, "other work", t.id);
      t.backend.updateQueuedMessage(t.backend.getQueue(t.id).items[0].id, { editor: "w", text: "other work, edited" });
    }],
    ["a reply about a result", async (t) => {
      const { id, revision } = await t.backend.notes.shareOutcome(t.id, { title: "Report", text: "Done", choices: [] });
      expect(t.api.dashboardReply(t.id, { target: { outcome: id, revision }, text: "also try the next idea" })).toBe("queued");
    }],
  ])("go in ahead of what waits on purpose (%s)", async (_, wait) => {
    const t = await busy();
    await wait(t);
    expect(t.queued()).toHaveLength(1);
    t.say("use tabs");
    expect(t.sent()).toEqual([["use tabs", true]]);
    expect(t.queued()).toHaveLength(1);
    t.release();
  });

  it("aren't held back by one written while the worktree was set up", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "worktree" });
    const api = createHandlers(t.backend, {} as never);
    api.sendMessage(id, "after the first turn", undefined, true);
    expect(t.queued(id)).toEqual(["after the first turn"]);
    await waitFor(() => t.statusOf(id) === "running", "the first turn");
    // One whose upload finished only now was still meant for after it.
    api.sendMessage(id, "and this", undefined, true);
    api.sendMessage(id, "use tabs");
    expect(t.queued(id)).toEqual(["after the first turn", "and this"]);
  });

  it.each<["claude" | "codex", string, object | null, boolean]>([
    ["claude", "nothing", null, true],
    ["claude", "a tool's results", { kind: "tool-results", results: [] }, false],
    ["claude", "a sub-agent's results", { kind: "tool-results", results: [], agent: "a" }, true],
    ["claude", "a reply that was under way", { kind: "reply", blocks: [{ type: "text", text: "Looking" }] }, true],
    ["claude", "the results of one of a step's two calls", ["a", "b"].map((id) => ({ kind: "reply", blocks: [{ type: "tool", id, name: "Bash", input: {} }] })).concat({ kind: "tool-results", results: [{ toolId: "a" }] } as never), true],
    ["claude", "the end of the turn before the one that took them in", { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [] }, false],
    ["codex", "nothing", null, false],
  ])("say so if the turn fails before they're read (%s, after %s)", async (provider, _, step, unread) => {
    const t = await busy(provider);
    t.say("use tabs");
    for (const event of step ? [step].flat() : []) t.store.appendEvent(t.id, event as never);
    t.backend["stopAccountWork"](provider, "Stopped at the usage limit.", "Paused at the usage limit.");
    const left = t.backend.unreadMessages(t.id, 0);
    expect([...left.values()].map(({ event }) => event.text)).toEqual(unread ? ["use tabs"] : []);
    if (!unread) return;
    t.backend.resendMessage(t.id, [...left.keys()][0]);
    expect([...t.backend.unreadMessages(t.id, 0).values()]).toMatchObject([{ resent: true }]);
  });

  it.each<[string, object]>([
    ["stopped", { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [] }],
    ["failed", { kind: "error", text: "The session crashed." }],
    ["was cut off", { kind: "resumed", text: "Carry on.", uuid: "r", covers: [] }],
  ])("don't say so once read because an earlier turn that %s left a call unfinished", async (_, ended) => {
    const t = await busy();
    const add = (...events: object[]) => { for (const event of events) t.store.appendEvent(t.id, event as never); };
    const call = (id: string) => ({ kind: "reply", blocks: [{ type: "tool", id, name: "Bash", input: {} }] });
    add(call("left"), ended);
    t.say("use tabs");
    add(call("done"), { kind: "tool-results", results: [{ toolId: "done" }] });
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect(t.backend.unreadMessages(t.id, 0).size).toBe(0);
  });

  it("say so too if the first of them joined a turn the session had started by itself", async () => {
    const t = await busy();
    t.store.appendEvent(t.id, { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [t.backend["pending"].get(t.id)![0].uuid] });
    t.backend["pending"].delete(t.id);
    t.backend["ownTurns"].set(t.id, []);
    t.store.appendEvent(t.id, { kind: "reply", blocks: [{ type: "text", text: "The command finished" }] } as never);
    t.say("use tabs");
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect([...t.backend.unreadMessages(t.id, 0).values()].map(({ event }) => event.text)).toEqual(["use tabs"]);
  });

  it("aren't quoted after a compaction if a usage stop left them unread", async () => {
    const t = await busy();
    t.say("use tabs");
    const requote = vi.spyOn(t.backend as unknown as { requoteCompaction(id: string): void }, "requoteCompaction");
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect(requote).toHaveBeenCalledWith(t.id);
  });

  it("say so once if the session crashes before they're read", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow crash", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend.sendUserMessage(id, "use tabs", undefined, false, undefined, true);
    t.runners.at(-1)!["crash"]();
    await waitFor(() => t.statusOf(id) === "error", "the crash");
    expect([...t.backend.unreadMessages(id, 0).values()].map(({ event }) => event.text)).toEqual(["use tabs"]);
  });

  it("wait for the turn after one that's still to be resumed, if the user chose to queue them", async () => {
    const t = await busy();
    t.backend["resumes"].set(t.id, {} as never);
    t.say("then write the changelog", true);
    expect([t.sent(), t.queued()]).toEqual([[], ["then write the changelog"]]);
    t.backend["resumes"].delete(t.id);
  });

  it("never overtake one that had to wait", async () => {
    const t = await busy();
    const runner = t.runners.at(-1)! as { canSteer?: boolean };
    runner.canSteer = false;
    t.say("use tabs");
    delete runner.canSteer;
    t.say("no, spaces");
    expect(t.sent()).toEqual([]);
    expect(t.queued()).toEqual(["use tabs", "no, spaces"]);
    t.release();
    await t.idle();
    expect(t.sent()).toEqual([["use tabs", false], ["no, spaces", false]]);
  });

  it.each<[string, (t: Awaited<ReturnType<typeof busy>>) => void, string?]>([
    ["the user paused the queue", (t) => void t.backend.pauseForUser(t.id)],
    ["a stop is landing", (t) => void t.backend["interrupted"].add(t.id)],
    ["permissions are changing", (t) => void t.backend["changingPermissions"].set(t.id, { pending: undefined })],
    ["an approval is open", (t) => void vi.spyOn(t.backend as unknown as { hasPendingApproval(): boolean }, "hasPendingApproval").mockReturnValue(true)],
    ["a stop is asked for", (t) => void t.backend["pendingStops"].set(t.id, {})],
    ["a reply on the dashboard waits", (t) => t.store.enqueue({ id: "q", threadId: t.id, text: "first", attachments: [], createdAt: 1, origin: { dashboard: [] } } as never)],
    ["it's a command", () => {}, "/context"],
  ])("wait while %s", async (_, block, text = "use tabs") => {
    const t = await busy();
    block(t);
    t.say(text);
    expect(t.sent()).toEqual([]);
    expect(t.queued().at(-1)).toBe(text);
    vi.restoreAllMocks();
  });

  it("are refused at the usage stop, as before", async () => {
    const t = await busy();
    vi.spyOn(t.backend as unknown as { checkUsageStop(): void }, "checkUsageStop").mockImplementation(() => { throw new Error("stopped"); });
    expect(() => t.say("use tabs")).toThrow("stopped");
    expect([t.sent(), t.queued()]).toEqual([[], []]);
    vi.restoreAllMocks();
  });
});

it.each(["pendingStops", "forcing"] as const)("leaves a CI watch where it is once the turn is being stopped (%s)", async (stopping) => {
  const t = await busy();
  const move = vi.spyOn(t.backend["yields"], "moveCiWaits");
  t.say("use tabs");
  expect(move).toHaveBeenCalledOnce();
  t.backend[stopping].set(t.id, { id: "q" });
  t.backend["yieldTurn"](t.id);
  expect(move).toHaveBeenCalledOnce();
  t.backend[stopping].delete(t.id);
  t.release();
});

it("stops the turn the user saw, though a message has joined it since", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "running", "the turn");
  const seen = t.store.desktopTurnBoundary(id);
  t.backend.sendUserMessage(id, "use tabs", undefined, false, undefined, true);
  expect(t.store.desktopTurnBoundary(id)).toBeGreaterThan(seen);
  await expect(t.backend.interruptThread(id, { seenThrough: seen - 1 })).rejects.toThrow("The turn changed");
  await t.backend.interruptThread(id, { seenThrough: seen });
  await waitFor(() => t.statusOf(id) === "idle", "the stop");
});

describe("dashboard replies while a turn runs", () => {
  async function onPr() {
    const t = await busy();
    const head = "a".repeat(40);
    const pr: PrStatus = { head, below: null, review: "approved", checks: "passing", running: 0, unresolved: 0, failed: [], conflicts: false,
      target: { repo: "octo/demo", branch: "fix", base: "main", baseHead: "b".repeat(40) } };
    for (const n of [1, 2]) {
      t.github.put("octo/demo", { number: n, title: `Change ${n}`, kind: "github-pr", state: "open", status: pr, body: "" });
      t.store.saveLink({ id: String(n), ref: `octo/demo#${n}`, threadId: t.id, kind: "github-pr", url: null, pr, role: "implementing", source: "agent",
        title: `Change ${n}`, state: "open", createdAt: 1, updatedAt: 1, dismissed: false });
    }
    await t.backend.notes.markReady(t.id, { pr: "octo/demo#1", changed: "It", tested: "Tests", reviewedHead: head });
    return { ...t, head, target: reviewTarget(t.id, t.thread(t.id)!.links.find((l) => l.id === "1")!) };
  }

  it("ship exactly the PR and commit they quote, once, from the running turn", async () => {
    const t = await onPr();
    const ship = () => t.api.dashboardReply(t.id, { target: t.target, text: "Ship it" });
    const preferences = () => JSON.stringify(vi.mocked(t.runners.at(-1)!.send).mock.calls.at(-1)![0]);
    expect([ship(), ship()]).toEqual(["sent", "sent"]);
    expect(t.sent()).toHaveLength(1);
    const [[text, steered]] = t.sent();
    expect(steered).toBe(true);
    expect(text).toContain(`octo/demo#1 “Change 1” at ${t.head.slice(0, 12)}`);
    expect(text).not.toContain("octo/demo#2");
    expect(preferences()).toContain("Never merge while a required approval is missing");
    expect(t.backend.getDashboard().actions).toMatchObject([{ ship: true, status: "sent", reviews: [{ ref: "octo/demo#1" }] }]);
    t.release();
    await t.idle();
    expect(t.sent()).toHaveLength(1);
  });

  it.each([["Ship it", true], ["Fix the tests first", false]])("say one was stopped if it went unread, whatever joined after it, and can be sent once more (%s)", async (text, isShip) => {
    const t = await onPr();
    const ship = () => t.api.dashboardReply(t.id, { target: t.target, text });
    ship();
    t.say("use tabs");
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect(t.backend.unreadMessages(t.id, 0).size).toBe(2);
    expect(t.backend.getDashboard().actions).toMatchObject([{ ...(isShip && { ship: true }), status: "stopped" }]);
    expect(ship).not.toThrow();
  });

  it("aren't said to be stopped once the user said something else in a later turn, stopped or not", async () => {
    const t = await onPr();
    t.api.dashboardReply(t.id, { target: t.target, text: "Ship it" });
    const usageStop = () => t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    usageStop();
    expect(t.backend.getDashboard().actions).toMatchObject([{ status: "stopped" }]);
    t.store.appendEvent(t.id, { kind: "user", text: "do not ship", uuid: "later", fromUser: true });
    t.store.appendEvent(t.id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["later"] });
    expect(t.backend.getDashboard().actions).toMatchObject([{ status: "unconfirmed" }]);
  });

  it("wait first in the queue, once, if another agent stops the turn before a Ship is read", async () => {
    const t = await onPr();
    const runner = t.runners.at(-1)!;
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const ship = () => t.api.dashboardReply(t.id, { target: t.target, text: "Ship it" });
    ship();
    const [{ uuid }] = t.backend.getEvents(t.id).flatMap(({ event: e }) => e.kind === "user" && e.text.includes("Ship it") ? [e] : []);
    t.backend["pendingStops"].set(t.id, {});
    t.backend["stoppedBy"].set(t.id, other.id);
    t.backend.pauseForUser(t.id);
    runner["hooks"].onEvent({ type: "record", event: { kind: "turn-end", ok: false, durationMs: 0, turns: 0, sessionCostUsd: null, answers: [uuid!], unread: [uuid!] } });
    expect(t.queued()).toEqual([expect.stringContaining("Ship it")]);
    expect(t.backend.getDashboard().actions).toMatchObject([{ ship: true, status: "paused" }]);
    ship();
    expect(t.queued()).toHaveLength(1);
  });

  it("hold pushes at once, and refuse a second Ship once the turn that took the first is over", async () => {
    const t = await onPr();
    const reply = (text: string) => t.api.dashboardReply(t.id, { target: t.target, text });
    reply("Ship it");
    t.release();
    await t.idle();
    expect(() => reply("Ship it")).toThrow(/Already asked to ship/);
    const hold = vi.spyOn(t.backend["conflicts"], "holdConflicts");
    const release = holdNextTurn(t.runners.at(-1)!);
    t.say("more work");
    reply("do not push");
    expect(t.queued()).toEqual([]);
    expect(hold).toHaveBeenCalled();
    release();
  });

  it("ship a whole stack, and take it back in order", async () => {
    const t = await onPr();
    const links = t.thread(t.id)!.links;
    const second = links.find((l) => l.id === "2")!;
    t.store.saveLink({ ...second, dismissed: false, pr: { ...second.pr!, head: "c".repeat(40), below: 1, target: { ...second.pr!.target!, branch: "fix-2", base: "fix", baseHead: t.head } } });
    await t.backend.notes.markReady(t.id, { pr: "octo/demo#2", changed: "It", tested: "Tests", reviewedHead: "c".repeat(40), stackTitle: "Work" });
    const stack = ["1", "2"].map((id) => reviewTarget(t.id, t.thread(t.id)!.links.find((l) => l.id === id)!));
    expect(t.api.dashboardReply(t.id, { target: { stack }, text: "Ship the stack" })).toBe("sent");
    expect(t.api.dashboardReply(t.id, { target: { stack }, text: "Don't merge it after all" })).toBe("sent");
    const sent = t.sent();
    expect(sent.map(([, steered]) => steered)).toEqual([true, true]);
    expect(sent[0][0]).toMatch(/bottom first[^]*octo\/demo#1 [^]*octo\/demo#2 [^]*Ship the stack/);
    expect(sent[1][0]).toContain("Don't merge it after all");
    expect(t.queued()).toEqual([]);
  });

  it("queue a Ship the turn can't take, and what's said next stays behind it", async () => {
    const t = await onPr();
    t.backend.pauseForUser(t.id);
    expect(t.api.dashboardReply(t.id, { target: t.target, text: "Ship it" })).toBe("paused");
    t.say("wait, not yet");
    expect(t.sent()).toEqual([]);
    expect(t.queued()).toEqual([expect.stringContaining("Ship it"), "wait, not yet"]);
  });

  it("queue replies about a result, which can start other work", async () => {
    const t = await onPr();
    const { id, revision } = await t.backend.notes.shareOutcome(t.id, { title: "Report", text: "Done", choices: ["Try the next idea"] });
    expect(t.api.dashboardReply(t.id, { target: { outcome: id, revision }, text: "", choice: "Try the next idea" })).toBe("queued");
    expect(t.sent()).toEqual([]);
  });
});

describe("CI news while a turn runs", () => {
  async function watching() {
    const t = await setUp(5);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    const runner = t.runners[t.runnerThreads.findIndex(({ id }) => id === t.self)];
    const release = holdNextTurn(runner);
    t.backend.sendUserMessage(t.self, "the task");
    const checks = (line: string, source = "checks:acme/app@main") => ({ checks: true as const, event: "finished" as const, source, key: line, line, urgent: false });
    const head = "c".repeat(40);
    const link = { ref: "acme/app#1", kind: "github-pr" as const, role: "implementing" as const, state: "open" as const,
      pr: { head, checks: "passing", running: 0, failed: [], review: null, unresolved: 0 } };
    const report = watchReport({ ...t.thread(worker)!, links: [link] } as never, { kind: "pr-ci", ref: link.ref, head } as never)!;
    const ci = { ...report, event: "pr-ci" as const, source: "pr-ci:acme/app#1", key: "k", urgent: false };
    const deliver = (...items: object[]) => t.backend["watchDelivery"].deliverWatchNews(t.self, items as never);
    const steered = () => (runner.send as ReturnType<typeof vi.fn>).mock.calls.slice(1).filter(([, , priority]) => priority === "next").map(([input]) => (input as { text: string }).text);
    const queued = () => t.backend.getQueue(t.self).items.map((m) => m.text);
    /** Has the turn be about news of the worker, or of one PR of its. */
    const about = (pr?: string) => { t.backend["pending"].get(t.self)![0].watchTargets = [{ worker, ...(pr && { pr: prIdentity(pr)! }) }]; };
    return { ...t, worker, release, checks, ci, deliver, steered, queued, about };
  }

  it("goes in if the thread asked about those checks, and makes the turn's earlier decisions stale", async () => {
    const t = await watching();
    expect(t.backend["deliveryLimits"].get(t.self)).toMatchObject({ superseded: false });
    t.deliver(t.checks("Checks passed on acme/app@main."));
    expect(t.steered()).toEqual([expect.stringContaining("Checks passed on acme/app@main.")]);
    expect(t.queued()).toEqual([]);
    expect(t.backend["deliveryLimits"].get(t.self)).toMatchObject({ superseded: true });
    t.release();
    await waitFor(() => t.idle(t.self), "idle");
    expect(t.notes(t.self)).toHaveLength(1);
  });

  it("goes in only if the turn is about that PR", async () => {
    const t = await watching();
    t.deliver(t.ci);
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    t.backend.removeQueuedMessage(t.backend.getQueue(t.self).items[0].id);
    t.about("acme/app#2");
    t.deliver(t.ci);
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    t.backend.removeQueuedMessage(t.backend.getQueue(t.self).items[0].id);
    // Nor about another worker's, whatever its PRs.
    t.backend["pending"].get(t.self)![0].watchTargets = [{ worker: t.self, pr: null }] as never;
    t.deliver(t.ci);
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    t.backend.removeQueuedMessage(t.backend.getQueue(t.self).items[0].id);
    t.about("acme/app#1");
    t.deliver(t.ci);
    expect(t.steered()).toEqual([expect.stringContaining("CI rollup passing")]);
    expect(t.queued()).toEqual([]);
    t.release();
  });

  it("waits if a linked desktop offers its readiness reminder with it, which can't be offered twice", async () => {
    const t = await watching();
    t.about();
    const offer = vi.spyOn(t.backend.desktops, "readyConfirmation").mockReturnValue(() => {});
    t.deliver(t.ci);
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    offer.mockRestore();
    t.release();
  });

  it("still asks for a decision on a ready PR if the turn ends before it's read", async () => {
    const t = await watching();
    const receipt = "readyReminder:acme/app#1:" + t.ci.update.rollup!.head;
    vi.spyOn(t.backend as unknown as { readyPrompt(): object }, "readyPrompt").mockImplementation(() => ({ receipt, text: "Decide.", leads: [t.thread(t.self)] }));
    const { getThread } = t.backend;
    vi.spyOn(t.backend, "getThread").mockImplementation((id) => id === t.worker ? { ...t.thread(id)!, links: [{ ref: "acme/app#1", pr: { head: t.ci.update.rollup!.head } }] } as never : getThread.call(t.backend, id));
    t.about();
    t.deliver(t.ci);
    expect(t.store.getValue(receipt)).toBe(t.worker);
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect([t.queued().length, t.store.getValue(receipt) ?? null]).toEqual([1, null]);
    vi.restoreAllMocks();
  });

  it("stays behind earlier news of the same checks or thread, and what the user said", async () => {
    const t = await watching();
    t.about();
    t.backend.pauseForUser(t.self);
    t.deliver(t.checks("Checks failed on acme/app@main."));
    t.backend["clearQueuePause"](t.self);
    t.deliver(t.checks("Checks passed on acme/app@main."));
    expect(t.steered()).toEqual([]);
    expect(t.queued()).toEqual([expect.stringMatching(/Checks failed[^]*Checks passed/)]);
    // Nor does a thread's CI go ahead of its earlier news.
    t.backend["watchDelivery"].deliverWatchNews(t.self, [{ ...t.ci, event: "finished", source: "turn", key: "other" }] as never);
    t.deliver(t.ci);
    expect(t.steered()).toEqual([]);
    // Other checks don't wait for those.
    t.deliver(t.checks("Checks passed on acme/app@next.", "checks:acme/app@next"));
    expect(t.steered()).toHaveLength(1);
    t.backend.pauseForUser(t.self);
    t.backend.sendUserMessage(t.self, "one that had to wait", undefined, false, undefined, true);
    t.backend["clearQueuePause"](t.self);
    t.deliver(t.checks("Checks passed on acme/app@last.", "checks:acme/app@last"));
    expect(t.steered()).toHaveLength(1);
    t.release();
  });

  it.each([false, true])("waits behind anything the user queued or edited, which can say not to push (edited: %s)", async (edited) => {
    const t = await watching();
    t.about();
    if (edited) {
      t.backend.sendMessage(t.self, "push it", t.worker);
      t.backend.updateQueuedMessage(t.backend.getQueue(t.self).items[0].id, { editor: "w", text: "do not push" });
    } else t.backend.sendUserMessage(t.self, "do not push");
    t.deliver(t.ci);
    t.deliver(t.checks("Checks passed on acme/app@main."));
    expect(t.steered()).toEqual([]);
    expect(t.queued()[0]).toBe("do not push");
    expect(t.queued()).toHaveLength(2);
    t.release();
  });

  it.each([[false, "hold"], [true, "Leave #1 unmerged for now."]])("waits behind another agent's hold or correction (correction: %s)", async (correction, text) => {
    const t = await watching();
    t.about();
    t.backend.sendAgentMessage(t.self, text, t.worker, { correction });
    t.deliver(t.ci);
    expect(t.steered()).toEqual([]);
    expect(t.queued()).toHaveLength(2);
    t.release();
  });

  it("waits for the user at the usage stop", async () => {
    const t = await watching();
    vi.spyOn(t.backend as unknown as { stopped(): object }, "stopped").mockReturnValue({ provider: "claude", name: "Claude Code", percent: 90, window: { id: "seven_day", utilization: 95 }, liftsAt: null });
    t.deliver(t.checks("Checks passed on acme/app@main."));
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    expect(t.backend.getQueue(t.self).paused).toBeTruthy();
    vi.restoreAllMocks();
  });

  it("waits while the user is still to hear of a PR first", async () => {
    const t = await watching();
    const waits = vi.spyOn(t.backend as unknown as { awaitingPrReport(): boolean }, "awaitingPrReport").mockReturnValue(true);
    t.deliver(t.checks("Checks passed on acme/app@main."));
    expect([t.steered(), t.queued().length]).toEqual([[], 1]);
    waits.mockRestore();
    t.release();
  });

  it("is held, not sent again, if the thread was snoozed before the turn stopped", async () => {
    const t = await setUp(5);
    t.backend.sendUserMessage(t.self, "slow one");
    await waitFor(() => t.statusOf(t.self) === "running", "the turn");
    t.backend["watchDelivery"].deliverWatchNews(t.self, [{ checks: true, event: "finished", source: "checks:acme/app@main", key: "k", line: "Checks passed on acme/app@main.", urgent: false }]);
    t.store.updateThread(t.self, { snoozedUntil: Date.now() + 60_000 });
    await t.backend.interruptThread(t.self);
    await waitFor(() => t.statusOf(t.self) === "idle", "the stop");
    await new Promise((r) => setTimeout(r, 50));
    expect([t.notes(t.self).length, t.queued(t.self).length, t.statusOf(t.self)]).toEqual([1, 0, "idle"]);
    expect(JSON.stringify(t.backend["watchDelivery"].held)).toContain("Checks passed");
  });

  it.each(["stopped", "stopped and paused", "at the usage stop", "crashed", "settled"])("isn't lost if the turn ends before it's read (%s)", async (how) => {
    const t = await setUp(5);
    t.backend.sendUserMessage(t.self, how === "crashed" ? "slow crash" : "slow one");
    await waitFor(() => t.statusOf(t.self) === "running", "the turn");
    t.backend["watchDelivery"].deliverWatchNews(t.self, [{ checks: true, event: "finished", source: "checks:acme/app@main", key: "k", line: "Checks passed on acme/app@main.", urgent: false }]);
    expect([t.notes(t.self).length, t.queued(t.self).length]).toEqual([1, 0]);
    if (how === "crashed" || how === "at the usage stop") {
      if (how === "crashed") t.runners[t.runnerThreads.findIndex(({ id }) => id === t.self)]["crash"]();
      else t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
      await waitFor(() => t.queued(t.self).length === 1, "it to wait again");
      return;
    }
    if (how === "settled") await t.backend.settleThread(t.self);
    else await t.backend.interruptThread(t.self, how === "stopped" ? undefined : { pauseQueue: true });
    if (how === "stopped") await waitFor(() => t.notes(t.self).length === 2 && t.idle(t.self), "it to go again");
    else await waitFor(() => t.statusOf(t.self) === "idle", "the stop");
    await new Promise((r) => setTimeout(r, 50));
    expect([t.notes(t.self).length, t.queued(t.self).length]).toEqual(how === "stopped" ? [2, 0] : how === "settled" ? [1, 0] : [1, 1]);
    // Read by the turn it started, so it doesn't go around again.
    expect(t.backend["steeredNews"].size).toBe(0);
  });

  it.each([true, false])("doesn't start the next turn if the user stops it with something of theirs unread too (news first: %s)", async (newsFirst) => {
    const t = await setUp(5);
    t.backend.sendUserMessage(t.self, "slow one");
    await waitFor(() => t.statusOf(t.self) === "running", "the turn");
    const deliver = () => t.backend["watchDelivery"].deliverWatchNews(t.self, [{ checks: true, event: "finished", source: "checks:acme/app@main", key: "k", line: "Checks passed on acme/app@main.", urgent: false }]);
    if (newsFirst) deliver();
    t.backend.sendUserMessage(t.self, "do not push", undefined, false, undefined, true);
    if (!newsFirst) deliver();
    expect(t.queued(t.self)).toEqual([]);
    await t.backend.interruptThread(t.self);
    await waitFor(() => t.statusOf(t.self) === "idle", "the stop");
    await new Promise((r) => setTimeout(r, 50));
    expect([t.statusOf(t.self), t.notes(t.self).length, t.queued(t.self).length]).toEqual(["idle", 1, 1]);
    expect(t.backend.getQueue(t.self).paused).toBeTruthy();
  });

  it("goes back ahead of what came since, which can be later news of the same", async () => {
    const t = await setUp(5);
    t.backend.sendUserMessage(t.self, "slow one");
    await waitFor(() => t.statusOf(t.self) === "running", "the turn");
    const checks = (line: string, source = "checks:acme/app@main", more = {}) => ({ checks: true, event: "finished", source, key: line, line, urgent: false, ...more });
    const deliver = (...items: object[]) => t.backend["watchDelivery"].deliverWatchNews(t.self, items as never);
    deliver(checks("Checks failed on acme/app@main."));
    deliver(checks("Checks were cancelled on acme/app@main."));
    expect(t.queued(t.self)).toEqual([]);
    t.backend.sendUserMessage(t.self, "first");
    deliver(checks("Checks passed on acme/app@main."), checks("Another thread finished.", "turn", { checks: undefined }));
    t.backend.sendUserMessage(t.self, "last");
    expect(t.queued(t.self)).toHaveLength(3);
    await t.backend.interruptThread(t.self, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.self) === "idle", "the stop");
    expect(t.queued(t.self)).toEqual(["first", expect.stringMatching(/Checks failed[^]*Checks were cancelled[^]*Checks passed[^]*Another thread finished/), "last"]);
  });

  it("doesn't keep a usage stop from ending the other threads if it can't be put back", async () => {
    const t = await setUp(5);
    const others = [await t.start(), await t.start()];
    for (const id of [t.self, ...others]) t.backend.sendUserMessage(id, "slow one");
    t.backend["watchDelivery"].deliverWatchNews(t.self, [{ checks: true, event: "finished", source: "checks:acme/app@main", key: "k", line: "Checks passed on acme/app@main.", urgent: false }]);
    expect(t.notes(t.self)).toHaveLength(1);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(t.backend["watchDelivery"], "deliverWatchNews").mockImplementation(() => { throw new Error("The folder is gone"); });
    t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    expect([t.self, ...others].map((id) => t.statusOf(id))).toEqual(["idle", "idle", "idle"]);
    expect(log).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("stays whole in the queue with news the turn isn't about", async () => {
    const t = await watching();
    t.deliver(t.checks("Checks passed on acme/app@main."), t.ci);
    expect(t.steered()).toEqual([]);
    expect(t.queued()).toHaveLength(1);
    t.release();
  });
});

describe("news of the thread's own PR while a turn runs", () => {
  it.each([[true, 1], [false, 0]])("goes in once if the user has threads told (%s)", async (notifyPrActivity, times) => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const runner = t.runners.at(-1)!;
    const release = holdNextTurn(runner);
    const send = runner.send as ReturnType<typeof vi.fn>;
    t.backend.sendUserMessage(id, "the task");
    t.github.setStatus("acme/app", t.pr(id).number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    await t.backend.refreshLinks(id);
    expect(send.mock.calls.slice(1).map(([input, , priority]) => [(input as { text: string }).text.includes("#1"), priority])).toEqual(Array(times).fill([true, "next"]));
    expect(t.queued(id)).toEqual([]);
    release();
    await waitFor(() => t.statusOf(id) === "idle", "idle");
    t.backend.shutdown();
  });
});

it("news of the thread's own PR never goes ahead of what the user queued", async () => {
  const t = await ghProject();
  await t.backend.updateSettings({ notifyPrActivity: true });
  const id = await t.start("openpr");
  await t.backend.refreshLinks(id);
  const runner = t.runners.at(-1)!;
  const release = holdNextTurn(runner);
  t.backend.sendUserMessage(id, "the task");
  t.backend.sendUserMessage(id, "do not push");
  t.github.setStatus("acme/app", t.pr(id).number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
  await t.backend.refreshLinks(id);
  expect((runner.send as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  expect(t.queued(id)[0]).toBe("do not push");
  release();
  await waitFor(() => t.statusOf(id) === "idle", "idle");
  t.backend.shutdown();
});

describe("notes that joined a turn which ends before they're read", () => {
  it.each(["stop", "usage stop"])("tell of the thread's PR on a later look (%s)", async (how) => {
    const t = await ghProject({}, { timeScale: 0.2 });
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    t.backend.sendUserMessage(id, "slow one");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.github.setStatus("acme/app", t.pr(id).number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    const told = () => t.backend.getEvents(id).filter(({ event: e }) => e.kind === "user" && e.fromNimis).length;
    expect(told()).toBe(1);
    if (how === "stop") await t.backend.interruptThread(id);
    else t.backend["stopAccountWork"]("claude", "Stopped at the usage limit.", "Paused at the usage limit.");
    await waitFor(() => t.statusOf(id) !== "running", "its end");
    const again = async () => { await t.backend.refreshLinks(id); return told() + t.queued(id).length; };
    if (how === "usage stop") {
      vi.spyOn(t.backend as unknown as { checkUsageStop(): void }, "checkUsageStop").mockImplementation(() => { throw new Error("stopped"); });
      expect(await again()).toBe(1);
      vi.restoreAllMocks();
    }
    expect(await again()).toBe(2);
    await waitFor(() => t.statusOf(id) === "idle", "its turn");
    expect(await again()).toBe(2);
    t.backend.shutdown();
  });

  it("still tell of it after something newer about the PR was held back", async () => {
    const t = await ghProject({}, { timeScale: 0.2 });
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    t.backend.sendUserMessage(id, "slow one");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "unit-tests", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    const joins = vi.spyOn(t.backend as unknown as { newsCanJoin(): boolean }, "newsCanJoin").mockReturnValue(false);
    t.github.setStatus("acme/app", number, { review: "changes-requested", unresolved: 2 });
    await t.backend.refreshLinks(id);
    joins.mockRestore();
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.refreshLinks(id);
    const told = t.backend.getEvents(id).flatMap(({ event: e }) => e.kind === "user" && e.fromNimis ? [e.text] : []);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatch(/unit-tests/);
    expect(told[1]).toMatch(/changes/i);
    t.backend.shutdown();
  });

  it("don't start a turn after Stop for a command's memory", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend["sendNimisNote"](id, "A command was suspended", "its command's memory", { steer: true });
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await new Promise((r) => setTimeout(r, 50));
    expect([t.statusOf(id), t.queued(id)]).toEqual(["idle", []]);
  });
});

describe("repeated updates in the queue", () => {
  const thread = { id: "w", title: "Worker", links: [] } as never;
  const finished = (lastReply: string, seq = 5) => {
    const { line, update } = watchReport(thread, { kind: "finished", lastReply, settled: false } as never)!;
    return { line, update, seq, key: "digest of " + lastReply };
  };
  const long = "x".repeat(2000);

  it("collapse when a long report is certainly the same", () => {
    expect(finished(long).update.body).toContain("…");
    expect(compactReports([finished(long), finished(long)])).toHaveLength(1);
  });

  it("stay when anything can differ", () => {
    // Its shortened text is the same, but what it said isn't.
    expect(compactReports([finished(long), finished(long + "y")])).toHaveLength(2);
    // The same words after another turn.
    expect(compactReports([finished(long), finished(long, 9)])).toHaveLength(2);
    // Back to an earlier state.
    expect(compactReports([finished(long), finished("other", 7), finished(long, 9)])).toHaveLength(3);
    const failed = { ...finished(long), update: { ...finished(long).update, warning: true } };
    expect(compactReports([failed, failed])).toHaveLength(2);
  });
});
