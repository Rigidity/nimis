import { describe, expect, it, onTestFinished, vi } from "vitest";
import { holdNextTurn, makeBackend, makeProject, waitFor } from "../test/helpers";
import { FakeRunner, resetFakeUsage } from "../sandbox/fakeRunner";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp } from "./mcp";
import { hasQueueActions, USER_PAUSE } from "@shared/types";
import { CreatorOffline } from "./schedules";
import { SLOT_WAIT_MS } from "./slots";
import { FakeCodexServer } from "./codex/fakeServer";
import { CodexRunner } from "./codex/runner";
import type { AgentInput, RunnerHooks } from "./runner";
import { CI_MOVED_NOTE, CONTINUE_NOTE, continueNote, GO_ON_NOTE, goOnNote, slotYieldNote, STAY_NOTE, TurnYields, waitsForCi, YIELD_NOTE } from "./turnYields";

type Provider = "claude" | "codex";
const providers = ["claude", "codex"] as const;

/** `a` holds the only build slot, and `b` is in a turn that lasts until `end`. */
async function setUp(provider: Provider = "claude") {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ buildSlots: 1, providers: ["claude", "codex"] });
  const thread = async (prompt: string, provider: Provider = "claude") => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", provider });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    return id;
  };
  const a = await thread("one");
  const b = await thread("two", provider);
  const runner = t.runners[1];
  const { hooks } = runner as unknown as { hooks: RunnerHooks };
  const ask = async (id: string, toolUseId?: string) =>
    JSON.parse((await nimisMcp(t.backend, id).call("request_slot", { label: "npm test" }, { toolUseId })).content[0].text) as { slotId: string; granted?: false; note: string };
  const held = await ask(a);
  const begin = (text = "work") => {
    const end = holdNextTurn(runner);
    t.backend.sendUserMessage(b, text);
    return end;
  };
  const end = begin();
  const idle = () => waitFor(() => t.statusOf(b) === "idle" && !t.backend.getQueue(b).items.length, "the thread to be done");
  const waiting = () => t.backend.slots.state().waiting;
  const waits = (id: string) => waiting().some((w) => w.threadId === id && !w.reason.includes("skipped"));
  /** A call in `id` that waits for as long as it takes, as the second one does. */
  const wait = async (id = b, toolUseId?: string) => {
    const first = ask(id, toolUseId);
    await waitFor(() => waits(id), "the first call");
    t.backend.slots["waiting"].find((w) => w.threadId === id)!.answer!(false);
    const { slotId } = await first;
    const answer = ask(id, toolUseId);
    await waitFor(() => waits(id), "the second call");
    return { slotId, answer };
  };
  const said = (from = 0) => t.backend.getEvents(b).slice(from).flatMap(({ event }) => event.kind === "user" ? [event.text] : []);
  const sent = vi.spyOn(runner, "send");
  const inputs = () => sent.mock.calls.map(([input]) => input as AgentInput);
  const tool = (id: string, command: string, parent: string | null = null) =>
    feedSdk(t.backend, b, { type: "assistant", uuid: `${id}-u`, session_id: "s", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name: parent ? "mcp__nimis__request_slot" : "Bash", input: { command } }] } });
  const system = (message: Record<string, unknown>) => feedSdk(t.backend, b, { type: "system", uuid: crypto.randomUUID(), session_id: "s", ...message });
  const started = (id: string, background = false) =>
    system({ subtype: "task_started", task_id: `task_${id}`, tool_use_id: id, description: "Watch", task_type: "local_bash", is_backgrounded: background });
  return { ...t, started, a, b, runner, hooks, ask, held, begin, end, idle, waiting, waits, wait, said, sent, inputs, tool, system, thread, note: () => hooks.note!() };
}

const queued = (t: { backend: { getQueue(id: string): { items: { id: string; text: string }[] } }; b: string }) => t.backend.getQueue(t.b).items;
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("a wait for a build slot", () => {
  it.each(providers)("ends for CI news and the user's messages, which go in order, and keeps its place (%s)", async (provider) => {
    const t = await setUp(provider);
    const { slotId, answer } = await t.wait();
    const c = await t.thread("three");
    void t.ask(c).catch(() => {});
    await waitFor(() => t.waits(c), "a later request");
    const inputs = t.inputs().length;

    t.backend["watchDelivery"].deliverWatchNews(t.b, ["SECRET checks passed"]);
    expect(await answer).toEqual({ slotId, granted: false, position: 1, reason: expect.any(String), note: slotYieldNote(false) });
    t.backend.sendUserMessage(t.b, "SECRET ship it");
    expect(queued(t).map((m) => m.text)).toEqual([expect.stringContaining("SECRET checks passed"), "SECRET ship it"]);
    // The build that holds the slot goes on, and nothing was sent into the turn.
    expect(t.backend.slots.state().held.map((h) => h.slotId)).toEqual([t.held.slotId]);
    expect(t.inputs()).toHaveLength(inputs);

    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => queued(t).length === 1, "the CI news");
    const [news] = t.inputs().slice(-1);
    expect(news.text).toContain("SECRET checks passed");
    expect(news.preferences ?? "").not.toContain(CONTINUE_NOTE);
    expect(t.waiting().map((w) => [w.slotId, w.threadId])).toEqual([[slotId, t.b], [expect.any(String), c]]);
    // Its place holds nobody up: it isn't asking, so the later request goes first.
    t.backend.slots.release(t.a, t.held.slotId);
    expect(t.backend.slots.state().held.map((h) => h.threadId)).toEqual([c]);
    // Work it put off goes on from the same place.
    const again = t.ask(t.b);
    await waitFor(() => t.waits(t.b), "the request made again");
    expect(t.waiting().map((w) => w.slotId)).toEqual([slotId]);
    t.backend.slots.interrupt(t.b);
    expect((await again).slotId).toBe(slotId);
    next();
    await t.idle();
    expect(t.said().slice(-2)).toEqual([expect.stringContaining("SECRET checks passed"), "SECRET ship it"]);
    expect(t.inputs().at(-1)!.preferences!.startsWith(CONTINUE_NOTE)).toBe(true);
    // Done, without having asked again.
    expect(t.waiting()).toEqual([]);
  });

  it("ends for the user's answers from the dashboard, when they can't be added to the turn", async () => {
    const t = await setUp();
    const { answer } = await t.wait();
    vi.spyOn(t.backend as unknown as { canSteerTurn(): boolean }, "canSteerTurn").mockReturnValue(false);
    t.backend["sendAnswers"](t.b, crypto.randomUUID(), "an answer", []);
    expect((await answer).note).toBe(slotYieldNote(false));
    t.end();
    await t.idle();
  });

  it("is brief when it starts with a message waiting, and a free slot is still given", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "later");
    const answer = t.ask(t.b);
    await waitFor(() => t.waits(t.b), "the call");
    const waiter = t.backend.slots["waiting"][0];
    waiter.answer!(false);
    expect((await answer).note).toBe(slotYieldNote(false));
    // The next is brief too, however often it asks.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const again = t.ask(t.b);
    await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
    expect((await again).note).toBe(slotYieldNote(false));
    vi.useRealTimers();
    t.backend.slots.release(t.a, t.held.slotId);
    const granted = await t.ask(t.b);
    expect(granted.granted).toBeUndefined();
    expect(granted.note).toMatch(/^Run the command now/);
    // It isn't a wait, so nothing says to put it off.
    expect(granted.note).not.toContain("message is waiting");
    t.end();
    await t.idle();
  });

  it.each(["paused", "edited", "snoozed"] as const)("goes on while the message is held (%s), and ends once it isn't", async (how) => {
    const t = await setUp();
    const { answer } = await t.wait();
    let over = false;
    void answer.then(() => (over = true));
    if (how === "paused") t.backend.pauseForUser(t.b);
    if (how === "snoozed") t.backend.snoozeThread(t.b, 60);
    if (how === "edited") {
      // Behind one that's open in an editor, the queue holds everything.
      t.backend.slots.interrupt(t.b);
      await answer;
      t.backend.sendUserMessage(t.b, "draft");
      t.backend.updateQueuedMessage(queued(t)[0].id, { editing: true, editor: "w" });
      t.backend.sendUserMessage(t.b, "behind it");
      const again = t.ask(t.b);
      await waitFor(() => t.waits(t.b), "the call");
      t.backend["yieldTurn"](t.b);
      await settle();
      expect(t.waits(t.b)).toBe(true);
      expect(t.note()).toBeUndefined();
      t.backend.updateQueuedMessage(queued(t)[0].id, { editing: false, editor: "w" });
      expect((await again).note).toBe(slotYieldNote(false));
    } else {
      t.backend["deliverMessage"](t.b, "for later", { unsnooze: false, note: true, enqueue: true });
      await settle();
      expect(queued(t)).toHaveLength(1);
      expect(over).toBe(false);
      expect(t.note()).toBeUndefined();
      if (how === "paused") t.backend.resumeQueue(t.b);
      else t.backend.unsnoozeThread(t.b);
      expect((await answer).note).toBe(slotYieldNote(false));
    }
    t.end();
    await t.idle();
  });

  it.each([true, false])("of a sub-agent ends only if the turn waits for the sub-agent (in the background: %s)", async (background) => {
    const t = await setUp();
    t.system({ subtype: "task_started", task_id: "agent", tool_use_id: "toolu_agent", description: "review", task_type: "local_agent", is_backgrounded: background });
    t.tool("toolu_ask", "", "toolu_agent");
    const { answer } = await t.wait(t.b, "toolu_ask");
    let over = false;
    void answer.then(() => (over = true));
    t.backend.sendUserMessage(t.b, "ship it");
    await settle();
    expect(over).toBe(!background);
    if (!background) expect((await answer).note).toBe(slotYieldNote(true));
    // The main agent hears of it itself, at its next step.
    expect(t.hooks.note!("agent")).toBeUndefined();
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.slots.interrupt(t.b);
    if (background) expect((await answer).note).toMatch(/Do any other work first/);
    t.end();
  });

  it.each(providers)("of a background sub-agent goes on for a message from before the turn, which stays no news (%s)", async (provider) => {
    const t = await setUp(provider);
    for (const text of ["ship it", "second"]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    vi.spyOn(t.backend["slotRuns"], "askedBy").mockReturnValue("toolu_agent");
    const answer = t.ask(t.b, "toolu_ask");
    await waitFor(() => t.waits(t.b), "the call");
    t.backend.slots["waiting"][0].answer!(false);
    expect((await answer).note).toMatch(/Do any other work first/);
    expect(t.note()).toBeUndefined();
    next();
    await t.idle();
    expect(t.inputs().some((i) => i.preferences?.includes(CONTINUE_NOTE))).toBe(false);
  });

  it("ranks as the user's while the turn is on their work, whoever's message it follows", async () => {
    const t = await setUp();
    t.end();
    await t.idle();
    t.store["db"].prepare("UPDATE threads SET parent_id = ? WHERE id = ?").run(t.a, t.b);
    const rank = async () => {
      const answer = t.ask(t.b);
      await waitFor(() => t.waits(t.b), "the call");
      const { interactive } = t.backend.slots["waiting"][0];
      t.backend.slots.interrupt(t.b);
      await answer;
      return interactive;
    };
    const hold = (text?: string) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      t.sent.mockImplementationOnce((...args) => void gate.then(() => FakeRunner.prototype.send.apply(t.runner, args)));
      if (text) t.backend.sendUserMessage(t.b, text);
      return release;
    };
    const end = hold("the user's");
    expect(await rank()).toBe(true);
    t.backend.sendMessage(t.b, "an agent's", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.sendMessage(t.b, "another", t.a);
    const next = hold();
    end();
    await waitFor(() => t.said().at(-1)!.includes("an agent's"), "the agent's");
    expect(await rank()).toBe(false);
    const last = hold();
    next();
    // It has the thread go on with the user's work too.
    await waitFor(() => t.said().at(-1)!.includes("another"), "the last");
    expect(await rank()).toBe(true);
    last();
    await t.idle();
  });

  it("keeps its place if a message came after the last thing the agent heard", async () => {
    const t = await setUp();
    const answer = t.ask(t.b);
    await waitFor(() => t.waits(t.b), "the call");
    t.backend.slots["waiting"][0].answer!(false);
    const { slotId } = await answer;
    t.backend.sendUserMessage(t.b, "ship it");
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the message");
    expect(t.waiting().map((w) => w.slotId)).toEqual([slotId]);
    next();
    await t.idle();
  });

  it.each(["before", "after"])("is short for the main agent though a background sub-agent left the place, with a message from %s its call", async (when) => {
    const t = await setUp();
    const asked = vi.spyOn(t.backend["slotRuns"], "askedBy").mockReturnValue("toolu_agent");
    const first = t.ask(t.b, "toolu_ask");
    await waitFor(() => t.waits(t.b), "the sub-agent's call");
    t.backend.slots["waiting"][0].answer!(false);
    await first;
    asked.mockRestore();
    if (when === "before") t.backend.sendUserMessage(t.b, "ship it");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const answer = t.ask(t.b);
    if (when === "before") await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
    else {
      await vi.advanceTimersByTimeAsync(1);
      t.backend.sendUserMessage(t.b, "ship it");
    }
    expect((await answer).note).toBe(slotYieldNote(false));
    vi.useRealTimers();
    t.end();
    await t.idle();
  });

  it("answers as ever if the message is withdrawn as the call returns", async () => {
    const t = await setUp();
    const { answer } = await t.wait();
    t.backend.sendUserMessage(t.b, "never mind");
    t.backend.removeQueuedMessage(queued(t)[0].id);
    expect((await answer).note).toMatch(/Do any other work first/);
    t.end();
    await t.idle();
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
  });

  it("gives up its place when the turn fails or ends with nothing waiting", async () => {
    const t = await setUp();
    const { answer } = await t.wait();
    t.end();
    await expect(answer).rejects.toThrow();
    expect(t.waiting()).toEqual([]);
    await t.idle();
    const end = t.begin("please fail");
    const second = t.wait();
    const { answer: open } = await second;
    t.backend.sendUserMessage(t.b, "next");
    expect((await open).note).toBe(slotYieldNote(false));
    end();
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    expect(t.waiting()).toEqual([]);
    // What's queued waits for the user, as ever.
    expect(queued(t).map((m) => m.text)).toEqual(["next"]);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
  });
});

describe("the notice that a message waits", () => {
  it("comes once in a turn, at the main agent's next step, and says nothing about them", async () => {
    const t = await setUp();
    expect(t.note()).toBeUndefined();
    t.backend.sendUserMessage(t.b, "SECRET one");
    expect(t.hooks.note!("sub-agent")).toBeUndefined();
    expect(t.note()).toBe(YIELD_NOTE);
    expect(t.note()).toBeUndefined();
    t.backend.sendUserMessage(t.b, "SECRET two");
    // Edits and moves change nothing about that.
    const [one, two] = queued(t).map((m) => m.id);
    t.backend.updateQueuedMessage(one, { editor: "w", text: "SECRET one, edited" });
    t.backend.reorderQueue(t.b, [two, one]);
    expect(t.note()).toBeUndefined();
    t.end();
    await t.idle();
    expect(t.said().slice(-2)).toEqual(["SECRET two", "SECRET one, edited"]);
    expect(t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text)).toEqual(["SECRET one, edited"]);
    expect(t.note()).toBeUndefined();
  });

  it("tells the agent to go on if the message was withdrawn after it", async () => {
    const t = await setUp();
    const { slotId, answer } = await t.wait();
    t.backend.sendUserMessage(t.b, "never mind");
    await answer;
    t.backend.removeQueuedMessage(queued(t)[0].id);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE, "the go-ahead");
    expect(t.waiting().map((w) => w.slotId)).toEqual([slotId]);
    next();
    await t.idle();
    expect(t.said().filter((text) => text === GO_ON_NOTE)).toHaveLength(1);
  });

  it("tells it to go on if the message is withdrawn once the turn is over", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "wait");
    expect(t.note()).toBe(YIELD_NOTE);
    const [{ id }] = queued(t);
    t.backend.updateQueuedMessage(id, { editing: true, editor: "w" });
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    t.backend.removeQueuedMessage(id);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE, "the go-ahead");
    await t.idle();
  });

  it.each(["stopped", "steered", "settled", "never told"] as const)("starts nothing by itself afterwards (%s)", async (how) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "an aside");
    const [{ id }] = queued(t);
    if (how !== "never told") expect(t.note()).toBe(YIELD_NOTE);
    if (how === "steered") await t.backend.sendQueuedMessage(id, "steer");
    else t.backend.removeQueuedMessage(id);
    if (how === "stopped") await t.backend.interruptThread(t.b);
    if (how === "settled") await t.backend.settleThread(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    // Added to the turn, it comes with word that there's nothing left to end the turn for.
    expect(t.inputs().at(-1)!.preferences?.includes(STAY_NOTE) ?? false).toBe(how === "steered");
  });

  it("leaves the user's commands alone and goes with the next message, also after a restart", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "/review");
    t.backend.sendUserMessage(t.b, "then this");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.updateQueuedMessage(queued(t)[1].id, { editing: true, editor: "w" });
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle" && queued(t).length === 1, "the command");
    expect(t.inputs().at(-1)).toMatchObject({ text: "/review" });
    expect(t.inputs().at(-1)!.preferences).toBeUndefined();
    t.backend.pauseForUser(t.b);
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    again.backend.resumeQueue(t.b);
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the message");
    const { hooks } = again.runners.at(-1) as unknown as { hooks: RunnerHooks };
    expect(sent.mock.calls.map(([input]) => [input.text, input.preferences?.includes(CONTINUE_NOTE)])).toEqual([["then this", true]]);
    sent.mockRestore();
    expect(again.store.getValue("deferredWork")).toEqual({});
    expect(hooks.note!()).toBeUndefined();
  });
});

describe("what the turn put off", () => {
  /** The agent was told, and its turn ended with the message still there, as the user holds the queue. */
  const heldBack = async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "ship it");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.pauseForUser(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    return t;
  };
  const deferred = (t: Awaited<ReturnType<typeof setUp>>) => Object.keys(t.store.getValue("deferredWork") ?? {}).filter((id) => t.backend["yields"].deferredWork(id));
  const carried = (t: Awaited<ReturnType<typeof setUp>>) => t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text);

  it.each(["resumed", "sent by itself"])("comes back with the queued message, not with what the user says meanwhile (%s)", async (how) => {
    const t = await heldBack();
    t.backend.sendUserMessage(t.b, "What did you change?");
    await waitFor(() => t.said().at(-1) === "What did you change?" && t.statusOf(t.b) === "idle", "the question");
    expect(carried(t)).toEqual([]);
    if (how === "resumed") t.backend.resumeQueue(t.b);
    else await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    await t.idle();
    expect(carried(t)).toEqual(["ship it"]);
    expect(deferred(t)).toEqual([]);
  });

  it("waits for Resume with the queue the user paused, though that has no messages any more", async () => {
    const t = await heldBack();
    t.backend.removeQueuedMessage(queued(t)[0].id);
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], heldUpdates: true });
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], paused: null });
  });

  it.each(["the user", "an agent"])("waits for the user under a pause that isn't theirs once %s withdraws the last message", async (who) => {
    const t = await setUp();
    const mcp = nimisMcp(t.backend, t.a);
    t.backend.sendMessage(t.b, "never mind", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend["pauseQueue"](t.b, "Nimis stopped Claude Code's threads at the weekly usage limit set in Settings.");
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    const { revision, items } = JSON.parse((await mcp.call("get_queue", { threadId: t.b })).content[0].text) as { revision: string; items: { id: string }[] };
    expect((await mcp.call("resume_queue", { threadId: t.b, revision })).isError).toBe(true);
    if (who === "the user") t.backend.removeQueuedMessage(items[0].id);
    else expect((await mcp.call("remove_queued", { threadId: t.b, messageId: items[0].id, revision })).isError).toBeFalsy();
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    const queue = t.backend.getQueue(t.b);
    expect(queue).toMatchObject({ items: [], paused: expect.stringContaining("usage limit"), heldUpdates: true });
    expect(hasQueueActions(queue)).toBe(true);
    // Nor does a restart lift it.
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    await again.backend.resumeInterrupted();
    await settle();
    expect(again.backend.getQueue(t.b)).toMatchObject({ items: [], paused: expect.stringContaining("usage limit"), heldUpdates: true });
    expect(again.statusOf(t.b)).toBe("idle");
    again.backend.resumeQueue(t.b);
    await waitFor(() => again.backend.getEvents(t.b).some(({ event }) => event.kind === "user" && event.text === GO_ON_NOTE), "the go-ahead");
    await waitFor(() => again.statusOf(t.b) === "idle", "the end");
  });

  it.each(["stops the thread", "settles it", "sends it with the last message"])("leaves no pause behind once the user %s", async (how) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "ship it");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend["pauseQueue"](t.b, "Held.");
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    const [{ id }] = queued(t);
    if (how.startsWith("sends")) await t.backend.sendQueuedMessage(id, "now");
    else {
      t.backend.removeQueuedMessage(id);
      expect(t.backend.getQueue(t.b).paused).toBe("Held.");
      if (how === "settles it") await t.backend.settleThread(t.b);
      else await t.backend.interruptThread(t.b);
    }
    await waitFor(() => t.statusOf(t.b) === "idle", "the end");
    expect(t.backend.getQueue(t.b).paused).toBeNull();
    expect(carried(t)).toEqual(how.startsWith("sends") ? ["ship it"] : []);
  });

  it("waits for Resume once an agent stops and pauses the turn that took it along", async () => {
    const t = await setUp();
    const mcp = nimisMcp(t.backend, t.a);
    t.backend.sendMessage(t.b, "slow", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1)!.includes("slow") && t.statusOf(t.b) === "running", "the agent's message");
    const answer = await mcp.call("interrupt_thread", { threadId: t.b, pauseQueue: true });
    expect(answer.content[0].text).toMatch(/The queue is paused\..*Resuming the queue also lets it go on with work it had put off\./);
    await waitFor(() => t.statusOf(t.b) === "idle", "the stop");
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], paused: expect.any(String), heldUpdates: true });
    const { revision } = JSON.parse((await mcp.call("get_queue", { threadId: t.b })).content[0].text) as { revision: string };
    const resumed = await mcp.call("resume_queue", { threadId: t.b, revision });
    expect(resumed.isError, resumed.content[0].text).toBeFalsy();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the user's work");
  });

  it("isn't lost to a usage stop", async () => {
    const t = await heldBack();
    const stopped = vi.spyOn(t.backend as unknown as { stopped(): unknown }, "stopped").mockReturnValue(true);
    t.backend["clearQueuePause"](t.b);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(deferred(t)).toEqual([t.b]);
    stopped.mockRestore();
    t.backend["drainQueue"](t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE, "the go-ahead");
    await t.idle();
  });

  it("is gone once the user stops the thread, settles it or rolls it back", async () => {
    const t = await heldBack();
    await t.backend.interruptThread(t.b);
    expect(deferred(t)).toEqual([]);
    const settled = await heldBack();
    await settled.backend.settleThread(settled.b);
    expect(deferred(settled)).toEqual([]);
    const rolledBack = await heldBack();
    const reply = rolledBack.store.lastEventSequence(rolledBack.b);
    rolledBack.backend["rollbackHost"]().published(rolledBack.b, rolledBack.store.appendEvent(rolledBack.b, { kind: "error", text: "rolled back" }), "why", reply);
    expect(deferred(rolledBack)).toEqual([]);
  });

  it("comes back with a message sent now over the turn in between", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "slow");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.sendUserMessage(t.b, "second");
    t.end();
    await waitFor(() => t.said().at(-1) === "slow", "the first");
    expect(deferred(t)).toEqual([t.b]);
    await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    await waitFor(() => t.said().at(-1) === "second" && t.statusOf(t.b) === "idle", "the second");
    expect(carried(t)).toEqual(["second"]);
  });

  /** The thread is on work it had put off, in the turn of a message ("slow") or in one of its own, which runs for a while. */
  const goingOn = async (how: string) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "slow");
    expect(t.note()).toBe(YIELD_NOTE);
    if (how === "by itself") {
      t.backend.removeQueuedMessage(queued(t)[0].id);
      // The fake agent takes its time only over a message that says so.
      t.sent.mockImplementationOnce((input, ...rest) => FakeRunner.prototype.send.call(t.runner, { ...(input as AgentInput), text: "slow" }, ...rest));
    }
    t.end();
    await waitFor(() => t.said().at(-1) === (how === "by itself" ? GO_ON_NOTE : "slow") && !!t.runner["cancelTurn"], "the turn that goes on with it");
    expect(deferred(t)).toEqual([]);
    return { ...t, before: carried(t).length, notes: () => t.said().filter((text) => text.startsWith(GO_ON_NOTE)).length };
  };
  const ways = ["with a message", "by itself"];

  it.each(ways.flatMap((how) => [[how, true], [how, false]] as const))("comes back once with a message sent now over the turn that goes on with it %s (told of it: %s)", async (how, told) => {
    const t = await goingOn(how);
    const notes = t.notes();
    t.backend.sendUserMessage(t.b, "second");
    t.backend.sendUserMessage(t.b, "third");
    if (told) expect(t.note()).toBe(YIELD_NOTE);
    await t.backend.sendQueuedMessage(queued(t)[1].id, "now");
    await t.idle();
    // It goes with the last that waits, and only with that.
    expect(t.said().slice(-2)).toEqual(["third", "second"]);
    expect(carried(t).slice(t.before)).toEqual(["second"]);
    expect(deferred(t)).toEqual([]);
    await settle();
    expect(t.notes()).toBe(notes);
    t.backend.sendUserMessage(t.b, "later");
    await t.idle();
    expect(carried(t).slice(t.before)).toEqual(["second"]);
  });

  it.each(ways)("comes back again each time a message is sent now over it (%s)", async (how) => {
    const t = await goingOn(how);
    for (const text of ["slow 2", "last"]) {
      t.backend.sendUserMessage(t.b, text);
      await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
      await waitFor(() => t.said().at(-1) === text && !!t.runner["cancelTurn"], text);
    }
    await t.idle();
    expect(carried(t).slice(t.before)).toEqual(["slow 2", "last"]);
    expect(deferred(t)).toEqual([]);
  });

  it.each(ways)("isn't put off again if the turn was done before a message sent now could stop it (%s)", async (how) => {
    const t = await goingOn(how);
    const work = t.backend["yields"];
    t.backend.sendUserMessage(t.b, "second");
    vi.spyOn(t.runner, "interrupt").mockImplementationOnce(async () => feedSdk(t.backend, t.b, { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", uuid: crypto.randomUUID() }));
    const ended = vi.spyOn(work, "turnEnded");
    await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    expect(ended.mock.calls[0]).toMatchObject([t.b, true, expect.anything(), true]);
    await waitFor(() => t.said().at(-1) === "second", "the message");
    expect(carried(t).slice(t.before)).toEqual([]);
    expect(deferred(t)).toEqual([]);
  });

  it.each(ways)("waits for Resume if the message sent now over it is withdrawn (%s)", async (how) => {
    const t = await goingOn(how);
    const notes = t.notes();
    t.backend.sendUserMessage(t.b, "second");
    const [{ id }] = queued(t);
    let stop!: () => void;
    const interrupt = t.runner.interrupt.bind(t.runner);
    vi.spyOn(t.runner, "interrupt").mockImplementationOnce((options) => new Promise<void>((resolve) => (stop = () => resolve(interrupt(options)))));
    const sending = t.backend.sendQueuedMessage(id, "now");
    t.backend.removeQueuedMessage(id);
    stop();
    await sending;
    await waitFor(() => t.statusOf(t.b) === "idle", "the stop");
    await settle();
    expect(t.notes()).toBe(notes);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], paused: expect.any(String), heldUpdates: true });
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.notes() === notes + 1 && t.statusOf(t.b) === "idle", "the go-ahead");
    expect(deferred(t)).toEqual([]);
  });

  it.each(ways.flatMap((how) => [[how, "stops the thread"], [how, "says to stop"], [how, "stops the thread as a message is sent now"]] as const))("is off for good once the user, while the turn goes on with it %s, %s", async (how, stop) => {
    const t = await goingOn(how);
    const notes = t.notes();
    if (stop === "says to stop") {
      t.backend.sendUserMessage(t.b, "Stop.");
      await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    }
    t.backend.sendUserMessage(t.b, "second");
    const sending = stop === "stops the thread" ? undefined : t.backend.sendQueuedMessage(queued(t).at(-1)!.id, "now");
    if (stop !== "says to stop") await t.backend.interruptThread(t.b);
    await sending;
    await waitFor(() => t.said().at(-1) === "second", "the message");
    await t.idle();
    await settle();
    expect(carried(t).slice(t.before)).toEqual([]);
    expect(t.notes()).toBe(notes);
    expect(deferred(t)).toEqual([]);
  });

  /** Nimis quit with `queue` waiting behind a turn on work it had put off, and has started again. */
  const quitDuring = async (how: string, queue: string[] = [], why?: string) => {
    const t = await goingOn(how);
    for (const text of queue) t.backend.sendUserMessage(t.b, text);
    if (why === "resuming is off") await t.backend.updateSettings({ resumeOnLaunch: false });
    await t.backend.shutdown();
    if (why === "it was resumed once before") t.store.setSetting("autoResumed", [t.b]);
    if (why === "a usage stop came first") resetFakeUsage();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => sent.mockRestore());
    // What each turn since was told of the work, if anything.
    const turns = () => sent.mock.calls.map(([input]) => input as AgentInput).map(({ text, preferences }) => ({ text, goesOn: text.includes(GO_ON_NOTE) || !!preferences?.includes(CONTINUE_NOTE.trimEnd()) }));
    const idle = () => waitFor(() => again.statusOf(t.b) === "idle", "the thread to be done");
    const kept = () => (again.store.getValue<Record<string, unknown>>("deferredWork") ?? {})[t.b];
    return { ...again, a: t.a, b: t.b, turns, idle, kept };
  };
  const agentStops = {
    "says to stop": (t: Awaited<ReturnType<typeof quitDuring>>) => t.backend.sendMessage(t.b, "Stop.", t.a),
    "calls interrupt_thread": async (t: Awaited<ReturnType<typeof quitDuring>>) => {
      const { content } = await nimisMcp(t.backend, t.a).call("interrupt_thread", { threadId: t.b, pauseQueue: false });
      expect(content[0].text).not.toContain("had put off");
    },
    "leads it from another desktop": (t: Awaited<ReturnType<typeof quitDuring>>) => t.backend.stopDesktopWorker(t.b, true),
  };

  const givenUp = [...ways.flatMap((how) => Object.keys(agentStops).map((stop) => ["resuming is off", how, stop])), ...["it was resumed once before", "a usage stop came first"].map((why) => [why, ways[0], "says to stop"])];
  it.each(givenUp)("is left to the user when %s, so the turn on it %s isn't resumed, and an agent %s", async (why, how, stop) => {
    const t = await quitDuring(how, [], why);
    if (why === "a usage stop came first") {
      expect(t.backend["resumes"].has(t.b)).toBe(true);
      await t.backend.updateSettings({ usageStopPercent: 10 });
      await t.backend.updateSettings({ usageStopPercent: null });
    }
    await t.backend.resumeInterrupted();
    await t.idle();
    const kept = t.kept();
    await agentStops[stop as keyof typeof agentStops](t);
    await settle();
    await t.idle();
    t.backend.sendUserMessage(t.b, "Where were we?");
    await waitFor(() => t.turns().at(-1)?.text.includes("Where were we?") ?? false, "the user's message");
    await t.idle();
    await settle();
    expect(t.turns().filter(({ goesOn }) => goesOn)).toEqual([]);
    expect(t.turns()).toHaveLength(stop === "says to stop" ? 2 : 1);
    expect(kept).toBeUndefined();
  });

  it("leaves the queue in order, and waiting for Resume, when the turn on it isn't resumed", async () => {
    const t = await quitDuring("with a message", ["next", "last"], "resuming is off");
    await t.backend.resumeInterrupted();
    t.backend.interruptIdle(t.b, false);
    await settle();
    expect(t.turns()).toEqual([]);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [{ text: "next" }, { text: "last" }], paused: expect.any(String) });
    t.backend.resumeQueue(t.b);
    await waitFor(() => !t.backend.getQueue(t.b).items.length && t.statusOf(t.b) === "idle", "both messages");
    expect(t.turns()).toEqual([{ text: expect.stringContaining("next"), goesOn: false }, { text: expect.stringContaining("last"), goesOn: false }]);
  });

  it.each(ways)("isn't gone on with twice when an agent says to stop before the turn on it %s is resumed", async (how) => {
    const t = await quitDuring(how);
    expect(t.backend["resumes"].has(t.b)).toBe(true);
    t.backend.sendMessage(t.b, "Stop.", t.a);
    await t.backend.resumeInterrupted();
    await waitFor(() => t.turns().some(({ text }) => text.includes("Stop.")) && t.statusOf(t.b) === "idle", "both");
    await settle();
    await t.idle();
    expect(t.turns().filter(({ text }) => text.startsWith(GO_ON_NOTE))).toEqual([]);
    expect(t.turns()).toHaveLength(2);
    expect(t.kept()).toBeUndefined();
  });

  it("is off when an agent says to stop before the turn on it is resumed, if it isn't the user's", async () => {
    const t = await quitDuring("with a message");
    t.backend["yields"]["set"](t.b, { putOff: { other: true }, takenAlong: true });
    t.backend.sendMessage(t.b, "Stop.", t.a);
    expect(t.backend["yields"].putOff(t.b)).toBeUndefined();
  });

  it("is off when the user says to stop before the turn on it is resumed", async () => {
    const t = await quitDuring("with a message");
    t.backend.sendUserMessage(t.b, "Stop.");
    expect(t.backend["yields"].putOff(t.b)).toBeUndefined();
    await t.backend.resumeInterrupted();
    await waitFor(() => t.turns().some(({ text }) => text.includes("Stop.")) && t.statusOf(t.b) === "idle", "both");
    await settle();
    expect(t.turns().filter(({ goesOn }) => goesOn)).toEqual([]);
  });

  it("still goes on after an agent stops the turn on it that waits to be resumed", async () => {
    const t = await quitDuring("with a message");
    expect(t.backend["resumes"].has(t.b)).toBe(true);
    await t.backend.interruptThread(t.b, { fromThread: t.a });
    await waitFor(() => t.turns().length === 1, "the go-ahead");
    await t.idle();
    expect(t.turns()).toEqual([{ text: expect.stringContaining(GO_ON_NOTE), goesOn: true }]);
    expect(t.kept()).toBeUndefined();
  });

  it("stays behind the user's pause when a message is sent now over the turn that goes on with it", async () => {
    const t = await goingOn("with a message");
    t.backend.sendUserMessage(t.b, "second");
    t.backend.sendUserMessage(t.b, "third");
    t.backend.pauseForUser(t.b);
    await t.backend.sendQueuedMessage(queued(t)[1].id, "now");
    await waitFor(() => t.said().at(-1) === "third" && t.statusOf(t.b) === "idle", "the message");
    await settle();
    expect(queued(t).map(({ text }) => text)).toEqual(["second"]);
    expect(deferred(t)).toEqual([t.b]);
    expect(carried(t).slice(t.before)).toEqual([]);
    t.backend.resumeQueue(t.b);
    await t.idle();
    expect(carried(t).slice(t.before)).toEqual(["second"]);
  });

  it("knows which messages it's from, each with its part, until that part is done or off", () => {
    const work = new TurnYields({}, () => {});
    const on = () => ["ship", "news", "more"].filter((id) => work.unfinished("t", id));
    const putOff = (more: Parameters<TurnYields["turnEnded"]>[2]) => (work.tell("t"), work.turnEnded("t", true, more));
    putOff({ direct: 5, messages: { ship: "direct" } });
    work.turnStarted("t", []);
    putOff({ other: true, messages: { news: "other" } });
    expect(on()).toEqual(["ship", "news"]);
    // One part gets a turn of its own, which is asked to end as well.
    work.turnStarted("t", []);
    work.goOn("t", { direct: 5, dropped: ["other"], messages: work.deferredWork("t")!.messages });
    expect(work.deferredWork("t")).toMatchObject({ messages: { news: "other" } });
    expect(on()).toEqual(["ship", "news"]);
    putOff({ direct: 6, messages: { more: "direct" } });
    expect(on()).toEqual(["ship", "news", "more"]);
    work.without("t", "other");
    expect(on()).toEqual(["ship", "more"]);
    // Work put off without a message to go by counts as anything's.
    expect([work.unfinished("t", null), work.unfinished("other", null)]).toEqual([true, false]);
    work.takeAlong("t");
    expect(on()).toEqual(["ship", "more"]);
    work.turnEnded("t", true);
    expect(on()).toEqual([]);
  });

  it("comes back in full, with what's off still left out, when a turn for one part of it is stopped for a message", () => {
    const work = new TurnYields({}, () => {});
    const end = () => work.turnEnded("t", false, { other: true }, true);
    work["set"]("t", { putOff: { direct: 5, other: true, dropped: ["conflict"] } });
    work.goOn("t", { direct: 5, dropped: ["conflict", "other"] });
    expect(work.deferredWork("t")).toEqual({ other: true, dropped: ["conflict", "direct"] });
    end();
    expect(work.deferredWork("t")).toEqual({ direct: 5, other: true, dropped: ["conflict"] });
    // Asked to end, it did so before the stop landed. The stop still leaves its own work to the user.
    work.goOn("t", { direct: 5 });
    work.tell("t");
    work.turnEnded("t", true, { conflict: true }, true);
    expect(work.deferredWork("t")).toEqual({ direct: 5, other: true, dropped: ["conflict"] });
    // Only the turn that goes on with it brings it back.
    work.goOn("t", { direct: 5, other: true });
    work.turnStarted("t", []);
    end();
    expect(work.deferredWork("t")).toBeUndefined();
  });

  it.each(["the user", "an agent"])("stays %s's for a watching assistant, whoever sent the message", async (whose) => {
    const t = await setUp();
    const lead = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    t.backend.watchThread(lead.id, t.b, ["finished"]);
    const send = (text: string, users: boolean) => users ? t.backend.sendUserMessage(t.b, text) : t.backend.sendMessage(t.b, text, t.a);
    const hold = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      t.sent.mockImplementationOnce((...args) => void gate.then(() => FakeRunner.prototype.send.apply(t.runner, args)));
      return release;
    };
    const users = whose === "the user";
    t.end();
    await t.idle();
    const end = hold();
    send("the work", users);
    send("a message", !users);
    expect(t.note()).toBe(YIELD_NOTE);
    const heard = () => t.backend.getEvents(lead.id).filter(({ event }) => event.kind === "user" && event.watchUpdates?.length).length;
    const next = hold();
    end();
    await waitFor(() => t.said().at(-1)!.includes("a message"), "the message");
    await settle();
    const first = heard();
    const last = hold();
    next();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE, "the go-ahead");
    await settle();
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    const before = heard();
    // It hears of the other's message once its turn is over, before the user's work goes on.
    expect(before - first).toBe(users ? 1 : 0);
    last();
    await t.idle();
    await settle();
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    expect(heard() - before).toBe(users ? 0 : 1);
    expect(t.said().slice(-3)).toEqual([expect.stringContaining("the work"), expect.stringContaining("a message"), GO_ON_NOTE]);
    expect(carried(t)).toEqual([]);
  });

  it("gets a turn for the user's part and one for the rest, if an assistant hears of the rest", async () => {
    const t = await setUp();
    const lead = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    t.backend.watchThread(lead.id, t.b, ["finished"]);
    // The assistant's work had yielded to the user's, which now yields too.
    const work = t.backend["yields"];
    work.tell(t.b);
    work.turnEnded(t.b, true, { other: true });
    const goOn = vi.spyOn(work, "goOn");
    t.backend.sendUserMessage(t.b, "user 1");
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().filter((text) => text.startsWith(GO_ON_NOTE)).length === 2 && t.statusOf(t.b) === "idle", "both");
    // Each says which part it isn't for.
    expect(t.said().slice(-3)).toEqual(["user 1", goOnNote({ direct: 1, dropped: ["other"] }), goOnNote({ other: true, dropped: ["direct"] })]);
    const notes = t.backend.getEvents(t.b).flatMap(({ event }) => event.kind === "user" && event.text.startsWith(GO_ON_NOTE) ? [event.directReportAt] : []);
    expect(notes).toEqual([expect.any(Number), undefined]);
    // The first is still on the user's messages, for the dashboard.
    expect(Object.values(goOn.mock.calls[0][1].messages ?? {})).toContain("direct");
    expect(deferred(t)).toEqual([]);
  });

  it("goes along with a message from someone else if no assistant is watching", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.b, "a message", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(carried(t)).toEqual([expect.stringContaining("a message")]);
  });

  it.each(["Stop. Don't do anything else.", "/clear"])("is off once the user says %s", async (text) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1) === text && t.statusOf(t.b) === "idle", "the message");
    await settle();
    expect(t.said().at(-1)).toBe(text);
    expect(carried(t)).toEqual([]);
    expect(deferred(t)).toEqual([]);
  });

  it.each(["Thanks!", "No"])("isn't off when the user says %s", async (text) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(carried(t)).toEqual([text]);
  });

  it("isn't off for another thread's word if it's the user's", async () => {
    const t = await setUp();
    t.end();
    await t.idle();
    const end = t.begin("the user's work");
    t.backend.sendMessage(t.b, "Hold off. Main is red.", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    end();
    await t.idle();
    expect(carried(t)).toEqual([expect.stringContaining("Main is red")]);
    // Whatever comes of it is the user's, also for an assistant that starts to watch meanwhile.
    expect(t.backend["directTurn"](t.b)).toBe(true);
  });

  it("stays the user's when another thread's word to stop is added to the turn", async () => {
    const t = await setUp();
    t.end();
    await t.idle();
    const end = t.begin("the user's work");
    t.backend.sendMessage(t.b, "Hold off. Main is red.", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    expect(t.inputs().at(-1)!.preferences).toContain(STAY_NOTE);
    t.backend.sendUserMessage(t.b, "later");
    expect(t.note()).toBe(YIELD_NOTE);
    end();
    await t.idle();
    expect(carried(t)).toEqual(["later"]);
  });

  it.each(providers.flatMap((p) => [[p, false], [p, true]] as const))("is off once the user adds a stop to the turn, whatever else waits (%s, then more work: %s)", async (provider, more) => {
    const t = await setUp(provider);
    const lead = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    t.backend.watchThread(lead.id, t.b, ["finished"]);
    t.backend.sendMessage(t.b, "news", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    const steer = async (text: string) => {
      t.backend.sendUserMessage(t.b, text);
      await t.backend.sendQueuedMessage(queued(t).at(-1)!.id, "steer");
    };
    await steer("Stop. Don't do anything else.");
    // The news still waits, so the agent hears of it again.
    expect(t.note()).toBe(YIELD_NOTE);
    if (more) await steer("Tidy the docs instead.");
    t.end();
    await t.idle();
    await settle();
    expect(t.said().filter((text) => text === GO_ON_NOTE)).toHaveLength(more ? 1 : 0);
    expect(carried(t)).toEqual([]);
    expect(deferred(t)).toEqual([]);
  });

  it.each(["as its turn was to end", "before the message reached the agent"])("goes on after a restart %s", async (when) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "ship it");
    expect(t.note()).toBe(YIELD_NOTE);
    if (when.startsWith("before")) {
      holdNextTurn(t.runner);
      t.end();
      await waitFor(() => t.said().at(-1) === "ship it", "the message");
    }
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => sent.mockRestore());
    await again.backend.resumeInterrupted();
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the message");
    await settle();
    expect(sent.mock.calls.filter(([input]) => input.preferences?.includes(CONTINUE_NOTE)).map(([input]) => input.text)).toEqual(["ship it"]);
    expect(again.store.getValue("deferredWork")).toEqual({});
  });

  it.each([true, false])("is told of messages from its turn after a restart, not of older ones (told before: %s)", async (told) => {
    const t = await setUp();
    for (const text of ["ship it", "older"]) t.backend.sendUserMessage(t.b, text);
    holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    expect(t.note()).toBeUndefined();
    if (told) {
      t.backend.sendUserMessage(t.b, "newer");
      expect(t.note()).toBe(YIELD_NOTE);
    }
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const real = FakeRunner.prototype.send;
    const sent = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(function (this: FakeRunner, ...args) { void gate.then(() => real.apply(this, args)); });
    onTestFinished(() => sent.mockRestore());
    await again.backend.resumeInterrupted();
    await waitFor(() => again.runners.length > 0 && again.statusOf(t.b) === "running", "the turn");
    const { hooks } = again.runners.at(-1) as unknown as { hooks: RunnerHooks };
    expect(hooks.note!()).toBe(told ? YIELD_NOTE : undefined);
    expect(hooks.note!()).toBeUndefined();
    go();
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the queue");
  });

  it("goes on at the next start if nothing is queued any more", async () => {
    const t = await heldBack();
    t.backend.resumeQueue(t.b);
    await t.idle();
    t.backend["yields"].tell(t.b);
    t.backend["yields"].turnEnded(t.b, true, { direct: 5 });
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    await again.backend.resumeInterrupted();
    await waitFor(() => again.backend.getEvents(t.b).some(({ event }) => event.kind === "user" && event.text === GO_ON_NOTE), "the go-ahead");
    await waitFor(() => again.statusOf(t.b) === "idle", "the end");
  });

  it("goes with its message again if that went back to the queue", async () => {
    const t = await heldBack();
    const work = t.backend["yields"];
    work.takeAlong(t.b);
    expect(work.deferredWork(t.b)).toBeUndefined();
    t.backend["resumes"].set(t.b, { held: [] } as never);
    t.backend["holdResume"](t.b, "Check it.", [], []);
    expect(work.deferredWork(t.b)).toMatchObject({ direct: expect.any(Number) });
  });

  it.each(["with a message", "by itself"])("is put off again by a turn that goes on with it %s", async (how) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "first");
    expect(t.note()).toBe(YIELD_NOTE);
    if (how === "by itself") t.backend.removeQueuedMessage(queued(t)[0].id);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === (how === "by itself" ? GO_ON_NOTE : "first"), "the turn");
    expect(deferred(t)).toEqual([]);
    t.backend.sendUserMessage(t.b, "second");
    expect(t.note()).toBe(YIELD_NOTE);
    next();
    await t.idle();
    expect(carried(t).slice(-1)).toEqual(["second"]);
    expect(deferred(t)).toEqual([]);
  });

  it("isn't gone on with once a turn that took it along failed", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "fail");
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    expect(carried(t)).toEqual(["fail"]);
    expect(deferred(t)).toEqual([]);
  });

  it("is told anew once a session that was told has ended", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "first");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend["endSession"](t.b);
    expect(t.backend["yields"].tell(t.b)).toBe(true);
  });

  it("counts messages from before a steered one's own turn as old", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second"]) t.backend.sendUserMessage(t.b, text);
    await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    // The turn ends without having read it, so it gets one of its own.
    const [work] = t.backend["pending"].get(t.b)!;
    t.sent.mockImplementation(() => {});
    feedSdk(t.backend, t.b, { type: "result", subtype: "success", is_error: false, result: "", user_message_uuids: [work.uuid] });
    expect(t.statusOf(t.b)).toBe("running");
    expect(queued(t)).toHaveLength(1);
    expect(t.note()).toBeUndefined();
  });

  it("is off once the user stops the idle thread from a linked desktop", async () => {
    const t = await heldBack();
    await t.backend.stopDesktopWorker(t.b);
    expect(deferred(t)).toEqual([]);
  });

  it.each(["interrupt_thread", "a paired lead"])("isn't off when an agent stops the thread (%s), apart from what didn't come from the user", async (how) => {
    const t = await heldBack();
    const work = t.backend["yields"];
    const { direct } = work.deferredWork(t.b)!;
    work.tell(t.b);
    work.turnEnded(t.b, true, { other: true });
    const stop = async () => {
      if (how === "a paired lead") return void await t.backend.stopDesktopWorker(t.b, true);
      return (await nimisMcp(t.backend, t.a).call("interrupt_thread", { threadId: t.b, pauseQueue: false })).content[0].text;
    };
    const answer = await stop();
    expect(work.deferredWork(t.b)).toEqual({ direct, dropped: ["other"], messages: expect.any(Object) });
    if (answer) expect(answer).toMatch(/won't go on with the work it had put off for a message\. (It can still go on with other|Resuming the queue also lets it go on with) work it had put off\./);
    expect(await stop() ?? "").not.toContain("won't go on");
    expect(work.deferredWork(t.b)).toEqual({ direct, dropped: ["other"], messages: expect.any(Object) });
  });

  it.each([true, false])("goes on after an agent stops the turn of its own message (an assistant watches: %s)", async (watched) => {
    const t = await setUp();
    if (watched) {
      const lead = await t.backend.createAssistant({});
      await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
      t.backend.watchThread(lead.id, t.b, ["finished"]);
    }
    t.backend.sendMessage(t.b, "slow", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1)!.includes("slow") && t.statusOf(t.b) === "running", "the agent's message");
    const answer = await nimisMcp(t.backend, t.a).call("interrupt_thread", { threadId: t.b, pauseQueue: false });
    expect(answer.isError).toBeFalsy();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the user's work");
  });

  it("is off once the user says so while it's idle", async () => {
    const t = await heldBack();
    t.backend.sendUserMessage(t.b, "Stop. Don't do anything else.");
    await waitFor(() => t.said().at(-1)!.startsWith("Stop.") && t.statusOf(t.b) === "idle", "the message");
    t.backend.resumeQueue(t.b);
    await t.idle();
    expect(t.said().at(-1)).toBe("ship it");
    expect(carried(t)).toEqual([]);
    expect(deferred(t)).toEqual([]);
  });

  it("isn't gone on with by itself after a turn in between failed", async () => {
    const t = await setUp();
    for (const text of ["fail", "second"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    t.backend.removeQueuedMessage(queued(t)[0].id);
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(deferred(t)).toEqual([t.b]);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], paused: expect.any(String), heldUpdates: true });
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("says why it can't go on in a thread whose folder is gone, and waits for Resume", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    const { cwd } = t.store.getThread(t.b)!;
    t.store.updateThread(t.b, { cwd: `${cwd}/gone` });
    t.end();
    await waitFor(() => !!t.backend.getQueue(t.b).paused, "the pause");
    expect(t.backend.getQueue(t.b)).toMatchObject({ paused: expect.stringContaining("gone"), heldUpdates: true });
    expect(t.said()).not.toContain(GO_ON_NOTE);
    t.store.updateThread(t.b, { cwd });
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it.each(["ship it", null])("stays held by a pause that an answer from the dashboard goes past (waiting: %s)", async (waiting) => {
    const t = await heldBack();
    if (!waiting) t.backend.removeQueuedMessage(queued(t)[0].id);
    t.backend["sendAnswers"](t.b, "answer", "Blue.", []);
    await waitFor(() => t.said().at(-1)!.includes("Blue.") && t.statusOf(t.b) === "idle", "the answer");
    await settle();
    expect(carried(t)).toEqual([]);
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(deferred(t)).toEqual([t.b]);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: waiting ? [{ text: waiting }] : [], paused: USER_PAUSE, heldUpdates: true });
  });

  it("stays behind the messages that wait when an earlier one is sent now from a paused queue", async () => {
    const t = await heldBack();
    t.store.enqueue({ id: "second", threadId: t.b, text: "second", attachments: [], createdAt: Date.now() });
    await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    await waitFor(() => t.said().at(-1) === "ship it" && t.statusOf(t.b) === "idle", "the first");
    expect(carried(t)).toEqual([]);
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1) === "second" && t.statusOf(t.b) === "idle", "the last");
    expect(carried(t)).toEqual(["second"]);
  });

  it("no longer counts a conflict once its attempt ended with a failed turn in between", async () => {
    const t = await setUp();
    t.end();
    await t.idle();
    t.store.setSetting("deferredWork", {});
    t.backend["yields"]["set"](t.b, { putOff: { conflict: true } });
    t.backend.sendUserMessage(t.b, "fail");
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    expect(deferred(t)).toEqual([]);
    expect(t.backend.getQueue(t.b)).toMatchObject({ items: [], paused: null });
  });

  it("is told which part was called off", async () => {
    const t = await heldBack();
    const work = t.backend["yields"];
    work["set"](t.b, { putOff: { direct: 5, other: true } });
    t.backend.removeQueuedMessage(queued(t)[0].id);
    await nimisMcp(t.backend, t.a).call("interrupt_thread", { threadId: t.b, pauseQueue: false });
    expect(work.deferredWork(t.b)).toEqual({ direct: 5, dropped: ["other"] });
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1)!.startsWith(GO_ON_NOTE) && t.statusOf(t.b) === "idle", "the go-ahead");
    expect(t.said().at(-1)).toBe(`${GO_ON_NOTE} Of that earlier work, leave out what the user didn't ask for in messages they wrote: that was called off, or has a turn of its own.`);
  });

  it("says in the notes which parts to leave out, until those are put off anew", () => {
    const saved: Record<string, object> = {};
    const work = new TurnYields(saved, () => {});
    const end = (parts: object) => { work.turnStarted("t", []); work.tell("t"); work.turnEnded("t", true, parts); };
    end({ direct: 1, other: true });
    expect(goOnNote(work.putOff("t"))).toBe(GO_ON_NOTE);
    expect(continueNote(work.putOff("t"))).toBe(CONTINUE_NOTE);
    work.without("t", "direct");
    work.without("t", "conflict");
    expect(continueNote(work.putOff("t"))).toMatch(/changes that\. Of that earlier work, leave out what the user asked for in messages they wrote: .*\.\n\n$/);
    end({ direct: 2 });
    expect(work.putOff("t")).toEqual({ direct: 2, other: true });
    work.forget("t", true);
    expect(work.putOff("t")).toEqual({ direct: 2, dropped: ["other"] });
    work.without("t", "direct");
    expect(saved).toEqual({});
  });

  it("keeps what waited before the turn old when the user calls work off", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second", "Stop."]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    await t.backend.sendQueuedMessage(queued(t)[1].id, "steer");
    expect(queued(t).map((m) => m.text)).toEqual(["second"]);
    expect(t.note()).toBeUndefined();
    next();
    await t.idle();
  });

  it("is held by a pause that says why when its go-ahead can't start", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    const start = vi.spyOn(t.backend as unknown as { startTurn(): void }, "startTurn").mockImplementation(() => { throw new Error("No session."); });
    t.end();
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    expect(t.backend.getQueue(t.b)).toMatchObject({ paused: "No session.", heldUpdates: true });
    t.backend["drainQueue"](t.b);
    expect(start).toHaveBeenCalledTimes(1);
    start.mockRestore();
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.statusOf(t.b) === "idle", "the go-ahead");
    expect(deferred(t)).toEqual([]);
  });

  it("isn't said to stay paused by an agent's stop that leaves nothing to hold", async () => {
    const t = await setUp();
    t.end();
    await t.idle();
    t.backend["yields"]["set"](t.b, { putOff: { other: true } });
    t.backend.sendUserMessage(t.b, "fail");
    await waitFor(() => t.statusOf(t.b) === "error", "the failure");
    expect(t.backend.getQueue(t.b).paused).not.toBeNull();
    const answer = t.backend.interruptIdle(t.b, true);
    expect(answer).toMatch(/won't go on with the work it had put off/);
    expect(answer).not.toContain("stays paused");
    expect(t.backend.getQueue(t.b).paused).toBeNull();
  });

  it("goes on only once an approval that outlives the turn is answered", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    const asks = vi.spyOn(t.backend as unknown as { hasPendingApproval(id: string): boolean }, "hasPendingApproval").mockReturnValue(true);
    t.end();
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    asks.mockRestore();
    t.backend["update"](t.b, { status: "idle" });
    t.backend["drainQueue"](t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("is work an agent can't settle the thread over, and says nothing of an assistant's", async () => {
    const t = await heldBack();
    vi.spyOn(t.store, "listQueue").mockReturnValue([]);
    expect(t.backend["activeWork"](t.store.getThread(t.b)!)).toBe(true);
    t.store["db"].prepare("UPDATE threads SET assistant = 1 WHERE id = ?").run(t.b);
    t.backend["yields"]["threads"][t.b].putOff = { direct: 1, other: true };
    expect(t.backend.interruptIdle(t.b, false)).toBe("Nothing to stop: the thread is idle.");
    t.backend["yields"].forget(t.b);
    expect(t.backend["activeWork"](t.store.getThread(t.b)!)).toBe(false);
  });

  it("isn't dropped by pausing and resuming the queue during another message's turn", async () => {
    const t = await setUp();
    for (const text of ["slow", "second"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1) === "slow", "the first");
    t.backend.removeQueuedMessage(queued(t)[0].id);
    t.backend.pauseForUser(t.b);
    t.backend.resumeQueue(t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("waits behind a schedule's message whose desktop is away, starting no turns meanwhile", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "scheduled");
    expect(t.note()).toBe(YIELD_NOTE);
    const [{ id }] = queued(t);
    const lookup = vi.spyOn(t.backend["scheduler"], "refreshCreator").mockRejectedValue(new CreatorOffline());
    const scheduled = vi.spyOn(t.backend as unknown as { pairedQueuedSchedule(m: { id: string }): unknown }, "pairedQueuedSchedule").mockImplementation((m) => m.id === id ? { owner: "away" } : undefined);
    t.end();
    await waitFor(() => t.backend.getQueue(t.b).waitingForCreator === true, "the lookup");
    t.backend["drainQueue"](t.b);
    // The retry's timer.
    t.backend["retryingSchedules"].delete(id);
    t.backend["drainQueue"](t.b);
    await settle();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(deferred(t)).toEqual([t.b]);
    scheduled.mockRestore();
    t.backend.removeQueuedMessage(id);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("isn't mentioned with the last message if that is added to the running turn", async () => {
    const t = await setUp();
    for (const text of ["slow", "an aside"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1) === "slow" && t.statusOf(t.b) === "running", "the first");
    expect(deferred(t)).toEqual([t.b]);
    await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    expect(carried(t)).toEqual([]);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("still lets an assistant hear of its own once a snooze ends", async () => {
    const t = await setUp();
    const lead = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    t.backend.watchThread(lead.id, t.b, ["finished"]);
    t.backend.sendMessage(t.b, "slow", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1)!.includes("slow") && t.statusOf(t.b) === "running", "the agent's message");
    t.backend.snoozeThread(t.b, 60);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the user's work");
    await settle();
    const heard = () => t.backend.getEvents(lead.id).filter(({ event }) => event.kind === "user" && event.watchUpdates?.length).length;
    expect(heard()).toBe(0);
    t.backend.unsnoozeThread(t.b);
    await waitFor(() => heard() === 1, "the report");
  });

  it("counts as running for a lead on a linked desktop", async () => {
    const t = await heldBack();
    t.backend["yields"].putBack(t.b);
    vi.spyOn(t.store, "listQueue").mockReturnValue([]);
    expect(t.backend.desktopStatus(t.store.getThread(t.b)!)).toBe("running");
    t.backend["yields"].forget(t.b);
    expect(t.backend.desktopStatus(t.store.getThread(t.b)!)).toBe("idle");
  });

  it("goes on in a snoozed thread, as a snooze doesn't stop work", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    t.backend.snoozeThread(t.b, 60);
    t.end();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
    expect(t.store.getThread(t.b)!.snoozedUntil).not.toBeNull();
  });

  it("goes on in a snoozed thread though a message waits for it to wake", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.snoozeThread(t.b, 60);
    const [{ id }] = queued(t);
    t.store["db"].prepare("UPDATE queued_messages SET origin = json_set(COALESCE(origin, '{}'), '$.waitForWake', json('true')) WHERE id = ?").run(id);
    t.end();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
    expect(queued(t)).toHaveLength(1);
  });

  it("goes with the message that waited for the thread to wake once it has, not ahead of it", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "news");
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.snoozeThread(t.b, 60);
    t.store["db"].prepare("UPDATE queued_messages SET origin = json_set(COALESCE(origin, '{}'), '$.waitForWake', json('true')) WHERE id = ?").run(queued(t)[0].id);
    t.backend.unsnoozeThread(t.b);
    t.end();
    await t.idle();
    expect(carried(t)).toEqual(["news"]);
    expect(t.said()).not.toContain(GO_ON_NOTE);
  });

  it.each(["the user's", "one held for the snooze too"])("doesn't start ahead of a message behind one that waits for the thread to wake (%s)", async (which) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "news");
    expect(t.note()).toBe(YIELD_NOTE);
    // The user's message wakes the thread, and they snooze it again before its turn ends.
    t.backend.snoozeThread(t.b, 60);
    t.backend.sendUserMessage(t.b, "Do not merge PR 2");
    expect(t.store.getThread(t.b)!.snoozedUntil).toBeNull();
    t.backend.sendUserMessage(t.b, "third");
    t.backend.snoozeThread(t.b, 60);
    const held = which === "the user's" ? queued(t).slice(0, 1) : queued(t);
    for (const { id } of held) t.store["db"].prepare("UPDATE queued_messages SET origin = json_set(COALESCE(origin, '{}'), '$.waitForWake', json('true')) WHERE id = ?").run(id);
    const before = t.said().length;
    t.end();
    if (which === "the user's") {
      await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
      await settle();
      t.backend["drainQueue"](t.b);
      await settle();
      expect(t.said().slice(before)).toEqual([]);
      expect(deferred(t)).toEqual([t.b]);
      t.backend.unsnoozeThread(t.b);
      await t.idle();
      expect(t.said().slice(-3)).toEqual(["news", "Do not merge PR 2", "third"]);
      expect(carried(t)).toEqual(["third"]);
      expect(t.said()).not.toContain(GO_ON_NOTE);
      expect(deferred(t)).toEqual([]);
    } else {
      // All of them wait for that, so the work goes on, and isn't told that nothing waits.
      await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
      expect(queued(t)).toHaveLength(3);
      expect(GO_ON_NOTE).not.toContain("None is now");
    }
  });

  it("waits for the report on a PR that an assistant is still to get", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "never mind");
    expect(t.note()).toBe(YIELD_NOTE);
    const awaiting = vi.spyOn(t.backend as unknown as { awaitingPrReport(id: string): boolean }, "awaitingPrReport").mockReturnValue(true);
    t.backend.removeQueuedMessage(queued(t)[0].id);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    await settle();
    expect(t.said()).not.toContain(GO_ON_NOTE);
    expect(deferred(t)).toEqual([t.b]);
    awaiting.mockRestore();
    expect(t.backend["queuesAwaitingReport"].has(t.b)).toBe(true);
    t.backend["drainQueue"](t.b);
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE && t.statusOf(t.b) === "idle", "the go-ahead");
  });

  it("comes back after another message was added to the turn", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second", "third"]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    const answer = t.ask(t.b);
    await waitFor(() => t.waits(t.b), "the call");
    t.backend.slots["waiting"][0].answer!(false);
    await answer;
    await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    expect(t.inputs().at(-1)!.preferences ?? "").not.toContain(STAY_NOTE);
    next();
    await t.idle();
    expect(carried(t)).toEqual(["third"]);
  });

  it("has the agent told again after another message was added to the turn", async () => {
    const t = await setUp();
    const checks = vi.fn();
    (t.runner as unknown as { checkNotes: () => void }).checkNotes = checks;
    for (const text of ["ship it", "an aside"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    expect(t.note()).toBeUndefined();
    checks.mockClear();
    await t.backend.sendQueuedMessage(queued(t)[1].id, "steer");
    expect(checks).toHaveBeenCalled();
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(carried(t)).toEqual(["ship it"]);
  });

  it("keeps whose it is when its note goes back to the queue", async () => {
    const t = await setUp();
    const uuid = crypto.randomUUID();
    t.store.appendEvent(t.b, { kind: "user", text: GO_ON_NOTE, uuid, fromNimis: true, directReportAt: 5 });
    const [restored] = t.backend["restoreInputs"](t.store.listEvents(t.b), [{ uuid, text: GO_ON_NOTE }] as never);
    expect(restored.origin).toEqual({ fromNimis: true, directReportAt: 5 });
    // The assistant's own work doesn't go along with it.
    const lead = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(lead.id) === "idle", "the assistant");
    t.end();
    await t.idle();
    t.backend.watchThread(lead.id, t.b, ["finished"]);
    t.backend["yields"].tell(t.b);
    t.backend["yields"].turnEnded(t.b, true, { other: true });
    const item = { threadId: t.b, text: GO_ON_NOTE, origin: restored.origin } as never;
    expect(t.backend["workToTakeAlong"](item)).toBeUndefined();
    t.backend.unwatchThread(lead.id, t.b);
    expect(t.backend["workToTakeAlong"](item)).toEqual({ other: true });
  });

  it("comes back after a sub-agent stopped waiting for a slot for an older message", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second"]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    t.system({ subtype: "task_started", task_id: "agent", tool_use_id: "toolu_agent", description: "build", task_type: "local_agent", is_backgrounded: false });
    t.tool("toolu_ask", "", "toolu_agent");
    const answer = t.ask(t.b, "toolu_ask");
    await waitFor(() => t.waits(t.b), "the call");
    expect(t.note()).toBeUndefined();
    t.backend.slots["waiting"][0].answer!(false);
    expect((await answer).note).toBe(slotYieldNote(true));
    expect(t.note()).toBe(YIELD_NOTE);
    next();
    await t.idle();
    expect(carried(t)).toEqual(["second"]);
  });

  it("goes on when the agent that queued the message withdraws it", async () => {
    const t = await setUp();
    const mcp = nimisMcp(t.backend, t.a);
    t.backend.sendMessage(t.b, "never mind", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    const [{ id }] = queued(t);
    const { revision } = JSON.parse((await mcp.call("get_queue", { threadId: t.b })).content[0].text) as { revision: string };
    const answer = await mcp.call("remove_queued", { threadId: t.b, messageId: id, revision });
    expect(answer.isError, answer.content[0].text).toBeFalsy();
    t.end();
    await waitFor(() => t.said().at(-1) === GO_ON_NOTE, "the go-ahead");
    await t.idle();
  });
});

it("tells Codex once while its command watches CI, and sends the messages in order after", async () => {
  const server = new FakeCodexServer();
  const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["codex"] });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local", provider: "codex" });
  await waitFor(() => server.count("turn/start") === 1, "the turn");
  const threadId = "codex-thread";
  server.notify("turn/started", { threadId, turn: { id: "first" } });
  server.notify("item/started", { threadId, turnId: "first", item: { type: "userMessage", id: "input", clientId: server.last("turn/start")!.clientUserMessageId, content: [] } });
  server.notify("item/started", { threadId, turnId: "first", item: { type: "commandExecution", id: "watch", command: "gh pr checks 1 --watch", status: "inProgress" } });
  for (const text of ["ship it", "then this"]) t.backend.sendUserMessage(id, text);
  await waitFor(() => server.count("thread/inject_items") > 0, "the note");
  await settle();
  expect(server.count("thread/inject_items")).toBe(1);
  expect(JSON.stringify(server.last("thread/inject_items"))).toContain("A message is waiting");
  expect(JSON.stringify(server.last("thread/inject_items"))).not.toContain("ship it");
  expect([server.count("turn/steer"), server.count("turn/interrupt")]).toEqual([0, 0]);
  server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
  await waitFor(() => server.count("turn/start") === 2, "the next turn");
  expect(JSON.stringify(server.last("turn/start"))).toContain("ship it");
  expect(t.backend.getQueue(id).items.map((m) => m.text)).toEqual(["then this"]);
});

it("takes a Codex session through a backlog in order, ending only its waits, and tells it once of what arrives", async () => {
  const server = new FakeCodexServer();
  const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["codex"], buildSlots: 1 });
  void t.backend.slots.request("elsewhere", { label: "a build", resource: null, interactive: true });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local", provider: "codex" });
  const threadId = "codex-thread";
  const notes = () => server.count("thread/inject_items");
  const begin = async (turn: number) => {
    await waitFor(() => server.count("turn/start") === turn, `turn ${turn}`);
    server.notify("turn/started", { threadId, turn: { id: `turn-${turn}` } });
    server.notify("item/started", { threadId, turnId: `turn-${turn}`, item: { type: "userMessage", id: `input-${turn}`, clientId: server.last("turn/start")!.clientUserMessageId, content: [] } });
    return JSON.stringify(server.last("turn/start"));
  };
  const step = async (turn: number, n: number) => {
    const item = { type: "commandExecution", id: `step-${turn}-${n}`, command: `echo ${n}` };
    server.notify("item/started", { threadId, turnId: `turn-${turn}`, item: { ...item, status: "inProgress" } });
    server.notify("item/completed", { threadId, turnId: `turn-${turn}`, item: { ...item, status: "completed", aggregatedOutput: "", exitCode: 0 } });
    await settle();
  };
  const end = (turn: number) => server.notify("turn/completed", { threadId, turn: { id: `turn-${turn}`, status: "completed" } });

  await begin(1);
  for (const text of ["ship it", "second", "third"]) t.backend.sendUserMessage(id, text);
  await waitFor(() => notes() === 1, "the note");
  end(1);
  const ship = await begin(2);
  expect(ship).toContain("ship it");
  expect(ship).not.toContain(CONTINUE_NOTE);
  for (let n = 0; n < 3; n++) await step(2, n);
  const wait = t.backend.requestSlot(id, "npm test", null);
  await waitFor(() => t.backend.slots.asker(id) === undefined && !!t.backend.slots["waiting"][0]?.answer, "the call");
  t.backend.slots["waiting"][0].answer!(false);
  expect((await wait).note).toBe(slotYieldNote(false));
  await step(2, 3);
  // Nothing in it was asked to stop for what waited before it.
  expect(notes()).toBe(1);
  end(2);
  for (const [turn, text] of [[3, "second"], [4, "third"], [5, "fourth"]] as const) {
    const start = await begin(turn);
    expect(start).toContain(text);
    expect(start.includes("go on with the work you put off")).toBe(turn === 5);
    await step(turn, 0);
    expect(notes()).toBe(turn === 3 ? 1 : 2);
    if (turn === 3) {
      t.backend.sendUserMessage(id, "fourth");
      await waitFor(() => notes() === 2, "the note of what arrived");
      await step(turn, 1);
      expect(notes()).toBe(2);
    }
    end(turn);
  }
  await waitFor(() => t.statusOf(id) === "idle", "the end");
  expect([server.count("turn/steer"), server.count("turn/interrupt"), server.count("turn/start")]).toEqual([0, 0, 5]);
});

it("doesn't ask a turn to end for a message that a usage stop holds", async () => {
  const t = await setUp();
  const stopped = vi.spyOn(t.backend as unknown as { stopped(): unknown }, "stopped").mockReturnValue(true);
  t.backend["watchDelivery"].deliverWatchNews(t.b, ["checks passed"]);
  expect(queued(t)).toHaveLength(1);
  expect(t.note()).toBeUndefined();
  stopped.mockRestore();
  t.backend.resumeQueue(t.b);
  expect(t.note()).toBe(YIELD_NOTE);
  t.end();
  await t.idle();
});

describe("a turn that isn't asked to end", () => {
  it("is one that a stop is on its way to", async () => {
    const t = await setUp();
    vi.spyOn(t.runner, "interrupt").mockResolvedValue(undefined as never);
    void t.backend.interruptThread(t.b).catch(() => {});
    t.backend.sendUserMessage(t.b, "next");
    expect(queued(t)).toHaveLength(1);
    expect(t.note()).toBeUndefined();
    t.end();
  });

  it("is one that follows up on a PR by itself, whose reply is the report", async () => {
    const t = await setUp();
    const follow = vi.spyOn(t.backend["followUps"], "get");
    follow.mockImplementation((() => ({ automatic: true })) as never);
    const { answer } = await t.wait();
    let over = false;
    void answer.then(() => (over = true));
    t.backend["watchDelivery"].deliverWatchNews(t.b, ["news"]);
    await settle();
    expect([over, t.note()]).toEqual([false, undefined]);
    // The user's own message takes the turn over.
    follow.mockRestore();
    t.backend.sendUserMessage(t.b, "ship it");
    expect((await answer).note).toBe(slotYieldNote(false));
    t.end();
    await t.idle();
  });

  it.each(providers)("works through a backlog that was there as it began, a turn for each message, before it goes back (%s)", async (provider) => {
    const t = await setUp(provider);
    const backlog = Array.from({ length: 27 }, (_, i) => `message ${i + 1}`);
    for (const text of backlog) t.backend.sendUserMessage(t.b, text);
    const before = t.inputs().length;
    const notes: (string | undefined)[] = [];
    // The agent uses two tools in each turn.
    t.sent.mockImplementation((...args) => {
      queueMicrotask(() => {
        notes.push(t.note(), t.note());
        FakeRunner.prototype.send.apply(t.runner, args);
      });
    });
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await waitFor(() => t.said().at(-1) === "message 27" && t.statusOf(t.b) === "idle", "the backlog", 20_000);
    await settle();
    // In order, a turn each, with nothing sent besides. No turn is asked to end for what was behind it already.
    expect(t.inputs().slice(before).map((i) => i.text)).toEqual(backlog);
    expect(notes).toEqual(backlog.flatMap(() => [undefined, undefined]));
    expect(t.inputs().slice(before).map((i) => !!i.preferences?.includes(CONTINUE_NOTE))).toEqual(backlog.map((_, i) => i === 26));
    expect(t.store.getValue("deferredWork")).toEqual({});
  });

  it.each(providers)("goes through all the steps of a request to ship with messages behind it, but doesn't wait for a slot (%s)", async (provider) => {
    const t = await setUp(provider);
    for (const text of ["ship it", "second", "third", "fourth"]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    for (let step = 0; step < 5; step++) expect(t.note()).toBeUndefined();
    const [, second] = queued(t);
    t.backend.updateQueuedMessage(second.id, { editor: "w", text: "third, edited" });
    expect(t.note()).toBeUndefined();
    // A wait still ends for what was behind it. The agent is told with the answer.
    const answer = t.ask(t.b);
    await waitFor(() => t.waits(t.b), "the call");
    // After the 30 seconds that a request made with a message waiting lasts.
    t.backend.slots["waiting"][0].answer!(false);
    expect((await answer).note).toBe(slotYieldNote(false));
    expect(t.note()).toBeUndefined();
    // So does one for CI, if it isn't in a sub-agent.
    if (provider === "claude") {
      const move = vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(true);
      t.tool("watch", "gh pr checks 781 --watch");
      t.started("watch");
      expect(move.mock.calls).toEqual([["watch"]]);
      expect(t.hooks.note!(undefined, { id: "watch", background: true, ms: 9000 })).toContain("First do what this turn's own message asks");
    }
    expect(queued(t).map((m) => m.text)).toEqual(["second", "third, edited", "fourth"]);
    next();
    await waitFor(() => t.said().at(-1) === "fourth" && t.statusOf(t.b) === "idle", "the rest");
    expect(t.said().slice(-4)).toEqual(["ship it", "second", "third, edited", "fourth"]);
  });

  it("is one the session starts by itself, with messages waiting already", async () => {
    const t = await setUp();
    t.backend.pauseForUser(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    t.backend["deliverMessage"](t.b, "older", { unsnooze: false, note: true });
    t.backend["noticeOwnTurn"](t.b);
    t.backend.resumeQueue(t.b);
    expect(queued(t)).toHaveLength(1);
    expect(t.backend["messageWaits"](t.b)).toBe(true);
    expect(t.note()).toBeUndefined();
  });

  it("is told once of one that arrives while others wait behind it", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second", "third"]) t.backend.sendUserMessage(t.b, text);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it", "the request");
    expect(t.note()).toBeUndefined();
    t.backend.sendUserMessage(t.b, "fourth");
    expect(t.note()).toContain("First do what this turn's own message asks");
    expect(t.note()).toBeUndefined();
    next();
    await waitFor(() => t.said().at(-1) === "fourth" && t.statusOf(t.b) === "idle", "the rest");
    expect(t.said().slice(-4)).toEqual(["ship it", "second", "third", "fourth"]);
  });
});

describe("a command that waits for CI", () => {
  it.each([
    "gh pr checks 781 --watch", "gh pr checks --watch --interval 30 781 -R octo/demo", "gh run watch 123 --exit-status",
    "cd /work/tree && gh pr checks 781 --watch 2>&1 | tail -20", "gh pr checks 781 --watch | tail -n 5", "gh pr checks 781 --watch || true",
  ])("is one: %s", (command) => expect(waitsForCi(command)).toBe(true));
  it.each([
    "gh pr checks 781", "gh pr checks 781 --watch && gh pr merge 781", "gh pr checks 781 --watch; pnpm test", "gh pr checks 781; echo --watch",
    "gh run watch 123 $(rm -rf x)", "gh run watch 123 `x`", "gh run watch 1\nrm x", "gh pr merge 781 --watch", "pnpm test --watch", "sleep 600", "echo gh run watch", undefined,
  ])("isn't one: %s", (command) => expect(waitsForCi(command)).toBe(false));

  it("goes on in the background once a message waits, whichever comes first", async () => {
    const t = await setUp();
    const move = vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(false).mockRejectedValueOnce(new Error("gone"));
    const stop = vi.spyOn(t.runner, "interrupt");
    const stopTask = vi.spyOn(t.runner, "stopTask");
    t.tool("watch", "gh pr checks 781 --watch");
    t.tool("build", "pnpm run build");
    t.started("watch");
    t.started("build");
    expect(move).not.toHaveBeenCalled();
    // Claude Code hasn't got to it yet the first time.
    t.backend.sendUserMessage(t.b, "ship it");
    expect(move.mock.calls).toEqual([["watch"]]);
    await settle();
    move.mockResolvedValue(true);
    t.backend.sendUserMessage(t.b, "and this");
    expect(move.mock.calls).toEqual([["watch"], ["watch"]]);
    await settle();
    // Claude Code tells the agent that the user did it.
    const moved = t.hooks.note!(undefined, { id: "watch", background: true, ms: 9000 })!;
    expect(moved.startsWith(CI_MOVED_NOTE)).toBe(true);
    expect(moved).toContain("A message is waiting for this turn to end.");
    feedSdk(t.backend, t.b, { type: "user", uuid: "r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "watch", content: "" }] } });
    expect(t.note()).toBeUndefined();
    // Started although a message waits: moved as soon as Claude Code can.
    t.tool("again", "gh run watch 5");
    expect(move).toHaveBeenCalledTimes(2);
    t.started("again");
    expect(move.mock.calls.at(-1)).toEqual(["again"]);
    expect(stop).not.toHaveBeenCalled();
    expect(stopTask).not.toHaveBeenCalled();
    expect(queued(t).map((m) => m.text)).toEqual(["ship it", "and this"]);
    t.end();
  });

  it("stays put while the queue is paused, or if a sub-agent runs it", async () => {
    const t = await setUp();
    const move = vi.spyOn(t.runner, "backgroundTask");
    t.tool("sub", "gh run watch 5", "toolu_agent");
    t.tool("watch", "gh run watch 5");
    t.started("sub");
    t.started("watch");
    t.backend.pauseForUser(t.b);
    t.backend["deliverMessage"](t.b, "news", { unsnooze: false, note: true });
    expect(move).not.toHaveBeenCalled();
    t.backend.resumeQueue(t.b);
    expect(move.mock.calls).toEqual([["watch"]]);
    t.end();
    await t.idle();
  });

  it("isn't said to have a message waiting that's gone by the time it returns", async () => {
    const t = await setUp();
    vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(true);
    t.tool("watch", "gh pr checks 781 --watch");
    t.started("watch");
    t.backend.sendUserMessage(t.b, "never mind");
    t.backend.removeQueuedMessage(queued(t)[0].id);
    expect(t.hooks.note!(undefined, { id: "watch", background: true, ms: 9000 })).toBe(CI_MOVED_NOTE);
    // One the agent put in the background itself isn't moved, nor said to be.
    t.tool("own", "gh run watch 5");
    t.started("own", true);
    t.backend.sendUserMessage(t.b, "next");
    expect(vi.mocked(t.runner.backgroundTask).mock.calls).toEqual([["watch"]]);
    expect(t.hooks.note!(undefined, { id: "own", background: true, ms: 50 })).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
  });

  it.each(providers)("lets the news of CI and a request to ship go in order once the turn ends (%s)", async (provider) => {
    const t = await setUp(provider);
    // Codex hears of it while the command runs.
    const checkNotes = vi.fn();
    Object.assign(t.runner, { checkNotes });
    const move = vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(provider === "claude");
    if (provider === "claude") {
      t.tool("watch", "gh pr checks 781 --watch");
      t.started("watch");
    }
    t.backend["watchDelivery"].deliverWatchNews(t.b, ["checks passed"]);
    expect(checkNotes).toHaveBeenCalledTimes(1);
    t.backend.sendUserMessage(t.b, "ship it");
    expect(move.mock.calls).toEqual(provider === "claude" ? [["watch"]] : []);
    expect(t.hooks.note!(undefined, { id: "watch", background: provider === "claude", ms: 9000 })).toContain("A message is waiting");
    t.end();
    await waitFor(() => t.said().at(-1) === "ship it" && t.statusOf(t.b) === "idle", "both messages");
    expect(t.said().slice(-2)).toEqual([expect.stringContaining("checks passed"), "ship it"]);
    expect(t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE))).toHaveLength(1);
  });
});
