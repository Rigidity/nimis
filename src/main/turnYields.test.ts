import { describe, expect, it, onTestFinished, vi } from "vitest";
import { holdNextTurn, makeBackend, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp } from "./mcp";
import type { AgentInput, RunnerHooks } from "./runner";
import { CI_MOVED_NOTE, CONTINUE_NOTE, SLOT_YIELD_OR_RUN, slotYieldNote, waitsForCi, WITHDRAWN_NOTE, YIELD_NOTE } from "./turnYields";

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
  /** A call in `id` that waits for as long as it takes, as the second one does. */
  const wait = async (id = b, toolUseId?: string) => {
    const first = ask(id, toolUseId);
    await waitFor(() => t.backend.slots.waits(id), "the first call");
    t.backend.slots["waiting"].find((w) => w.threadId === id)!.answer!(false);
    const { slotId } = await first;
    const answer = ask(id, toolUseId);
    await waitFor(() => t.backend.slots.waits(id), "the second call");
    return { slotId, answer };
  };
  const said = (from = 0) => t.backend.getEvents(b).slice(from).flatMap(({ event }) => event.kind === "user" ? [event.text] : []);
  const sent = vi.spyOn(runner, "send");
  const inputs = () => sent.mock.calls.map(([input]) => input as AgentInput);
  const tool = (id: string, command: string, parent: string | null = null) =>
    feedSdk(t.backend, b, { type: "assistant", uuid: `${id}-u`, session_id: "s", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name: parent ? "mcp__nimis__request_slot" : "Bash", input: { command } }] } });
  const system = (message: Record<string, unknown>) => feedSdk(t.backend, b, { type: "system", uuid: crypto.randomUUID(), session_id: "s", ...message });
  return { ...t, a, b, runner, hooks, ask, held, begin, end, idle, waiting, wait, said, sent, inputs, tool, system, thread, note: () => hooks.note!() };
}

const queued = (t: { backend: { getQueue(id: string): { items: { id: string; text: string }[] } }; b: string }) => t.backend.getQueue(t.b).items;
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("a wait for a build slot", () => {
  it.each(providers)("ends for CI news and the user's messages, which go in order, and keeps its place (%s)", async (provider) => {
    const t = await setUp(provider);
    const { slotId, answer } = await t.wait();
    const c = await t.thread("three");
    void t.ask(c).catch(() => {});
    await waitFor(() => t.backend.slots.waits(c), "a later request");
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
    expect(news.preferences).toMatch(new RegExp(`^${CONTINUE_NOTE.slice(0, 40)}`));
    expect(t.waiting().map((w) => [w.slotId, w.threadId])).toEqual([[slotId, t.b], [expect.any(String), c]]);
    // Its place holds nobody up: it isn't asking, so the later request goes first.
    t.backend.slots.release(t.a, t.held.slotId);
    expect(t.backend.slots.state().held.map((h) => h.threadId)).toEqual([c]);
    // Work it put off goes on from the same place.
    const again = t.ask(t.b);
    await waitFor(() => t.backend.slots.waits(t.b), "the request made again");
    expect(t.waiting().map((w) => w.slotId)).toEqual([slotId]);
    t.backend.slots.interrupt(t.b);
    expect((await again).slotId).toBe(slotId);
    next();
    await t.idle();
    expect(t.said().slice(-2)).toEqual([expect.stringContaining("SECRET checks passed"), "SECRET ship it"]);
    // Done, without having asked again.
    expect(t.waiting()).toEqual([]);
  });

  it("is brief when it starts with a message waiting, and a free slot is still given", async () => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "later");
    const answer = t.ask(t.b);
    await waitFor(() => t.backend.slots.waits(t.b), "the call");
    const waiter = t.backend.slots["waiting"][0];
    waiter.answer!(false);
    expect((await answer).note).toBe(slotYieldNote(false));
    // The next is brief too, however often it asks.
    expect(waiter.brief).toBe(true);
    t.backend.slots.release(t.a, t.held.slotId);
    const granted = await t.ask(t.b);
    expect(granted.granted).toBeUndefined();
    expect(granted.note).toMatch(/^Run the command now/);
    expect(granted.note.endsWith(SLOT_YIELD_OR_RUN)).toBe(true);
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
      const again = t.ask(t.b);
      await waitFor(() => t.backend.slots.waits(t.b), "the call");
      t.backend["yieldTurn"](t.b);
      await settle();
      expect(t.backend.slots.waits(t.b)).toBe(true);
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
    t.end();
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
    expect(t.said()).not.toContain(WITHDRAWN_NOTE);
  });
});

describe("the notice that a message waits", () => {
  it("comes once for each message, at the main agent's next step, and says nothing about them", async () => {
    const t = await setUp();
    expect(t.note()).toBeUndefined();
    t.backend.sendUserMessage(t.b, "SECRET one");
    expect(t.hooks.note!("sub-agent")).toBeUndefined();
    expect(t.note()).toBe(YIELD_NOTE);
    expect(t.note()).toBeUndefined();
    t.backend.sendUserMessage(t.b, "SECRET two");
    expect(t.note()).toBe(YIELD_NOTE);
    expect(t.note()).toBeUndefined();
    // Edits and moves change nothing about that.
    const [one, two] = queued(t).map((m) => m.id);
    t.backend.updateQueuedMessage(one, { editor: "w", text: "SECRET one, edited" });
    t.backend.reorderQueue(t.b, [two, one]);
    expect(t.note()).toBeUndefined();
    t.end();
    await t.idle();
    expect(t.said().slice(-2)).toEqual(["SECRET two", "SECRET one, edited"]);
    expect(t.inputs().filter((i) => i.preferences?.includes(CONTINUE_NOTE)).map((i) => i.text)).toEqual(["SECRET two"]);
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
    await waitFor(() => t.said().at(-1) === WITHDRAWN_NOTE, "the go-ahead");
    expect(t.waiting().map((w) => w.slotId)).toEqual([slotId]);
    next();
    await t.idle();
    expect(t.said().filter((text) => text === WITHDRAWN_NOTE)).toHaveLength(1);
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
    expect(t.said()).not.toContain(WITHDRAWN_NOTE);
    t.backend.removeQueuedMessage(id);
    await waitFor(() => t.said().at(-1) === WITHDRAWN_NOTE, "the go-ahead");
    await t.idle();
  });

  it.each(["stopped", "steered", "settled", "never told"] as const)("starts nothing by itself afterwards (%s)", async (how) => {
    const t = await setUp();
    t.backend.sendUserMessage(t.b, "wait");
    const [{ id }] = queued(t);
    if (how !== "never told") expect(t.note()).toBe(YIELD_NOTE);
    if (how === "steered") await t.backend.sendQueuedMessage(id, "steer");
    else t.backend.removeQueuedMessage(id);
    if (how === "stopped") await t.backend.interruptThread(t.b);
    if (how === "settled") await t.backend.settleThread(t.b);
    t.end();
    await waitFor(() => t.statusOf(t.b) === "idle", "the turn's end");
    await settle();
    expect(t.said()).not.toContain(WITHDRAWN_NOTE);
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
    again.backend.resumeQueue(t.b);
    await waitFor(() => !again.backend.getQueue(t.b).items.length && again.statusOf(t.b) === "idle", "the message");
    const { hooks } = again.runners.at(-1) as unknown as { hooks: RunnerHooks };
    expect(again.store.getValue("deferredWork")).toEqual([]);
    expect(hooks.note!()).toBeUndefined();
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
    const move = vi.spyOn(t.runner, "backgroundTask").mockResolvedValue(false);
    const stop = vi.spyOn(t.runner, "interrupt");
    const stopTask = vi.spyOn(t.runner, "stopTask");
    const started = (id: string) => t.system({ subtype: "task_started", task_id: `task_${id}`, tool_use_id: id, description: "Watch", task_type: "local_bash", is_backgrounded: false });
    t.tool("watch", "gh pr checks 781 --watch");
    t.tool("build", "pnpm run build");
    started("watch");
    started("build");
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
    expect(t.hooks.note!(undefined, { id: "watch", background: true, ms: 9000 })).toBe(CI_MOVED_NOTE);
    feedSdk(t.backend, t.b, { type: "user", uuid: "r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "watch", content: "" }] } });
    expect(t.note()).toBeUndefined();
    // Started although a message waits: moved as soon as Claude Code can.
    t.tool("again", "gh run watch 5");
    expect(move).toHaveBeenCalledTimes(2);
    started("again");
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
    t.backend.pauseForUser(t.b);
    t.backend["deliverMessage"](t.b, "news", { unsnooze: false, note: true });
    expect(move).not.toHaveBeenCalled();
    t.backend.resumeQueue(t.b);
    expect(move.mock.calls).toEqual([["watch"]]);
    t.end();
    await t.idle();
  });
});
