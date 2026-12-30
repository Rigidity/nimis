import { describe, expect, it, onTestFinished, vi } from "vitest";
import { holdNextTurn, makeBackend, makeProject, waitFor } from "../test/helpers";
import { FakeRunner, resetFakeUsage } from "../sandbox/fakeRunner";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp } from "./mcp";
import { SLOT_WAIT_MS } from "./slots";
import { FakeCodexServer } from "./codex/fakeServer";
import { CodexRunner } from "./codex/runner";
import type { AgentInput, RunnerHooks } from "./runner";
import { CI_MOVED_NOTE, CONTINUE_NOTE, slotYieldNote, waitsForCi, YIELD_NOTE } from "./turnYields";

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
  const tool = (id: string, command: string, parent: string | null = null, name = "Bash") =>
    feedSdk(t.backend, b, { type: "assistant", uuid: `${id}-u`, session_id: "s", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input: { command } }] } });
  const system = (message: Record<string, unknown>) => feedSdk(t.backend, b, { type: "system", uuid: crypto.randomUUID(), session_id: "s", ...message });
  const started = (id: string, background = false) =>
    system({ subtype: "task_started", task_id: `task_${id}`, tool_use_id: id, description: "Watch", task_type: "local_bash", is_backgrounded: background });
  return { ...t, started, a, b, runner, hooks, ask, held, begin, end, idle, waiting, waits, wait, said, sent, inputs, tool, system, thread, note: () => hooks.note!() };
}

const queued = (t: { backend: { getQueue(id: string): { items: { id: string; text: string }[] } }; b: string }) => t.backend.getQueue(t.b).items;
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("a wait for a build slot", () => {
  it("ends for CI news and the user's messages, which go in order, and keeps its place", async () => {
    const t = await setUp();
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
    t.tool("toolu_ask", "", "toolu_agent", "mcp__nimis__request_slot");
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

  it("of a background sub-agent goes on for a message from before the turn, which stays no news", async () => {
    const t = await setUp();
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
    expect(t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text)).toEqual(["ship it"]);
  });

  it("is no news again after a restart, which the resumed turn's backlog survives in order", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    const { send } = FakeRunner.prototype;
    const texts: string[] = [];
    const sent = vi.spyOn(FakeRunner.prototype, "send").mockImplementation(function (this: FakeRunner, ...args) {
      texts.push(args[0].text + (args[0].preferences?.includes(CONTINUE_NOTE) ? " (reminded)" : ""));
      expect((this as unknown as { hooks: RunnerHooks }).hooks.note!()).toBeUndefined();
      send.apply(this, args);
    });
    onTestFinished(() => sent.mockRestore());
    await again.backend.resumeInterrupted();
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the queue");
    // What the reminder was for is part of the resumed turn.
    expect(texts).toEqual([expect.any(String), "ship it", "second"]);
  });
});

describe("the reminder of what the turn left", () => {
  const withNote = (inputs: AgentInput[]) => inputs.filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text);
  const reminded = (t: Awaited<ReturnType<typeof setUp>>) => withNote(t.inputs());
  /** The agent was told, and its turn ended with the message still there, as the user holds the queue. */
  const heldBack = async (...texts: string[]) => {
    const t = await setUp();
    for (const text of texts) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.pauseForUser(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    return t;
  };

  it("goes with the last message that waits, once, and not with what the user says meanwhile", async () => {
    const t = await heldBack("ship it", "second");
    t.backend.sendUserMessage(t.b, "What did you change?");
    await waitFor(() => t.said().at(-1) === "What did you change?" && t.statusOf(t.b) === "idle", "the question");
    expect(reminded(t)).toEqual([]);
    t.backend.resumeQueue(t.b);
    await t.idle();
    expect(reminded(t)).toEqual(["second"]);
    t.backend.sendUserMessage(t.b, "later");
    await t.idle();
    expect(reminded(t)).toEqual(["second"]);
  });

  it("never starts a turn, and is gone once the message it was to go with is withdrawn", async () => {
    const t = await heldBack("ship it");
    const turns = t.inputs().length;
    t.backend.removeQueuedMessage(queued(t)[0].id);
    t.backend.resumeQueue(t.b);
    await settle();
    expect(t.inputs()).toHaveLength(turns);
    t.backend.sendUserMessage(t.b, "something else");
    t.backend.sendUserMessage(t.b, "and more");
    await t.idle();
    expect(reminded(t)).toEqual([]);
  });

  it.each(["user", "agent"])("doesn't go with a message queued after the %s withdrew the last one", async (who) => {
    const t = await setUp();
    t.backend.sendMessage(t.b, "ship it", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    t.backend.pauseForUser(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    const [{ id: messageId }] = queued(t);
    if (who === "user") t.backend.removeQueuedMessage(messageId);
    else {
      const { revision } = t.backend.inspectQueue(t.b, 1, 0);
      await nimisMcp(t.backend, t.a).call("remove_queued", { threadId: t.b, messageId, revision });
    }
    expect(queued(t)).toEqual([]);
    t.backend.sendMessage(t.b, "something else", t.a);
    expect(queued(t)).toHaveLength(1);
    t.backend.resumeQueue(t.b);
    await t.idle();
    expect(t.said().at(-1)).toContain("something else");
    expect(reminded(t)).toEqual([]);
  });

  it("isn't given if the user's stop lands as the turn ends well", async () => {
    const t = await setUp();
    vi.spyOn(t.runner, "interrupt").mockResolvedValue(undefined as never);
    t.backend.sendUserMessage(t.b, "next");
    expect(t.note()).toBe(YIELD_NOTE);
    const stop = t.backend.interruptThread(t.b);
    t.end();
    await stop;
    await t.idle();
    expect(t.said().at(-1)).toBe("next");
    expect(reminded(t)).toEqual([]);
  });

  it.each(["Stop.", "Stop. Don't do anything else.", "Never mind", "/clear"])("isn't given once the user says %s, whichever turn that's in and whatever comes after", async (text) => {
    // In the queue.
    let t = await setUp();
    for (const m of [text, "second"]) t.backend.sendUserMessage(t.b, m);
    expect(t.note()).toBe(YIELD_NOTE);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1) === text, "the stop");
    // Its own turn is asked to end too.
    t.backend.sendMessage(t.b, "news", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    next();
    await t.idle();
    expect(reminded(t)).toEqual([]);
    // As the last one.
    t = await setUp();
    t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(reminded(t)).toEqual([]);
  });

  it("isn't given once the user adds a stop to the turn, and thanks or asks something after it", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.b, "news", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    for (const text of ["Stop.", "What did you change so far?"]) {
      t.backend.sendUserMessage(t.b, text);
      await t.backend.sendQueuedMessage(queued(t).at(-1)!.id, "steer");
    }
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(t.said().at(-1)).toContain("news");
    expect(reminded(t)).toEqual([]);
  });

  it("isn't given for a stop that a restart has the turn resumed with", async () => {
    const t = await setUp();
    await t.backend.shutdown();
    const again = await makeBackend(t.dir);
    onTestFinished(() => again.backend.shutdown());
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const { send } = FakeRunner.prototype;
    const sent = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(function (this: FakeRunner, ...args) { void gate.then(() => send.apply(this, args)); });
    onTestFinished(() => sent.mockRestore());
    again.backend.sendUserMessage(t.b, "Stop.");
    await again.backend.resumeInterrupted();
    again.backend.sendMessage(t.b, "news", t.a);
    expect((again.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks.note!()).toBe(YIELD_NOTE);
    go();
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the news");
    expect(sent.mock.calls.filter(([input]) => input.preferences?.includes(CONTINUE_NOTE))).toEqual([]);
  });

  it.each(["the user stops the thread", "an agent stops the thread", "a linked desktop stops it", "the thread is rolled back"])("isn't given once %s", async (how) => {
    const t = await heldBack("ship it");
    // A stop can end the session, so another takes the message.
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => sent.mockRestore());
    if (how.startsWith("the user")) await t.backend.interruptThread(t.b).catch(() => {});
    else if (how.startsWith("an agent")) t.backend.interruptIdle(t.b, false);
    else if (how.startsWith("a linked")) await t.backend.stopDesktopWorker(t.b);
    else t.backend["rollbackHost"]().published(t.b, t.store.appendEvent(t.b, { kind: "error", text: "rolled back" }), "why", t.store.lastEventSequence(t.b));
    t.backend.resumeQueue(t.b);
    await t.idle();
    const inputs = [...t.inputs(), ...sent.mock.calls.map(([input]) => input)];
    expect(inputs.at(-1)!.text).toBe("ship it");
    expect(withNote(inputs)).toEqual([]);
  });

  it.each(["fails", "is stopped to send a message now", "ends well as it's stopped to send one now"])("isn't given for a turn that %s", async (how) => {
    const t = await setUp();
    t.end();
    await t.idle();
    const end = t.begin(how === "fails" ? "please fail" : "slow");
    for (const text of ["next", "last"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    if (how.startsWith("ends well")) {
      vi.spyOn(t.runner, "interrupt").mockResolvedValue(undefined as never);
      await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    }
    end();
    if (how.startsWith("ends well")) {
      // It's on its way already.
    } else if (how === "fails") {
      await waitFor(() => t.statusOf(t.b) === "error", "the failure");
      t.backend.resumeQueue(t.b);
    } else {
      await waitFor(() => !!t.runner["cancelTurn"], "the turn to run");
      await t.backend.sendQueuedMessage(queued(t)[0].id, "now");
    }
    await t.idle();
    expect(t.said().slice(-2)).toEqual(["next", "last"]);
    expect(reminded(t)).toEqual([]);
  });

  it("leaves the user's commands alone", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "/review");
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
    expect(t.inputs().at(-1)).toMatchObject({ text: "/review" });
    expect(t.inputs().at(-1)!.preferences).toBeUndefined();
    // Nor does it come later, with a message that another turn wasn't told of.
    const end = t.begin();
    t.backend.sendMessage(t.b, "news", t.a);
    end();
    await t.idle();
    expect(reminded(t)).toEqual([]);
  });

  it("keeps the user's own work from an assistant when another agent's message comes with it", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.b, "a message", t.a);
    expect(t.note()).toBe(YIELD_NOTE);
    const next = holdNextTurn(t.runner);
    t.end();
    await waitFor(() => t.said().at(-1)!.includes("a message"), "the message");
    expect(reminded(t)).toEqual([expect.stringContaining("a message")]);
    expect(t.backend["directTurn"](t.b)).toBe(true);
    next();
    await t.idle();
    // One without it is the agent's again.
    t.backend.sendMessage(t.b, "another", t.a);
    expect(t.backend["directTurn"](t.b)).toBe(false);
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
    expect(start.includes("go on with the work that turn left")).toBe(turn === 5);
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
  const stopped = vi.spyOn(t.backend as unknown as { halted(): string | null }, "halted").mockReturnValue("At its usage limit.");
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

  it("is an attempt at a conflict, which would count as given up", async () => {
    const t = await setUp();
    const attempting = vi.spyOn(t.backend["conflicts"], "attempting").mockReturnValue(true);
    t.backend.sendUserMessage(t.b, "next");
    expect(t.note()).toBeUndefined();
    attempting.mockRestore();
    expect(t.note()).toBe(YIELD_NOTE);
    t.end();
    await t.idle();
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

  it("works through a backlog that was there as it began, a turn for each message, before it goes back", async () => {
    const t = await setUp();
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

  it("still has the agent reminded of the rest if one joined the turn after it was told", async () => {
    const t = await setUp();
    for (const text of ["ship it", "thanks"]) t.backend.sendUserMessage(t.b, text);
    expect(t.note()).toBe(YIELD_NOTE);
    await t.backend.sendQueuedMessage(queued(t)[1].id, "steer");
    t.end();
    await t.idle();
    expect(t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text)).toEqual(["ship it"]);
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

  it("is one for a message that was steered in too late, with others waiting already", async () => {
    const t = await setUp();
    for (const text of ["ship it", "second"]) t.backend.sendUserMessage(t.b, text);
    await t.backend.sendQueuedMessage(queued(t)[0].id, "steer");
    const [first] = t.backend["pending"].get(t.b)!;
    t.backend["onRecord"](t.b, { kind: "turn-end", ok: true, answers: [first.uuid], sessionCostUsd: null } as never);
    expect(t.backend["pending"].get(t.b)).toHaveLength(1);
    expect(queued(t).map((m) => m.text)).toEqual(["second"]);
    expect(t.note()).toBeUndefined();
    t.end();
    await t.idle();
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

  it("goes on in the background for a message that joined the turn, until the agent has read it", async () => {
    const t = await setUp();
    const move = vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(true);
    const say = (text: string) => t.backend.sendUserMessage(t.b, text, undefined, false, undefined, true);
    const result = (id: string) => feedSdk(t.backend, t.b, { type: "user", uuid: id + "-r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: id, content: "" }] } });
    t.tool("watch", "gh pr checks 781 --watch");
    t.started("watch");
    say("use tabs");
    expect([move.mock.calls, queued(t)]).toEqual([[["watch"]], []]);
    expect(t.hooks.note!(undefined, { id: "watch", background: true, ms: 9000 })).toBe(CI_MOVED_NOTE);
    result("watch");
    t.tool("next", "gh run watch 5");
    t.started("next");
    expect(move).toHaveBeenCalledTimes(1);
    result("next");
    // Sent just before the command began. What a sub-agent gets back isn't a step of the main agent's.
    say("and spaces");
    feedSdk(t.backend, t.b, { type: "user", uuid: "sub-r", session_id: "s", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "tool_result", tool_use_id: "sub", content: "" }] } });
    t.tool("last", "gh run watch 6");
    t.started("last");
    expect(move.mock.calls.at(-1)).toEqual(["last"]);
    result("last");
    // Claude Code reads it only once every call of the step has returned.
    t.tool("push", "git push");
    t.tool("after", "gh run watch 8");
    say("and lint");
    result("push");
    t.started("after");
    expect(move.mock.calls.at(-1)).toEqual(["after"]);
    result("after");
    // An attempt at a conflict that ends early counts as given up.
    const attempting = vi.spyOn(t.backend["conflicts"], "attempting").mockReturnValue(true);
    t.tool("attempt", "gh run watch 7");
    t.started("attempt");
    say("one more thing");
    expect(move).toHaveBeenCalledTimes(3);
    attempting.mockRestore();
    // Nor does an automatic follow-up on a PR end early for one.
    const following = vi.spyOn(t.backend["followUps"], "get").mockReturnValue({ automatic: true } as never);
    say("and another");
    expect(move).toHaveBeenCalledTimes(3);
    following.mockRestore();
    // The next turn has read it.
    feedSdk(t.backend, t.b, { type: "result", subtype: "success", is_error: false });
    expect(t.backend["yields"].unreadSteer(t.b)).toBe(false);
    t.end();
  });

  it("stays put while the queue is paused, or if a sub-agent runs it", async () => {
    const t = await setUp();
    const move = vi.spyOn(t.runner, "backgroundTask");
    t.started("toolu_agent");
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