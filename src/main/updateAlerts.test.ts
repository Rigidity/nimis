// During phone quiet hours, updates from GitHub still reach the assistant, but nothing they lead to may
// alert the user until quiet hours end (see Backend.quietTurn). One test per route to an alert.
import { expect, it, vi } from "vitest";
import { replyBlock } from "@shared/messageRefs";
import type { BackendEvent, ThreadEvent } from "@shared/types";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { RESUME_NUDGE } from "./resume";
import { hours, night, sendUpdate } from "../test/githubUpdate";
import { nimisMcp } from "./mcp";
import { claudeEvents } from "./claude/events";
import type { RunnerHooks } from "./runner";
import { feedSdk } from "../test/sdkEvents";
import { quietNow } from "./quietHours";

const evening = new Date(2026, 0, 1, 21, 30).getTime();
const morning = new Date(2026, 0, 2, 8, 1).getTime();

/** A project and an assistant at night, with quiet hours on and phone notifications set up. */
async function atNight(mode: "bypassPermissions" | "auto" = "bypassPermissions") {
  const clock = { now: night };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const backend = { fetch, now: () => clock.now, assistantUpdatesPollMs: 0 };
  const t = await makeProject({ backend });
  const assistant = await t.backend.createAssistant({ permissionMode: mode });
  await t.backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
  return { ...t, assistant: assistant.id, clock, fetch, options: { backend } };
}
type T = Awaited<ReturnType<typeof atNight>>;

const alerts = (t: { events: BackendEvent[] }) => t.events.flatMap((e) => (e.type === "thread-attention" ? [`${e.threadId}:${e.reason}`] : []));
const idle = (t: T, id: string, turns = 1) => waitFor(() => t.results(id).length === turns && t.statusOf(id) === "idle" && !!t.thread(id)!.attentionAt, "the turn to finish");
/** Like idle, for a sleeping thread, which gets no unread mark. */
const done = (t: T, id: string, turns = 1) => waitFor(() => t.results(id).length === turns && t.statusOf(id) === "idle", "the turn to finish");
const messages = (t: T) => t.fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { title?: string; message: string });
/** A background command in the assistant's session, reported in a turn of its own (see backgroundTasks.test.ts). */
function command(t: T, id = "b1", ambient = false) {
  const system = (m: object) => claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", type: "system", task_id: id, ...m }).forEach((event) => (t.runners[0] as unknown as { hooks: RunnerHooks }).hooks.onEvent(event));
  const feed = (m: object) => feedSdk(t.backend, t.assistant, { uuid: crypto.randomUUID(), session_id: "s", ...m });
  return {
    start: () => system({ subtype: "task_started", description: "sleep", task_type: "local_bash", is_backgrounded: true, ambient }),
    /** The session starts a turn by itself while its tasks still run, as a monitor, schedule or wakeup of its own makes it. */
    wakes: () => (t.runners[0] as unknown as { hooks: RunnerHooks }).hooks.onEvent({ type: "turn-start" }),
    end: () => system({ subtype: "task_updated", patch: { status: "completed", end_time: 1 } }),
    reports: () => feed({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "It finished." }] } }),
    reported: () => feed({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 }),
  };
}
/** Quiet hours end, as the timers would notice within half a minute. */
function endQuietHours(t: Pick<T, "clock" | "backend">) {
  t.clock.now = morning;
  t.backend.attention.releaseQuiet();
  t.backend["phoneDigest"].refresh();
}

it("holds the assistant's reply to an update until quiet hours end, still highlighted", async () => {
  const t = await atNight();
  expect(quietNow(hours, t.clock.now)).toBe(true);
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  expect(alerts(t)).toEqual([]);
  // Linked Macs are told by the same rule.
  const thread = t.thread(t.assistant)!;
  const paired = () => t.backend.attention.paired(t.thread(t.assistant)!, String(thread.attentionAt), t.backend.getSettings());
  expect(paired()).toBe(false);
  t.backend.attention.releaseQuiet();
  expect(alerts(t)).toEqual([]);
  endQuietHours(t);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  expect(paired()).toBe(true);
  endQuietHours(t);
  expect(alerts(t)).toHaveLength(1);
  await t.backend.shutdown();
});

it("notices by itself that quiet hours ended, also after a restart", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  const check = async (on: Pick<T, "backend" | "events">, times: number) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // A timer set from here on, by the check that each one makes.
      on.backend.attention.releaseQuiet();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(alerts(on)).toEqual([]);
      t.clock.now = morning;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(alerts(on)).toHaveLength(times);
    } finally {
      vi.useRealTimers();
      t.clock.now = night;
    }
  };
  await t.backend.shutdown();
  const watching = vi.spyOn(globalThis, "setTimeout");
  const kept = await makeBackend(t.dir, t.options);
  const delays = watching.mock.calls.map(([, ms]) => ms);
  watching.mockRestore();
  expect(delays).toContain(30_000);
  await check(kept, 1);
  await kept.backend.shutdown();
});

it("holds a turn on an update that a restart cut off and resumed", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "slow");
  expect(t.statusOf(t.assistant)).toBe("running");
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, t.options);
  await next.backend.resumeInterrupted();
  await waitFor(() => next.statusOf(t.assistant) === "idle" && !!next.thread(t.assistant)!.attentionAt, "the resumed turn");
  expect(alerts(next)).toEqual([]);
  t.clock.now = morning;
  next.backend.attention.releaseQuiet();
  expect(alerts(next)).toEqual([`${t.assistant}:finished`]);
  await next.backend.shutdown();
});

it("alerts at once when quiet hours are off, or the user asked", async () => {
  const t = await atNight();
  t.backend.sendUserMessage(t.assistant, "hello");
  await idle(t, t.assistant);
  expect(alerts(t)).toHaveLength(1);
  await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toHaveLength(2);
  await t.backend.shutdown();
});

it("alerts at once for the user's reply that quotes an update", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  expect(alerts(t)).toEqual([]);
  const { seq } = t.backend.getEvents(t.assistant).find((e) => e.event.kind === "user")!;
  const quote = replyBlock({ threadId: t.assistant, seq, title: "Assistant", author: "Nimis", sent: "Thu, Jan 1, 2026, 11:00 PM EST", text: "hello" });
  t.backend.sendUserMessage(t.assistant, `${quote}\n\nWhat does this mean?`);
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("keeps a held result through a restart, and lets it go when quiet hours are turned off", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, t.options);
  next.backend.attention.releaseQuiet();
  expect(alerts(next)).toEqual([]);
  await next.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
  expect(alerts(next)).toEqual([`${t.assistant}:finished`]);
  await next.backend.shutdown();
});

it("tells the user in the morning even if the thread was settled meanwhile", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  expect(await t.backend.notifyUser(worker.id, { message: "Deploy key expired", priority: "high" })).toMatch(/quiet hours recap/);
  await idle(t, worker.id);
  t.backend.settleThread(worker.id);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["Deploy key expired"]);
  await t.backend.shutdown();
});

it("says nothing in the morning about what the user has already seen", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await t.backend.notifyUser(t.assistant, { message: "CI is broken" });
  await idle(t, t.assistant);
  t.backend.markThreadSeen(t.assistant);
  endQuietHours(t);
  expect(alerts(t)).toEqual([]);
  expect(t.fetch).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("holds phone messages at any priority, keeping them through later updates", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  expect(await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" })).toMatch(/quiet hours recap/);
  expect(await t.backend.notifyUser(t.assistant, { message: "A new issue" }, true)).toMatch(/quiet hours recap/);
  await idle(t, t.assistant);
  sendUpdate(t, t.assistant, "hello again");
  expect(await t.backend.notifyUser(t.assistant, { message: "CI is fixed" })).toMatch(/quiet hours recap/);
  await idle(t, t.assistant, 2);
  t.backend["phoneDigest"].refresh();
  expect(t.fetch).not.toHaveBeenCalled();
  endQuietHours(t);
  expect(messages(t)).toEqual([expect.objectContaining({ title: "Nimis · Quiet hours recap", message: "CI is broken\nA new issue\nCI is fixed" })]);
  await t.backend.shutdown();
});

it("still sends what the user asked to be told, and urgent messages from their own turns", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  expect(await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true)).toMatch(/^Sent/);
  await idle(t, t.assistant);
  t.backend.sendUserMessage(t.assistant, "slow");
  expect(await t.backend.notifyUser(t.assistant, { message: "Blocked" })).toBe("Sent.");
  expect(t.fetch).toHaveBeenCalledTimes(2);
  await idle(t, t.assistant, 2);
  await t.backend.shutdown();
});

it("holds an approval request, which alerts later only if it's still waiting", async () => {
  for (const answered of [false, true]) {
    const t = await atNight("auto");
    sendUpdate(t, t.assistant, RESUME_NUDGE);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.statusOf(t.assistant)).toBe("awaiting-approval");
    expect(alerts(t)).toEqual([]);
    if (answered) {
      t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
      await idle(t, t.assistant);
      t.backend.markThreadSeen(t.assistant);
    }
    endQuietHours(t);
    expect(alerts(t)).toEqual(answered ? [] : [`${t.assistant}:approval`]);
    if (!answered) t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, false);
    await t.backend.shutdown();
  }
});

it("doesn't hold an approval for background work of the user's own", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  const task = (directAt: number | null, fromUpdates = false) => t.backend["tasks"].set(t.assistant, new Map([["agent", { active: true, directAt, fromUpdates } as never]]));
  const ask = (agent = "agent") => {
    const before = alerts(t).length;
    const abort = new AbortController();
    void t.backend["requestApproval"](t.assistant, "Bash", { command: "ls" }, "tool", undefined, abort.signal, agent);
    const waiting = alerts(t).slice(before).filter((a) => a.endsWith(":approval")).length;
    abort.abort();
    return waiting;
  };
  task(null, true);
  expect(ask()).toBe(0);
  task(1);
  expect(ask()).toBe(1);
  // Codex can't always say whose work a sub-agent does.
  t.backend["tasks"].set(t.assistant, new Map([["codex-agent:x", { active: true, directAt: null, fromUpdates: true, unknownOrigin: true } as never]]));
  expect([ask("codex-agent:x"), ask("external")]).toEqual([1, 1]);
  // What the thread did since doesn't change whose work it is.
  t.backend["tasks"].delete(t.assistant);
  t.backend.sendUserMessage(t.assistant, "hello");
  await idle(t, t.assistant, 2);
  task(null, true);
  expect(ask()).toBe(0);
  t.backend["tasks"].delete(t.assistant);
  await t.backend.shutdown();
});

it.each([true, false])("holds what an update's background work comes to after the user wrote (reply seen: %s)", async (seen) => {
  const t = await atNight();
  const work = command(t);
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  work.start();
  t.backend.sendUserMessage(t.assistant, "hello");
  await waitFor(() => t.results(t.assistant).length === 2 && t.statusOf(t.assistant) === "idle", "the user's turn");
  await new Promise((r) => setTimeout(r, 10));
  // The thread waits for its work, so it hasn't said that the reply is there.
  expect(alerts(t)).toEqual([]);
  if (seen) t.backend.markThreadSeen(t.assistant);
  work.end();
  work.reports();
  expect(await t.backend.notifyUser(t.assistant, { message: "It finished" })).toMatch(/quiet hours recap/);
  work.reported();
  await idle(t, t.assistant, 3);
  expect(alerts(t)).toHaveLength(seen ? 0 : 1);
  endQuietHours(t);
  expect(alerts(t)).toHaveLength(1);
  await t.backend.shutdown();
});

it.each([
  ["the user's", "an update", "runs on"], ["the user's", "an update", "ends"],
  ["an update's", "the user's message", "runs on"], ["an update's", "the user's message", "ends"],
])("takes a turn that %s monitor starts for more of that, though %s came since (it %s)", async (whose, _since, then) => {
  const t = await atNight();
  const updates = whose === "an update's";
  const send = (update: boolean) => (update ? sendUpdate(t, t.assistant, "hello") : t.backend.sendUserMessage(t.assistant, "hello"));
  const monitor = command(t, "m1", true);
  send(updates);
  await idle(t, t.assistant);
  monitor.start();
  send(!updates);
  await idle(t, t.assistant, 2);
  t.backend.markThreadSeen(t.assistant);
  const before = alerts(t).length;
  if (then === "ends") monitor.end();
  monitor.wakes();
  expect(await t.backend.notifyUser(t.assistant, { message: "The deploy failed", priority: "high" })).toMatch(updates ? /quiet hours recap/ : /^Sent/);
  monitor.reports();
  monitor.reported();
  await idle(t, t.assistant, 3);
  expect(alerts(t)).toHaveLength(before + (updates ? 0 : 1));
  await t.backend.shutdown();
});

it.each(["run on", "end"])("takes a turn that the user's or an update's monitor could have started for the user's (they %s)", async (then) => {
  const t = await atNight();
  const [own, updates] = [command(t, "m1", true), command(t, "m2", true)];
  t.backend.sendUserMessage(t.assistant, "hello");
  await idle(t, t.assistant);
  own.start();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant, 2);
  updates.start();
  if (then === "end") for (const monitor of [own, updates]) monitor.end();
  updates.wakes();
  expect(await t.backend.notifyUser(t.assistant, { message: "The deploy failed", priority: "high" })).toMatch(/^Sent/);
  updates.reports();
  updates.reported();
  await idle(t, t.assistant, 3);
  await t.backend.shutdown();
});

it.each(["an update", "the monitor's turn"])("alerts for a turn the session planned itself after %s", async (after) => {
  const t = await atNight();
  const monitor = command(t, "m1", true);
  const takesTurn = () => (monitor.wakes(), monitor.reports(), monitor.reported());
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  monitor.start();
  monitor.end();
  // The monitor's end starts one turn at most.
  if (after === "an update") sendUpdate(t, t.assistant, "hello again");
  else takesTurn();
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toEqual([]);
  t.backend.markThreadSeen(t.assistant);
  takesTurn();
  await idle(t, t.assistant, 3);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("keeps what the user is owed from the turn before one an update's monitor starts", async () => {
  const t = await atNight();
  const monitor = command(t, "m1", true);
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  monitor.start();
  t.backend.sendUserMessage(t.assistant, "hello");
  await t.backend.notifyUser(t.assistant, { message: "Your build is done" }, true);
  await idle(t, t.assistant, 2);
  monitor.wakes();
  monitor.reports();
  monitor.reported();
  await idle(t, t.assistant, 3);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["Your build is done"]);
  await t.backend.shutdown();
});

it("alerts for the user's own background work that ends during an update's turn", async () => {
  const t = await atNight();
  const work = command(t);
  t.backend.sendUserMessage(t.assistant, "hello");
  await idle(t, t.assistant);
  work.start();
  t.backend.markThreadSeen(t.assistant);
  sendUpdate(t, t.assistant, "hello");
  work.end();
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toHaveLength(2);
  // Once: the next update is held again.
  sendUpdate(t, t.assistant, "hello again");
  await idle(t, t.assistant, 3);
  expect(alerts(t)).toHaveLength(2);
  await t.backend.shutdown();
});

it("alerts for a turn whose question the user answered", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const questions = [{ question: "Rerun CI?", header: "CI", multiSelect: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] }];
  const answered = t.backend["requestApproval"](t.assistant, "AskUserQuestion", { questions }, "tool", undefined, new AbortController().signal);
  expect(alerts(t)).toEqual([]);
  t.backend.answerQuestion(t.backend.pendingApprovals()[0]!.id, { "Rerun CI?": "Yes" });
  await answered;
  await idle(t, t.assistant);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("alerts for a report whose question the user answered", async () => {
  const t = await atNight();
  const work = command(t);
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  work.start();
  work.end();
  work.reports();
  const questions = [{ question: "Rerun CI?", header: "CI", multiSelect: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] }];
  const answered = t.backend["requestApproval"](t.assistant, "AskUserQuestion", { questions }, "tool", undefined, new AbortController().signal);
  expect(alerts(t)).toEqual([]);
  t.backend.answerQuestion(t.backend.pendingApprovals()[0]!.id, { "Rerun CI?": "Yes" });
  await answered;
  work.reported();
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("alerts for a report on work of both kinds, or on neither", async () => {
  // Work of a turn that wasn't the user's own message, nor an update.
  for (const other of [true, false]) {
    const t = await atNight();
    sendUpdate(t, t.assistant, "hello");
    await idle(t, t.assistant);
    command(t).start();
    if (other) {
      t.backend.desktopReport(t.assistant, "Work on the other Mac: done.");
      await waitFor(() => t.results(t.assistant).length === 2 && t.statusOf(t.assistant) === "idle", "the report");
      command(t, "b2").start();
      command(t, "b2").end();
    }
    t.backend.markThreadSeen(t.assistant);
    command(t).end();
    command(t).reports();
    command(t).reported();
    await idle(t, t.assistant, other ? 3 : 2);
    expect(alerts(t)).toHaveLength(other ? 1 : 0);
    await t.backend.shutdown();
  }
});

it("alerts for other input that joins the report on an update's work", async () => {
  const t = await atNight();
  const work = command(t);
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  work.start();
  t.backend.markThreadSeen(t.assistant);
  work.end();
  t.backend["deliverMessage"](t.assistant, "hello", { note: true, ownNews: true, unsnooze: false, steer: true });
  work.reports();
  work.reported();
  await waitFor(() => t.statusOf(t.assistant) === "idle" && !!t.thread(t.assistant)!.attentionAt, "the report");
  expect(alerts(t)).toHaveLength(1);
  await t.backend.shutdown();
});

it("lets the assistant tell of the user's job even if an update's message followed it in the worker", async () => {
  const t = await atNight();
  t.backend.sendUserMessage(t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant, ["finished"]);
  await idle(t, t.assistant);
  t.backend.markThreadSeen(t.assistant);
  sendUpdate(t, t.assistant, "hello");
  t.backend.sendAgentMessage(worker.id, "hello", t.assistant);
  await idle(t, worker.id, 2);
  await waitFor(() => t.statusOf(t.assistant) === "idle", "the update's turn");
  t.backend["watchDelivery"]["sendWatchNews"](t.assistant);
  await waitFor(() => t.results(t.assistant).length === 3 && t.statusOf(t.assistant) === "idle", "the worker's news");
  const news = t.backend.getEvents(t.assistant).findLast(({ event }) => event.kind === "user")!.event;
  expect(news).not.toHaveProperty("fromUpdates");
  await t.backend.shutdown();
});

it("doesn't take a linked Mac's report for more of the update before it", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  expect(t.backend.desktopReport(t.assistant, "Work on the other Mac: done.")).toBe(true);
  await idle(t, t.assistant, 2);
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("asks at once when a held request keeps the user's own message or work waiting", async () => {
  for (const waiting of ["message", "edited message", "work"]) {
    const t = await atNight("auto");
    sendUpdate(t, t.assistant, RESUME_NUDGE);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(alerts(t)).toEqual([]);
    const abort = new AbortController();
    if (waiting === "message") {
      t.backend.sendUserMessage(t.assistant, "hello");
      expect(t.store.listQueue(t.assistant)).toHaveLength(1);
      t.backend.attention.releaseQuiet();
    } else if (waiting === "edited message") {
      const id = t.backend["deliverMessage"](t.assistant, "hello", { fromThread: t.assistant, unsnooze: false })!;
      t.backend.attention.releaseQuiet();
      expect(alerts(t)).toEqual([]);
      t.backend.updateQueuedMessage(id, { editor: "test", text: "hello, but mine" });
      t.backend.attention.releaseQuiet();
    } else {
      t.backend["tasks"].set(t.assistant, new Map([["agent", { active: true, directAt: 1 } as never]]));
      void t.backend["requestApproval"](t.assistant, "Bash", { command: "ls" }, "tool", undefined, abort.signal, "agent");
    }
    expect(alerts(t)).toEqual([`${t.assistant}:approval`]);
    abort.abort();
    t.backend["tasks"].delete(t.assistant);
    await t.backend.shutdown();
  }
});

/** A follow-up the user asked the assistant for, which runs once the assistant is ready. */
async function followUp(t: T) {
  t.backend.sendUserMessage(t.assistant, "slow");
  const when = { kind: "once", at: Date.now() + 7 * 3_600_000 };
  const input = { projectId: t.project.id, name: "Wake me", prompt: "hello, wake me now", when, threadId: null, primaryId: t.assistant, workspace: "local", delivery: "assistant", condition: "ready" };
  await nimisMcp(t.backend, t.assistant).call("create_schedule", { requestId: "r1", input });
  await idle(t, t.assistant);
  const only = () => t.backend.listSchedules()[0]!;
  const comesDue = () => {
    t.store.saveSchedule({ ...only(), nextRunAt: t.clock.now - 1000 });
    return t.backend["scheduler"].runDue();
  };
  return { only, comesDue };
}

it("asks at once when a held request or failure keeps a due follow-up from running", async () => {
  const t = await atNight("auto");
  const { only, comesDue } = await followUp(t);
  t.backend.markThreadSeen(t.assistant);
  const before = alerts(t).length;
  const since = () => (t.backend.attention.releaseQuiet(), alerts(t).slice(before));
  const asks = async () => {
    sendUpdate(t, t.assistant, RESUME_NUDGE);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  };
  const answer = async (turns: number) => {
    t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
    await idle(t, t.assistant, turns);
  };
  await asks();
  expect(since()).toEqual([]);
  await comesDue();
  expect(only().paused).toBe(false);
  expect(since()).toEqual([`${t.assistant}:approval`]);
  // Only that request: neither what its turn comes to nor the next update's request.
  await answer(2);
  await asks();
  expect(since()).toHaveLength(1);
  await answer(3);
  t.backend["deliverMessage"](t.assistant, "fail", { fromThread: t.assistant, unsnooze: false });
  await waitFor(() => t.statusOf(t.assistant) === "error" && !!t.thread(t.assistant)!.attentionAt, "the failure");
  expect(since()).toHaveLength(1);
  await comesDue();
  expect(only().paused).toBe(true);
  expect(since()).toEqual([`${t.assistant}:approval`, `${t.assistant}:failed`]);
  await t.backend.shutdown();
});

it.each(["approval", "failed"])("asks at once when the worker a due follow-up is for waits on the user (%s)", async (reason) => {
  const t = await atNight();
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto", fromUser: true });
  await idle(t, worker.id);
  t.backend.sendUserMessage(t.assistant, "slow");
  const input = { projectId: t.project.id, name: "Then", prompt: "hello", when: { kind: "idle" }, threadId: worker.id, primaryId: t.assistant, workspace: "local", delivery: "thread", condition: "ready" };
  await nimisMcp(t.backend, t.assistant).call("create_schedule", { requestId: "r1", input });
  await idle(t, t.assistant);
  const before = alerts(t).length;
  sendUpdate(t, t.assistant, "slow");
  t.backend.sendAgentMessage(worker.id, reason === "failed" ? "fail" : RESUME_NUDGE, t.assistant);
  await waitFor(() => t.statusOf(worker.id) === (reason === "failed" ? "error" : "awaiting-approval") && (reason !== "failed" || !!t.thread(worker.id)!.attentionAt), "the worker to wait");
  t.backend.attention.releaseQuiet();
  expect(alerts(t).slice(before)).toEqual([]);
  t.store.saveSchedule({ ...t.backend.listSchedules()[0]!, nextRunAt: t.clock.now - 1000 });
  await t.backend["scheduler"].runDue();
  expect(alerts(t).slice(before)).toEqual([`${worker.id}:${reason}`]);
  if (reason === "approval") t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, false);
  await t.backend.shutdown();
});

it("holds a request in a turn that background work starts after a follow-up was kept waiting", async () => {
  const t = await atNight("auto");
  const { comesDue } = await followUp(t);
  t.backend.markThreadSeen(t.assistant);
  const work = command(t);
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  work.start();
  await comesDue();
  const before = alerts(t).length;
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
  await waitFor(() => t.results(t.assistant).length === 2 && t.statusOf(t.assistant) === "idle", "the turn");
  work.end();
  work.reports();
  const abort = new AbortController();
  void t.backend["requestApproval"](t.assistant, "Bash", { command: "ls" }, "tool", undefined, abort.signal);
  t.backend.attention.releaseQuiet();
  expect(alerts(t).slice(before)).toEqual([]);
  abort.abort();
  await t.backend.shutdown();
});

it("asks at once when a held request keeps a schedule or news the user waits for in the queue", async () => {
  for (const waiting of ["schedule", "news", "update"]) {
    const t = await atNight("auto");
    sendUpdate(t, t.assistant, RESUME_NUDGE);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    if (waiting === "schedule") t.backend["deliverMessage"](t.assistant, "hello", { scheduled: { id: "s", name: "Nightly" } as never, unsnooze: false, enqueue: true });
    else if (waiting === "news") t.backend["watchDelivery"].deliverWatchNews(t.assistant, [{ event: "finished", source: "worker", key: "worker", line: "worker", urgent: false } as never]);
    else sendUpdate(t, t.assistant, "another");
    expect(t.store.listQueue(t.assistant)).toHaveLength(1);
    t.backend.attention.releaseQuiet();
    expect(alerts(t)).toEqual(waiting === "update" ? [] : [`${t.assistant}:approval`]);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, false);
    await t.backend.shutdown();
  }
});

it("holds the next request too when the user answers the first of two", async () => {
  const t = await atNight("auto");
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  const abort = new AbortController();
  void t.backend["requestApproval"](t.assistant, "Bash", { command: "ls" }, "tool", undefined, abort.signal);
  const [first, second] = t.backend.pendingApprovals();
  t.backend.resolveApproval(first!.id, true);
  const paired = () => t.backend.attention.paired(t.thread(t.assistant)!, "approval:" + second!.id, t.backend.getSettings());
  expect([alerts(t), paired()]).toEqual([[], false]);
  endQuietHours(t);
  expect([alerts(t), paired()]).toEqual([[`${t.assistant}:approval`], true]);
  abort.abort();
  await t.backend.shutdown();
});

it("keeps a phone message sent beside a held request, whatever becomes of the request", async () => {
  const t = await atNight("auto");
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" });
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
  await idle(t, t.assistant);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["CI is broken"]);
  await t.backend.shutdown();
});

it("alerts for an update's turn that the user's message joins", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "slow");
  t.backend["deliverMessage"](t.assistant, "hello", { fromUser: true, unsnooze: false, steer: true });
  await waitFor(() => t.statusOf(t.assistant) === "idle" && !!t.thread(t.assistant)!.attentionAt, "the turn");
  expect(alerts(t)).toEqual([`${t.assistant}:finished`]);
  await t.backend.shutdown();
});

it("holds the end of a snooze that an update led to, not of the user's own", async () => {
  const t = await atNight();
  const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions", fromUser: true });
  await idle(t, other.id);
  t.backend.markThreadSeen(other.id);
  const ended = () => alerts(t).filter((a) => a === `${other.id}:snooze-ended`).length;
  sendUpdate(t, t.assistant, "hello");
  t.backend.changeSnooze(t.assistant, other.id, { minutes: 10 });
  await idle(t, t.assistant);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  t.backend.attention.releaseQuiet();
  expect(t.thread(other.id)!.attentionAt).not.toBeNull();
  expect(ended()).toBe(0);
  t.backend.snoozeThread(other.id, 10);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  expect(ended()).toBe(1);
  // One the user asked for in the update's turn is theirs, and so is a result that comes during another.
  sendUpdate(t, t.assistant, "hello again");
  t.backend.changeSnooze(t.assistant, other.id, { minutes: 10 }, true);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  expect(ended()).toBe(2);
  t.backend.markThreadSeen(other.id);
  t.backend.sendUserMessage(other.id, "slow");
  t.backend.changeSnooze(t.assistant, other.id, { minutes: 10 });
  await waitFor(() => t.results(other.id).length === 2 && t.statusOf(other.id) === "idle", "the user's result");
  await new Promise((r) => setTimeout(r, 10));
  await idle(t, t.assistant, 2);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  expect(ended()).toBe(3);
  // Nor does a result that's still held keep the user's reminder from them.
  t.backend.snoozeThread(t.assistant, 10);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  expect(alerts(t)).toContain(`${t.assistant}:snooze-ended`);
  await t.backend.shutdown();
});

it("alerts in the morning for a snooze an update led to", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, worker.id);
  t.backend.sendUserMessage(t.assistant, "hello");
  t.backend.markThreadSeen(worker.id);
  t.backend["snoozing"].until(worker.id, night + 60_000, true);
  t.clock.now += 61_000;
  t.backend.wakeSnoozed();
  expect(alerts(t).filter((a) => a.startsWith(worker.id))).toEqual([]);
  endQuietHours(t);
  expect(alerts(t)).toContain(`${worker.id}:snooze-ended`);
  await t.backend.shutdown();
});

it("keeps every held phone message while its thread is snoozed", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await t.backend.notifyUser(t.assistant, { message: "CI is broken" });
  await t.backend.notifyUser(t.assistant, { message: "A new issue" });
  await idle(t, t.assistant);
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(t.assistant, { message: "CI is fixed" });
  t.backend["phoneDigest"].refresh();
  t.backend.unsnoozeThread(t.assistant);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["CI is broken\nA new issue\nCI is fixed"]);
  await t.backend.shutdown();
});

it("keeps what waits for the phone from the turn before an update's", async () => {
  for (const seen of [false, true]) {
    const t = await atNight();
    t.backend.sendUserMessage(t.assistant, "hello");
    await t.backend.notifyUser(t.assistant, { message: "Your build is done" }, true);
    await idle(t, t.assistant);
    if (seen) t.backend.markThreadSeen(t.assistant);
    sendUpdate(t, t.assistant, "hello");
    await idle(t, t.assistant, 2);
    endQuietHours(t);
    expect(messages(t).map((m) => m.message)).toEqual(seen ? [] : ["Your build is done"]);
    await t.backend.shutdown();
  }
});

it("keeps what the user is owed from a turn an update waited behind", async () => {
  const t = await atNight();
  t.backend.sendUserMessage(t.assistant, "slow");
  await t.backend.notifyUser(t.assistant, { message: "Your build is done" }, true);
  sendUpdate(t, t.assistant, "hello");
  expect(t.backend.getQueue(t.assistant).items).toHaveLength(1);
  await idle(t, t.assistant, 2);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["Your build is done"]);
  await t.backend.shutdown();
});

it("holds a failed turn, unless it leaves the user's own message waiting", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const start = (prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  const failed = await start("fail");
  await waitFor(() => t.statusOf(failed.id) === "error" && !!t.thread(failed.id)!.attentionAt, "the failure");
  expect(alerts(t)).not.toContain(`${failed.id}:failed`);
  const blocking = await start("slow fail");
  t.backend.sendUserMessage(blocking.id, "hello");
  await waitFor(() => t.statusOf(blocking.id) === "error" && !!t.thread(blocking.id)!.attentionAt, "the second failure");
  expect(t.store.listQueue(blocking.id)).toHaveLength(1);
  expect(alerts(t)).toContain(`${blocking.id}:failed`);
  endQuietHours(t);
  expect(alerts(t)).toContain(`${failed.id}:failed`);
  await t.backend.shutdown();
});

it("doesn't repeat a held request in the morning that the user has looked at", async () => {
  const t = await atNight("auto");
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  t.backend.markThreadSeen(t.assistant);
  endQuietHours(t);
  expect(alerts(t)).toEqual([]);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, false);
  await t.backend.shutdown();
});

it("reminds the user of their own snooze even if a held request waits", async () => {
  const t = await atNight("auto");
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  t.backend.snoozeThread(t.assistant, 10);
  t.clock.now += 11 * 60_000;
  t.backend.wakeSnoozed();
  expect(alerts(t)).toEqual([`${t.assistant}:snooze-ended`]);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, false);
  await t.backend.shutdown();
});

it("owes no alert for work in a thread the user settled", async () => {
  const t = await atNight();
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "background slow", workspace: "local", permissionMode: "bypassPermissions", fromUser: true });
  await waitFor(() => t.results(worker.id).length === 1 && t.statusOf(worker.id) === "idle", "the user's turn");
  await new Promise((r) => setTimeout(r, 10));
  expect(t.backend["owedAlerts"].has(worker.id)).toBe(true);
  t.backend.settleThread(worker.id);
  await waitFor(() => !t.backend.liveTasks()[worker.id], "the work to end");
  await new Promise((r) => setTimeout(r, 10));
  expect(t.backend["owedAlerts"].has(worker.id)).toBe(false);
  await t.backend.shutdown();
});

it("tells the assistant whose request a worker's is, by the sub-agent that asks", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant, ["needs-input"]);
  await idle(t, worker.id);
  await waitFor(() => t.statusOf(t.assistant) === "idle", "the assistant");
  // The user's own aren't passed on, so the other is a coordinator's.
  for (const fromUpdates of [true, false]) {
    t.backend["tasks"].set(worker.id, new Map([["agent", { active: true, directAt: null, fromUpdates } as never]]));
    const abort = new AbortController();
    const turns = t.results(t.assistant).length;
    void t.backend["requestApproval"](worker.id, "Bash", { command: "ls" }, "tool", undefined, abort.signal, "agent");
    t.backend["watchDelivery"]["sendWatchNews"](t.assistant);
    await waitFor(() => t.results(t.assistant).length > turns && t.statusOf(t.assistant) === "idle", "the news");
    const news = t.backend.getEvents(t.assistant).findLast(({ event }) => event.kind === "user")!.event as Extract<ThreadEvent, { kind: "user" }>;
    expect(news.text).toContain("Bash");
    expect(!!news.fromUpdates).toBe(fromUpdates);
    abort.abort();
  }
  t.backend["tasks"].delete(worker.id);
  await t.backend.shutdown();
});

it("counts work a sub-agent starts as its own, whatever the user wrote since", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const started = (task_id: string, parent_task_id?: string) =>
    claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", type: "system", subtype: "task_started", task_id, description: "work", task_type: "local_agent", is_backgrounded: true, ...(parent_task_id && { parent_task_id }) }).forEach((event) => hooks.onEvent(event));
  started("a1");
  t.backend.sendUserMessage(t.assistant, "hello");
  started("a2", "a1");
  started("a3");
  expect(["a1", "a2", "a3"].map((id) => !!t.backend["tasks"].get(t.assistant)!.get(id)!.fromUpdates)).toEqual([true, true, false]);
  await t.backend.shutdown();
});

it("announces a proposal to the phone in the morning only while it's waiting", async () => {
  for (const answered of [false, true]) {
    const t = await atNight("auto");
    sendUpdate(t, t.assistant, "hello");
    const proposal = nimisMcp(t.backend, t.assistant).call("propose_worker_role", { role: { projectId: null, name: "Docs", text: "Review" } });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the proposal");
    await Promise.resolve();
    expect(t.fetch).not.toHaveBeenCalled();
    const [approval] = t.backend.pendingApprovals();
    if (answered) t.backend.resolveApproval(approval!.id, false);
    endQuietHours(t);
    expect(t.fetch).toHaveBeenCalledTimes(answered ? 0 : 1);
    if (!answered) t.backend.resolveApproval(approval!.id, false);
    await proposal;
    await t.backend.shutdown();
  }
});

it("holds an urgent message put off before quiet hours by a snooze that ends during them", async () => {
  const t = await atNight();
  t.clock.now = evening;
  sendUpdate(t, t.assistant, "hello");
  const input = { projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" } as const;
  const worker = await t.backend.createThread(input, t.assistant);
  const mine = await t.backend.createThread({ ...input, fromUser: true });
  const wake = (at: number) => {
    t.clock.now = at;
    t.backend.wakeSnoozed();
    t.backend["phoneDigest"].refresh();
  };
  for (const [id, message] of [[worker.id, "CI is broken"], [mine.id, "Your deploy failed"]] as const) {
    t.backend.snoozeThread(id, 60);
    expect(await t.backend.notifyUser(id, { message, priority: "high" })).toMatch(/until unsnoozed/);
    await done(t, id);
  }
  // Another update's turn follows on the worker, and the same wait survives it and a restart.
  t.backend.sendAgentMessage(worker.id, "hello", t.assistant);
  await done(t, worker.id, 2);
  wake(night);
  await waitFor(() => t.fetch.mock.calls.length > 0, "the user's own message");
  expect(messages(t).map((m) => m.message)).toEqual(["Your deploy failed"]);
  await new Promise((r) => setTimeout(r, 10));
  t.backend["phoneDigest"].refresh();
  expect(t.fetch).toHaveBeenCalledTimes(1);
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, t.options);
  next.backend.sendUserMessage(worker.id, "hello");
  await waitFor(() => next.results(worker.id).length === 3 && next.statusOf(worker.id) === "idle", "the user's turn");
  next.backend["phoneDigest"].refresh();
  expect(t.fetch).toHaveBeenCalledTimes(1);
  endQuietHours({ clock: t.clock, backend: next.backend });
  expect(messages(t).map((m) => m.message)).toEqual(["Your deploy failed", "CI is broken"]);
  await next.backend.shutdown();
});

it("sends it when the snooze ends before quiet hours, but doesn't retry a failed one during them", async () => {
  for (const fails of [false, true]) {
    const t = await atNight();
    t.clock.now = evening;
    sendUpdate(t, t.assistant, "hello");
    t.backend.snoozeThread(t.assistant, 10);
    await t.backend.notifyUser(t.assistant, { message: "CI is broken" });
    await done(t, t.assistant);
    if (fails) t.fetch.mockRejectedValueOnce(new Error("offline"));
    t.clock.now += 11 * 60_000;
    t.backend.wakeSnoozed();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.clock.now = night;
    t.backend["phoneDigest"].refresh();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    // Neither a restart nor a later turn drops what's now held.
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, t.options);
    next.backend.sendUserMessage(t.assistant, "hello");
    await waitFor(() => next.results(t.assistant).length === 2 && next.statusOf(t.assistant) === "idle", "the later turn");
    endQuietHours({ clock: t.clock, backend: next.backend });
    expect(t.fetch).toHaveBeenCalledTimes(fails ? 2 : 1);
    await next.backend.shutdown();
  }
});

it("never lets an update's message replace the user's own while their thread sleeps", async () => {
  const t = await atNight();
  t.clock.now = evening;
  t.backend.sendUserMessage(t.assistant, "hello");
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(t.assistant, { message: "Your deploy failed", priority: "high" });
  await done(t, t.assistant);
  sendUpdate(t, t.assistant, "hello");
  await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" });
  await done(t, t.assistant, 2);
  t.clock.now = night;
  t.backend.wakeSnoozed();
  t.backend["phoneDigest"].refresh();
  await new Promise((r) => setTimeout(r, 10));
  expect(messages(t).map((m) => m.message)).toEqual(["Your deploy failed"]);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual(["Your deploy failed", "CI is broken"]);
  await t.backend.shutdown();
});

it("keeps an update's message sent before quiet hours beside a request, whenever that's answered", async () => {
  for (const asleep of [false, true]) {
    const t = await atNight("auto");
    t.clock.now = evening;
    sendUpdate(t, t.assistant, RESUME_NUDGE);
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    t.backend.snoozeThread(t.assistant, 60);
    await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" });
    const answer = async () => {
      t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
      await done(t, t.assistant);
      t.backend["phoneDigest"].refresh();
    };
    if (asleep) await answer();
    t.clock.now = night;
    t.backend.wakeSnoozed();
    await new Promise((r) => setTimeout(r, 10));
    if (!asleep) await answer();
    expect(t.fetch).not.toHaveBeenCalled();
    endQuietHours(t);
    expect(messages(t).map((m) => m.message)).toEqual(["CI is broken"]);
    await t.backend.shutdown();
  }
});

it("keeps an update's message when another turn starts as its thread wakes at night", async () => {
  for (const how of ["queued", "sent"]) {
    const t = await atNight();
    t.clock.now = evening;
    sendUpdate(t, t.assistant, "hello");
    t.backend.snoozeThread(t.assistant, 60);
    await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" });
    await t.backend.notifyUser(t.assistant, { message: "A new issue" }, true);
    await done(t, t.assistant);
    if (how === "queued") t.backend["deliverMessage"](t.assistant, "hello", { fromUser: true, unsnooze: false, enqueue: true });
    t.clock.now = night;
    if (how === "queued") t.backend.wakeSnoozed();
    else t.backend.sendUserMessage(t.assistant, "hello");
    await done(t, t.assistant, 2);
    t.backend["phoneDigest"].refresh();
    expect(t.fetch, how).not.toHaveBeenCalled();
    endQuietHours(t);
    expect(messages(t).map((m) => m.message), how).toEqual(["CI is broken\nA new issue"]);
    await t.backend.shutdown();
  }
});

it("keeps an update's evening message when its sleeping thread has other work at night, or is settled", async () => {
  for (const how of ["schedule", "settled"]) {
    const t = await atNight();
    t.clock.now = evening;
    sendUpdate(t, t.assistant, "hello");
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
    t.backend.snoozeThread(id, 24 * 60);
    await t.backend.notifyUser(id, { message: "CI is broken", priority: "high" });
    await done(t, id);
    t.clock.now = night;
    t.backend["phoneDigest"].refresh();
    if (how === "settled") {
      // What the user asked for goes out, now that nothing would wake the thread.
      await t.backend.notifyUser(id, { message: "As you asked" }, false, true);
      t.backend.settleThread(id);
      t.backend["phoneDigest"].refresh();
      await waitFor(() => t.fetch.mock.calls.length === 1, "the requested message");
      expect(messages(t)[0]!.message).toBe("As you asked");
      await new Promise((r) => setTimeout(r, 10));
      t.fetch.mockClear();
    } else {
      t.backend["deliverMessage"](id, "hello", { scheduled: { id: "s", name: "Nightly" } as never, unsnooze: false });
      await done(t, id, 2);
      t.backend.unsnoozeThread(id);
    }
    t.backend["phoneDigest"].refresh();
    expect(t.fetch, how).not.toHaveBeenCalled();
    endQuietHours(t);
    expect(messages(t).map((m) => m.message), how).toEqual(["CI is broken"]);
    await t.backend.shutdown();
  }
});

it("sends everything the user asked for once the thread wakes, whatever runs in it first", async () => {
  for (const how of ["queued", "schedule", "written"]) {
    const t = await atNight();
    sendUpdate(t, t.assistant, "hello");
    t.backend.snoozeThread(t.assistant, 60);
    await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true);
    await t.backend.notifyUser(t.assistant, { message: "Also asked" }, false, true);
    await done(t, t.assistant);
    if (how === "queued") t.backend["deliverMessage"](t.assistant, "hello", { fromUser: true, unsnooze: false, enqueue: true });
    if (how === "schedule") {
      t.backend["deliverMessage"](t.assistant, "hello", { scheduled: { id: "s", name: "Nightly" } as never, unsnooze: false });
      await done(t, t.assistant, 2);
    }
    t.clock.now += 61 * 60_000;
    if (how === "written") t.backend.sendUserMessage(t.assistant, "hello");
    else t.backend.wakeSnoozed();
    await done(t, t.assistant, 2);
    t.backend["phoneDigest"].refresh();
    expect(messages(t).map((m) => m.message), how).toEqual(["As you asked\nAlso asked"]);
    await t.backend.shutdown();
  }
});

it("sends what the user asked for though a request beside it was answered first", async () => {
  const t = await atNight("auto");
  sendUpdate(t, t.assistant, RESUME_NUDGE);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  t.backend.snoozeThread(t.assistant, 60);
  await t.backend.notifyUser(t.assistant, { message: "As you asked" }, false, true);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0]!.id, true);
  await done(t, t.assistant);
  t.clock.now += 61 * 60_000;
  t.backend.wakeSnoozed();
  await waitFor(() => t.fetch.mock.calls.length === 1, "the message");
  expect(messages(t).map((m) => m.message)).toEqual(["As you asked"]);
  await t.backend.shutdown();
});

it("sends what the user asked for when a snooze ends at night, even with an update's same words before it", async () => {
  for (const at of [evening, night]) {
    const t = await atNight();
    await t.backend.updateSettings({ alertPreview: false });
    t.clock.now = at;
    sendUpdate(t, t.assistant, "hello");
    t.backend.snoozeThread(t.assistant, 60);
    await t.backend.notifyUser(t.assistant, { message: "CI is broken", priority: "high" });
    await done(t, t.assistant);
    sendUpdate(t, t.assistant, "hello again");
    await t.backend.notifyUser(t.assistant, { message: "As you asked", priority: "high" }, false, true);
    await done(t, t.assistant, 2);
    t.clock.now = night + 61 * 60_000;
    t.backend.wakeSnoozed();
    await new Promise((r) => setTimeout(r, 10));
    t.backend["phoneDigest"].refresh();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    endQuietHours(t);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.backend.shutdown();
  }
});

it("holds a proposal put off by a snooze that ends at night, only while it's waiting", async () => {
  for (const answered of [false, true]) {
    const t = await atNight("auto");
    t.clock.now = evening;
    sendUpdate(t, t.assistant, "hello");
    t.backend.snoozeThread(t.assistant, 60);
    const proposal = nimisMcp(t.backend, t.assistant).call("propose_worker_role", { role: { projectId: null, name: "Docs", text: "Review" } });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the proposal");
    await Promise.resolve();
    t.clock.now = night;
    t.backend.wakeSnoozed();
    t.backend["phoneDigest"].refresh();
    expect(t.fetch).not.toHaveBeenCalled();
    const [approval] = t.backend.pendingApprovals();
    if (answered) t.backend.resolveApproval(approval!.id, false);
    endQuietHours(t);
    expect(t.fetch).toHaveBeenCalledTimes(answered ? 0 : 1);
    if (!answered) t.backend.resolveApproval(approval!.id, false);
    await proposal;
    await t.backend.shutdown();
  }
});

it("marks the reply so automatic reading skips it", async () => {
  const t = await atNight();
  const marks = (kind: "reply" | "turn-end") => t.backend.getEvents(t.assistant).flatMap(({ event }) => (event.kind === kind ? [!!event.quiet] : []));
  const stream = () => {
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    hooks.onEvent({ type: "stream-start", text: true });
    hooks.onEvent({ type: "stream-text", text: "It" });
    return t.events.flatMap((e) => (e.type === "thread-partial" && e.text === "It" ? [!!e.quiet] : []));
  };
  sendUpdate(t, t.assistant, "hello");
  expect(stream()).toEqual([true]);
  await idle(t, t.assistant);
  t.backend.sendUserMessage(t.assistant, "hello");
  expect(stream()).toEqual([true, false]);
  await idle(t, t.assistant, 2);
  t.clock.now = morning;
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant, 3);
  expect(marks("turn-end")).toEqual([true, false, false]);
  expect(marks("reply")).toEqual([true, false, false]);
  await t.backend.shutdown();
});

it("covers workers the assistant starts or messages because of an update, and their news back to it", async () => {
  const t = await atNight();
  const input = { projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" } as const;
  const mine = await t.backend.createThread({ ...input, fromUser: true });
  await idle(t, mine.id);
  expect(alerts(t)).toEqual([`${mine.id}:finished`]);

  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread(input, t.assistant, ["finished"]);
  t.backend.sendAgentMessage(mine.id, "hello", t.assistant);
  await idle(t, worker.id);
  await idle(t, mine.id, 2);
  // The worker's own urgent message waits too.
  expect(await t.backend.notifyUser(worker.id, { message: "Blocked" })).toMatch(/quiet hours recap/);
  t.backend["watchDelivery"]["sendWatchNews"](t.assistant);
  await waitFor(() => t.results(t.assistant).length === 2 && t.statusOf(t.assistant) === "idle", "the worker's news");
  expect(alerts(t)).toHaveLength(1);
  endQuietHours(t);
  expect(alerts(t).slice(1).sort()).toEqual([`${mine.id}:finished`, `${t.assistant}:finished`, `${worker.id}:finished`].sort());
  expect(messages(t).map((m) => m.message)).toEqual(["Blocked"]);
  await t.backend.shutdown();
});

it("covers news that waited for a snoozed thread", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant, ["finished"]);
  await waitFor(() => t.results(t.assistant).length === 1 && t.statusOf(t.assistant) === "idle", "the update's turn");
  t.backend.snoozeThread(t.assistant, 60);
  await idle(t, worker.id);
  t.backend.unsnoozeThread(t.assistant);
  t.backend["watchDelivery"].releaseNews();
  t.backend["watchDelivery"]["sendWatchNews"](t.assistant);
  await waitFor(() => t.results(t.assistant).length === 2 && t.statusOf(t.assistant) === "idle", "the worker's news");
  expect(alerts(t)).toEqual([]);
  await t.backend.shutdown();
});

it("alerts for news of the user's own worker that comes with an update", async () => {
  const t = await atNight();
  const item = (key: string, own: object) => ({ event: "finished", source: key, key, line: key, urgent: false, ...own }) as never;
  const github = { key: "issue#1", repo: "octo/app", line: "issue", urgent: false };
  t.backend["watchDelivery"].deliverWatchNews(t.assistant, [item("issue#1", { github }), item("worker", {})]);
  await idle(t, t.assistant);
  expect(alerts(t)).toHaveLength(1);
  await t.backend.shutdown();
});

it("holds what Nimis adds to a thread that only updates started: a PR conflict, a re-review, a note", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, worker.id);
  const link = { id: "pr", threadId: worker.id, kind: "github-pr", ref: "octo/app#1", url: "https://github.com/octo/app/pull/1", source: "user", dismissed: false, createdAt: 1, updatedAt: 1, state: "open", title: "A PR" };
  // Read, then its PR conflicts with the base branch.
  t.backend.markThreadSeen(worker.id);
  t.store.saveLink({ ...link, role: "implementing", pr: { head: "a", conflicts: true } } as never);
  t.backend["conflicts"].callOverForConflict(worker.id);
  expect(t.thread(worker.id)!.attentionAt).not.toBeNull();
  expect(alerts(t)).toEqual([]);
  // It clears before morning, as does one on a result that's still unread, which stays due.
  sendUpdate(t, t.assistant, "hello");
  const unread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, unread.id);
  const conflict = (conflicts: boolean) => t.store.saveLink({ ...link, id: "unread", threadId: unread.id, role: "implementing", pr: { head: "a", conflicts } } as never);
  conflict(true);
  t.backend["conflicts"].callOverForConflict(unread.id);
  conflict(false);
  // The PR it reviews gets another push.
  const reviewed = { ...link, role: "reviewing", pr: { head: "b", conflicts: false }, reviewHead: "a" } as never;
  t.store.saveLink(reviewed);
  t.backend["linkStatus"]["reviewPushes"](worker.id, [reviewed]);
  await idle(t, worker.id, 2);
  t.backend["sendNimisNote"](worker.id, "From Nimis: checks failed.");
  await idle(t, worker.id, 3);
  expect(alerts(t).filter((a) => a.startsWith(worker.id) || a.startsWith(unread.id))).toEqual([]);
  endQuietHours(t);
  expect(alerts(t)).toContain(`${unread.id}:finished`);
  await t.backend.shutdown();
});

it.each([true, false])("offers linked computers the result from before a PR conflict that quiet hours held, not one that's over (unread %s)", async unread => {
  const t = await atNight();
  t.clock.now = morning;
  sendUpdate(t, t.assistant, "hello");
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, id);
  expect(alerts(t)).toContain(`${id}:finished`);
  if (!unread) t.backend.markThreadSeen(id);
  const conflict = (conflicts: boolean) => t.store.saveLink({ id: "pr", threadId: id, kind: "github-pr", ref: "octo/app#1", url: "https://github.com/octo/app/pull/1", source: "user", dismissed: false, createdAt: 1, updatedAt: 1, state: "open", title: "A PR", role: "implementing", pr: { head: "a", conflicts } } as never);
  const paired = () => t.backend.attention.paired(t.thread(id)!, String(t.thread(id)!.attentionAt), t.backend.getSettings());
  t.clock.now = night;
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  expect(paired()).toBe(false);
  // It ends before quiet hours do.
  conflict(false);
  endQuietHours(t);
  expect(paired()).toBe(unread);
  // Again, and this time it's still there then.
  t.clock.now = night;
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  const stamp = t.thread(id)!.attentionAt;
  endQuietHours(t);
  expect(alerts(t).filter((a) => a === `${id}:pr-conflict`)).toHaveLength(1);
  expect(paired()).toBe(true);
  conflict(false);
  expect(paired()).toBe(unread);
  expect(t.thread(id)!.attentionAt).toBe(stamp);
  await t.backend.shutdown();
});

it("treats a PR conflict that comes back by day like any other, after quiet hours held it and it ended", async () => {
  const t = await atNight();
  t.clock.now = morning;
  sendUpdate(t, t.assistant, "hello");
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, id);
  const conflict = (conflicts: boolean) => t.store.saveLink({ id: "pr", threadId: id, kind: "github-pr", ref: "octo/app#1", url: "https://github.com/octo/app/pull/1", source: "user", dismissed: false, createdAt: 1, updatedAt: 1, state: "open", title: "A PR", role: "implementing", pr: { head: "a", conflicts } } as never);
  t.clock.now = night;
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  conflict(false);
  endQuietHours(t);
  expect(alerts(t)).not.toContain(`${id}:pr-conflict`);
  // The result from before it is still unread.
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  expect(alerts(t)).toContain(`${id}:pr-conflict`);
  expect(t.backend.attention.paired(t.thread(id)!, String(t.thread(id)!.attentionAt), t.backend.getSettings())).toBe(true);
  t.backend.snoozeThread(id, 60);
  t.store.updateThread(id, { snoozedUntil: t.clock.now - 1 });
  t.backend.wakeSnoozed();
  expect(alerts(t)).toContain(`${id}:snooze-ended`);
  await t.backend.shutdown();
});

it.each(["during", "after"])("reminds the user when a snooze ends that they set %s a PR conflict that quiet hours held", async when => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await idle(t, id);
  t.backend.markThreadSeen(id);
  const conflict = (conflicts: boolean) => t.store.saveLink({ id: "pr", threadId: id, kind: "github-pr", ref: "octo/app#1", url: "https://github.com/octo/app/pull/1", source: "user", dismissed: false, createdAt: 1, updatedAt: 1, state: "open", title: "A PR", role: "implementing", pr: { head: "a", conflicts } } as never);
  conflict(true);
  t.backend["conflicts"].callOverForConflict(id);
  if (when === "during") t.backend.snoozeThread(id, 24 * 60);
  conflict(false);
  endQuietHours(t);
  if (when === "after") t.backend.snoozeThread(id, 60);
  expect(alerts(t).filter((a) => a.startsWith(id))).toEqual([]);
  t.store.updateThread(id, { snoozedUntil: t.clock.now - 1 });
  t.backend.wakeSnoozed();
  expect(alerts(t).filter((a) => a.startsWith(id))).toEqual([`${id}:snooze-ended`]);
  await t.backend.shutdown();
});

it("keeps a worker's waiting phone message through a re-review", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant);
  await t.backend.notifyUser(worker.id, { message: "Found something" }, true);
  await idle(t, worker.id);
  const reviewed = { id: "pr", threadId: worker.id, kind: "github-pr", ref: "octo/app#1", url: "https://github.com/octo/app/pull/1", source: "user", dismissed: false, createdAt: 1, updatedAt: 1, state: "open", title: "A PR", role: "reviewing", pr: { head: "b", conflicts: false }, reviewHead: "a" } as never;
  t.store.saveLink(reviewed);
  t.backend["linkStatus"]["reviewPushes"](worker.id, [reviewed]);
  await idle(t, worker.id, 2);
  endQuietHours(t);
  expect(messages(t).map((m) => m.message)).toEqual([expect.stringContaining("Found something")]);
  await t.backend.shutdown();
});

it("holds a fresh session's turns after an update", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  await t.backend.startNewSession(t.assistant);
  await waitFor(() => t.backend.getEvents(t.assistant).some(({ event }) => event.kind === "user" && event.welcome) && t.statusOf(t.assistant) === "idle" && !!t.thread(t.assistant)!.attentionAt, "the new session");
  expect(alerts(t)).toEqual([]);
  await t.backend.shutdown();
});

it("alerts for a schedule whatever its thread was last doing", async () => {
  const t = await atNight();
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  const scheduled = { id: "s", name: "Nightly" };
  const run = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions" }, t.assistant, [], undefined, undefined, { scheduled });
  // The next one finds it busy, so it's queued.
  t.backend["deliverMessage"](run.id, "hello", { fromThread: t.assistant, scheduled, unsnooze: false });
  expect(t.store.listQueue(run.id).map((m) => m.origin)).toEqual([{ scheduled }]);
  await waitFor(() => t.results(run.id).length === 2 && t.statusOf(run.id) === "idle" && !!t.thread(run.id)!.attentionAt, "both runs");
  expect(alerts(t)).toContain(`${run.id}:finished`);
  expect(t.backend.getEvents(run.id).some(({ event }) => event.kind === "user" && event.fromUpdates)).toBe(false);
  await t.backend.shutdown();
});

it("doesn't let an update right behind the user's turn hold the alert they share", async () => {
  const t = await atNight();
  const other = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions", fromUser: true });
  await waitFor(() => t.statusOf(other.id) === "running", "the user's turn");
  sendUpdate(t, t.assistant, "hello");
  t.backend.sendAgentMessage(other.id, "hello", t.assistant);
  await waitFor(() => t.results(other.id).length === 2 && t.statusOf(other.id) === "idle" && !!t.thread(other.id)!.attentionAt, "both turns");
  expect(alerts(t)).toContain(`${other.id}:finished`);
  // Only the alert is shared: what the update's turn does is held.
  expect(await t.backend.notifyUser(other.id, { message: "CI is broken", priority: "high" })).toMatch(/quiet hours recap/);
  sendUpdate(t, t.assistant, "hello again");
  t.backend.sendAgentMessage(other.id, "hello", t.assistant);
  const before = alerts(t).length;
  await idle(t, other.id, 3);
  expect(alerts(t)).toHaveLength(before);
  await t.backend.shutdown();
});

it("carries the mark through the queue, and never onto a turn doing other work", async () => {
  const t = await atNight();
  const inputs = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" ? [event as Extract<ThreadEvent, { kind: "user" }>] : []));
  const busy = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions", fromUser: true });
  await waitFor(() => t.statusOf(busy.id) === "running", "the user's turn");
  sendUpdate(t, t.assistant, "hello");
  // Steered into the user's turn, it leaves that turn theirs.
  t.backend["deliverMessage"](busy.id, "also this", { fromThread: t.assistant, delegated: true, unsnooze: false, steer: true });
  t.backend.sendAgentMessage(busy.id, "hello", t.assistant);
  expect(t.store.listQueue(busy.id).map((m) => m.origin?.fromUpdates)).toEqual([true]);
  await waitFor(() => inputs(busy.id).length === 3 && t.statusOf(busy.id) === "idle" && !!t.thread(busy.id)!.attentionAt, "the queued turn");
  expect(inputs(busy.id).map((e) => !!e.fromUpdates)).toEqual([false, false, true]);
  // Writing to it takes the thread back.
  t.backend.sendUserMessage(busy.id, "hello");
  await waitFor(() => alerts(t).includes(`${busy.id}:finished`), "the user's own alert");
  await t.backend.shutdown();
});

it("takes the mark off a queued message the user edits", async () => {
  const t = await atNight();
  const input = { projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions", fromUser: true } as const;
  const busy = await t.backend.createThread(input);
  await waitFor(() => t.statusOf(busy.id) === "running", "the user's turn");
  sendUpdate(t, t.assistant, "hello");
  const { messageId } = t.backend.sendAgentMessage(busy.id, "hello", t.assistant)!;
  t.backend.updateQueuedMessage(messageId, { editor: "test", text: "hello, but mine" });
  await waitFor(() => alerts(t).includes(`${busy.id}:finished`), "the user's own alert");
  await t.backend.shutdown();
});

it("leaves wake alarms and voice replies alone", async () => {
  const t = await atNight();
  const wake = vi.fn(async () => "started" as const);
  t.backend["options"].wake = wake as never;
  await t.backend.updateSettings({ wakeAlarms: true });
  sendUpdate(t, t.assistant, "hello");
  await idle(t, t.assistant);
  await nimisMcp(t.backend, t.assistant).call("wake_user", { requestId: "ci", message: "CI is broken" });
  expect(wake).toHaveBeenCalledTimes(1);
  t.fetch.mockClear();
  // Late to a spoken question: the user is waiting for it.
  expect(await t.backend.askAssistant("slow", { waitMs: 5 })).toMatch(/send the answer/);
  await waitFor(() => t.fetch.mock.calls.length === 1, "the late reply");
  await t.backend.shutdown();
});
