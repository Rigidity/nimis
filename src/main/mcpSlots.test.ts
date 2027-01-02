import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BackendOptions } from "./backend";
import type { AgentEvent, RunnerHooks } from "./runner";
import { claudeEvents } from "./claude/events";
import { CodexEvents } from "./codex/events";
import { makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp, type NimisToolName } from "./mcp";
import { slotGrantedNote } from "./mcpSlots";
import { type ReturnedCall, SLOT_RUN_MS } from "./slotRuns";
import { SLOT_WAIT_MS } from "./slots";

async function setUp(backend: BackendOptions = {}) {
  const t = await makeProject({ backend });
  const thread = async (prompt: string, parent?: string, provider?: "codex") => {
    const created = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", ...(provider && { provider }) }, parent);
    await waitFor(() => t.statusOf(created.id) === "idle", "the first turn");
    return created.id;
  };
  const tools = (id: string) => nimisMcp(t.backend, id);
  const names = (id: string) => tools(id).server().tools.map((tool) => tool.name);
  const call = async (id: string, name: NimisToolName, input: Record<string, unknown> = {}) => {
    const result = await tools(id).call(name, input);
    if (result.isError) throw new Error(result.content[0].text);
    return result.content[0].text;
  };
  /** Sends a thread's session a system message as if Claude Code had (its runner is the `index`th made). */
  const system = (index: number, m: Record<string, unknown>) => {
    const { hooks } = t.runners[index] as unknown as { hooks: RunnerHooks };
    for (const event of claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", type: "system", ...m })) hooks.onEvent(event);
  };
  const taskStarted = (index: number, id: string, more: Record<string, unknown> = {}) =>
    system(index, { subtype: "task_started", task_id: id, tool_use_id: `toolu_${id}`, description: id, task_type: "local_bash", is_backgrounded: true, ...more });
  const taskEnded = (index: number, id: string) => {
    system(index, { subtype: "task_updated", task_id: id, patch: { status: "completed", end_time: Date.now() } });
    system(index, { subtype: "task_notification", task_id: id, tool_use_id: `toolu_${id}`, status: "completed", output_file: "", summary: "done" });
  };
  /** Ends the thread's current turn as its session would. */
  const turnEnds = (id: string) =>
    feedSdk(t.backend, id, { uuid: crypto.randomUUID(), session_id: "s", type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
  const held = () => t.backend.slots.state().held.map((h) => h.threadId);
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { ...t, thread, names, call, tools, taskStarted, taskEnded, turnEnds, held, settle };
}

describe("build slot tools", () => {
  it("are offered only once the user turns slots on", async () => {
    const t = await setUp();
    const a = await t.thread("one");
    expect(t.names(a)).not.toContain("request_slot");
    await expect(t.call(a, "request_slot", { label: "npm test" })).rejects.toThrow(/off/);

    await expect(t.backend.updateSettings({ buildSlots: 0 })).rejects.toThrow(/whole number/);
    await expect(t.backend.updateSettings({ buildSlots: 1.5 })).rejects.toThrow(/whole number/);
    await expect(t.backend.updateSettings({ buildSlots: 9 })).rejects.toThrow(/whole number/);
    await t.backend.updateSettings({ buildSlots: 2 });
    expect(t.names(a)).toEqual(expect.arrayContaining(["request_slot", "release_slot", "list_slots"]));
    expect(t.names(a)).toContain("prioritize_slot");
    await expect(t.call(a, "prioritize_slot", { slotId: "x" })).rejects.toThrow(/No request/);
    expect(JSON.parse(await t.call(a, "request_slot", { label: "npm test" })).slotId).toBeTruthy();
  });

  it("queue threads, show why they wait, and free slots on release and when a turn ends", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    const child = await t.thread("three", a);

    const { slotId } = JSON.parse(await t.call(a, "request_slot", { label: "npm run build", resource: "port 5173" }));
    let bGot: string | undefined;
    void t.call(b, "request_slot", { label: "npm test" }).then((text) => (bGot = JSON.parse(text).slotId));
    void t.call(child, "request_slot", { label: "cargo test" });
    await waitFor(() => t.backend.slots.state().waiting.length === 2, "both requests to wait");

    const state = JSON.parse(await t.call(b, "list_slots"));
    expect(state.held).toEqual([expect.objectContaining({ slotId, threadId: a, label: "npm run build", resource: "port 5173", interactive: true })]);
    // a got it outside a turn here; mid-turn holders aren't marked (see the background-task test).
    expect(state.held[0].keptAfterTurn).toBe(true);
    expect(state.waiting).toEqual([
      expect.objectContaining({ threadId: b, interactive: true, position: 1, reason: "1 of 1 slot in use" }),
      // Started by another thread, so it waits behind the user's own.
      expect.objectContaining({ threadId: child, interactive: false, position: 2 }),
    ]);

    await expect(t.call(b, "release_slot", { slotId })).rejects.toThrow(/during a turn/);
    expect(await t.call(a, "release_slot", { slotId })).toBe("Released.");
    await waitFor(() => bGot !== undefined, "b's slot");
    expect(t.backend.slots.state().held.map((h) => h.threadId)).toEqual([b]);

    // b never releases it; its next turn ending frees it for the child.
    t.backend.sendMessage(b, "done");
    await waitFor(() => t.backend.slots.state().held.map((h) => h.threadId).join() === child, "the child's slot");
  });

  it("withdraw a waiting request when its thread's session ends", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    await t.call(a, "request_slot", { label: "npm run build" });
    const waiting = t.call(b, "request_slot", { label: "npm test" }).catch((e: Error) => e.message);
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "b to wait");
    await t.backend.settleThread(b);
    expect(await waiting).toMatch(/turn ended/);
    await t.backend.settleThread(a);
    expect(t.backend.slots.state()).toEqual({ limit: 1, held: [], waiting: [] });
  });

  it("keep a slot past the turn for a background task started with it, not for one already running", async () => {
    const t = await setUp({ ownTurnWaitMs: 50 });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    // A dev server, running before the slot.
    t.taskStarted(0, "server");
    t.taskStarted(0, "watcher");
    t.backend.sendMessage(a, "slow");
    await waitFor(() => t.statusOf(a) === "running", "the turn");
    await t.call(a, "request_slot", { label: "npm run build" });
    t.taskStarted(0, "build");
    // Other tasks ending mid-turn leave the slot alone.
    t.taskEnded(0, "watcher");
    await t.settle();
    expect(t.held()).toEqual([a]);
    // A housekeeping task started with the slot doesn't keep it.
    t.taskStarted(0, "monitor", { ambient: true });
    await waitFor(() => t.statusOf(a) === "idle", "the turn's end");
    expect(t.held()).toEqual([a]);
    const listed = JSON.parse(await t.call(a, "list_slots"));
    expect(listed.held[0]).toMatchObject({ threadId: a, keptAfterTurn: true });

    // The build ends while the dev server carries on: the thread is idle, so its tasks changing frees the slot.
    t.taskEnded(0, "build");
    await waitFor(() => t.statusOf(a) === "idle" && t.held().length === 0, "the slot to be freed");

    // A slot taken while only the dev server runs is freed when the turn ends.
    t.backend.sendMessage(a, "slow");
    await waitFor(() => t.statusOf(a) === "running", "the next turn");
    await t.call(a, "request_slot", { label: "npm test" });
    await waitFor(() => t.statusOf(a) === "idle", "the turn's end");
    expect(t.held()).toEqual([]);
  });

  it("free a slot kept for a background build once the wait for its report turn is given up", async () => {
    const t = await setUp({ ownTurnWaitMs: 50 });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    await t.call(a, "request_slot", { label: "npm run build" });
    t.taskStarted(0, "build");
    t.turnEnds(a);
    await t.settle();
    expect(t.held()).toEqual([a]);
    // The build ends; Nimis waits for the session to report it (the thread shows as running), then gives up.
    t.taskEnded(0, "build");
    expect(t.statusOf(a)).toBe("running");
    expect(t.held()).toEqual([a]);
    await waitFor(() => t.statusOf(a) === "idle", "the wait to be given up");
    expect(t.held()).toEqual([]);
  });

  it("withdraw a request still waiting when its turn ends, even while background tasks run", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    await t.call(a, "request_slot", { label: "npm run build" });
    t.backend.sendMessage(b, "slow");
    await waitFor(() => t.statusOf(b) === "running", "b's turn");
    const waiting = t.call(b, "request_slot", { label: "npm test" }).catch((e: Error) => e.message);
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "b to wait");
    t.taskStarted(1, "server");
    await waitFor(() => t.statusOf(b) === "idle", "b's turn to end");
    expect(await waiting).toMatch(/turn ended/);
    expect(t.backend.slots.state().waiting).toEqual([]);
  });

  it("prioritizes a delegated worker answering a user over one answering its parent", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const holder = await t.thread("parent");
    const worker = await t.thread("first", holder);
    const direct = await t.thread("second", holder);
    await t.call(holder, "request_slot", { label: "held" });
    t.backend.sendMessage(worker, "slow", holder);
    t.backend.sendUserMessage(direct, "slow");
    for (const id of [worker, direct]) void t.call(id, "request_slot", { label: "build" }).catch(() => {});
    await waitFor(() => t.backend.slots.state().waiting.length === 2, "queued");
    expect(t.backend.slots.state().waiting.map(s => [s.threadId, s.interactive])).toEqual([[direct, true], [worker, false]]);
    t.backend.shutdown();
  });

  it("rank top-level threads equally and require the user to reorder", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const holder = await t.thread("one");
    const assistant = await t.backend.createAssistant({});
    // Started by another thread, as the assistant's delegated threads are.
    const worker = await t.thread("two", holder);
    const mine = await t.thread("three");

    await t.call(holder, "request_slot", { label: "npm run build" });
    void t.call(assistant.id, "request_slot", { label: "lint" }).catch(() => {});
    void t.call(worker, "request_slot", { label: "cargo test" }).catch(() => {});
    void t.call(mine, "request_slot", { label: "npm test" }).catch(() => {});
    await waitFor(() => t.backend.slots.state().waiting.length === 3, "all three to wait");
    const order = () => t.backend.slots.state().waiting.map((w) => [w.threadId, w.interactive]);
    expect(order()).toEqual([[assistant.id, true], [mine, true], [worker, false]]);

    expect(t.names(assistant.id)).toContain("prioritize_slot");
    const id = (thread: string) => t.backend.slots.state().waiting.find((w) => w.threadId === thread)!.slotId;
    await t.backend.setPermissionMode(holder, "auto");
    t.backend.sendUserMessage(holder, "slow");
    for (const thread of [worker, assistant.id]) {
      const moved = t.call(holder, "prioritize_slot", { slotId: id(thread) });
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
      await moved;
    }
    // The latest moved goes first.
    expect(order().map(([thread]) => thread)).toEqual([assistant.id, worker, mine]);
  });

  it.each([false, true])("keep a slot and a waiting request for a background sub-agent that may have asked (as Codex's, not counted as activity: %s)", async (ambient) => {
    const t = await setUp({ ownTurnWaitMs: 50 });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    t.backend.sendMessage(a, "slow");
    t.backend.sendMessage(b, "slow");
    await waitFor(() => t.statusOf(a) === "running" && t.statusOf(b) === "running", "both turns");
    t.taskStarted(0, "sub-a", { task_type: "local_agent", ambient });
    t.taskStarted(1, "sub-b", { task_type: "local_agent", ambient });
    await t.call(a, "request_slot", { label: "npm test" });
    const waiting = t.call(b, "request_slot", { label: "cargo test" });
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "b to wait");
    await waitFor(() => t.statusOf(a) === "idle" && t.statusOf(b) === "idle", "both turns to end");
    expect(t.held()).toEqual([a]);
    expect(t.backend.slots.state().waiting.map((w) => w.threadId)).toEqual([b]);
    // a's sub-agent finishes (and the session never reports it): its slot goes to b's.
    t.taskEnded(0, "sub-a");
    expect(JSON.parse(await waiting)).toEqual({ slotId: expect.any(String), note: expect.stringMatching(/Run the command now/) });
    expect(t.held()).toEqual([b]);
  });

  it("require direct approval to free another thread's slot", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    const assistant = await t.backend.createAssistant({});
    const { slotId } = JSON.parse(await t.call(a, "request_slot", { label: "npm run build" }));
    await expect(t.call(b, "release_slot", { slotId })).rejects.toThrow(/during a turn/);
    t.backend.sendUserMessage(assistant.id, "slow");
    const release = t.call(assistant.id, "release_slot", { slotId });
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(await release).toBe("Released.");
    expect(t.held()).toEqual([]);
  });

  it("follow the setting as the user changes it", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    const c = await t.thread("three");
    t.backend.sendMessage(a, "slow");
    await waitFor(() => t.statusOf(a) === "running", "a's turn");
    await t.call(a, "request_slot", { label: "npm run build" });
    expect(JSON.parse(await t.call(a, "list_slots")).held[0].keptAfterTurn).toBeUndefined();
    const second = t.call(b, "request_slot", { label: "npm test" });
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "b to wait");
    await t.backend.updateSettings({ buildSlots: 2 });
    expect(JSON.parse(await second)).toEqual({ slotId: expect.any(String), note: expect.stringMatching(/Run the command now/) });
    const third = t.call(c, "request_slot", { label: "cargo test" }).catch((e: Error) => e.message);
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "c to wait");
    await t.backend.updateSettings({ buildSlots: null });
    expect(await third).toMatch(/turned off/);
  });
});

describe("user-requested slot changes", () => {
  it.each([true, false])("releases and prioritizes another thread's slot with explicit request %s or bypass", async userRequested => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    const c = await t.thread("three");
    const caller = await t.thread("four");
    const { slotId } = JSON.parse(await t.call(a, "request_slot", { label: "npm run build" }));
    void t.call(b, "request_slot", { label: "npm test" }).catch(() => {});
    void t.call(c, "request_slot", { label: "cargo test" }).catch(() => {});
    await waitFor(() => t.backend.slots.state().waiting.length === 2, "both requests to wait");
    const waiting = t.backend.slots.state().waiting.find((w) => w.threadId === c)!.slotId;

    if (userRequested) await t.backend.setPermissionMode(caller, "auto");
    t.backend.sendMessage(caller, "slow", a);
    await waitFor(() => t.statusOf(caller) === "running", "the agent-sent turn");
    expect(await t.call(caller, "prioritize_slot", { slotId: waiting, userRequested })).toBe("Moved to the front.");
    expect(t.backend.slots.state().waiting[0].threadId).toBe(c);
    expect(await t.call(caller, "release_slot", { slotId, userRequested })).toBe("Released.");
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    await waitFor(() => t.held().join() === c, "the prioritized request's slot");
  });
});

describe("a thread that carries on while it waits for a slot", () => {
  /** `a` holds the only slot. `b` is in a turn that lasts until the test ends it, and its first call came back without one. */
  async function waiting(provider?: "codex") {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1, ...(provider && { providers: ["claude", "codex"] }) });
    const a = await t.thread("one");
    const b = await t.thread("two", undefined, provider);
    t.runners[1]["timeScale"] = 1000;
    const { slotId } = JSON.parse(await t.call(a, "request_slot", { label: "npm run build" }));
    t.backend.sendMessage(b, "slow");
    await waitFor(() => t.statusOf(b) === "running", "b's turn");
    const ask = async (signal?: AbortSignal) => JSON.parse((await t.tools(b).call("request_slot", { label: "npm test" }, { signal })).content[0].text);
    /** Asks, resolving once that call waits. */
    const wait = async (signal?: AbortSignal) => {
      const answer = ask(signal);
      await waitFor(() => t.backend.slots.has(b), "the call to wait");
      return { answer };
    };
    const first = await wait();
    t.backend.slots.interrupt(b);
    const answer = await first.answer;
    const stop = async () => {
      await t.backend.interruptThread(b);
      await waitFor(() => t.statusOf(b) === "idle", "the stop");
    };
    const free = () => t.call(a, "release_slot", { slotId });
    const waits = () => t.backend.slots.state().waiting.map((w) => w.threadId);
    return { ...t, a, b, answer, ask, wait, stop, free, waits };
  }

  it("is told its position, and to do its other work first", async () => {
    const t = await waiting();
    expect(t.answer).toEqual({
      slotId: expect.any(String), granted: false, position: 1, reason: "1 of 1 slot in use; skipped until the thread asks again",
      note: expect.stringMatching(/^Don't run the command yet.*Do any other work first, then call request_slot again.*Ending your turn gives up your place/),
    });
    expect(t.waits()).toEqual([t.b]);
    const { description } = t.tools(t.b).server().tools.find((tool) => tool.name === "request_slot")!;
    expect(description).toMatch(/Write the code first and ask only when you have a command to run/);
  });

  it("gets its slot when it asks again", async () => {
    const t = await waiting();
    const { answer } = await t.wait();
    await t.free();
    expect(await answer).toEqual({ slotId: t.answer.slotId, note: expect.stringMatching(/Run the command now/) });
    expect(t.held()).toEqual([t.b]);
  });

  it.each([undefined, "codex"] as const)("reads a steered message while its call waits (provider: %s)", async (provider) => {
    const t = await waiting(provider);
    const sent = vi.spyOn(t.runners[1], "send");
    const { answer } = await t.wait();
    t.backend["deliverMessage"](t.b, "change of plan", { fromUser: true, unsnooze: false, steer: true });
    expect(await answer).toMatchObject({ slotId: t.answer.slotId, granted: false, position: 1 });
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("change of plan") }), expect.anything(), "next");
    expect(t.waits()).toEqual([t.b]);
  });

  it("reads a message steered while it did other work, once it asks again", async () => {
    const t = await waiting();
    t.backend["deliverMessage"](t.b, "change of plan", { fromUser: true, unsnooze: false, steer: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = t.ask();
    await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
    vi.useRealTimers();
    expect(await answer).toMatchObject({ slotId: t.answer.slotId, granted: false });
  });

  it("isn't given a slot once its call is cancelled", async () => {
    const t = await waiting();
    const cancel = new AbortController();
    const { answer } = await t.wait(cancel.signal);
    cancel.abort();
    expect(await answer).toMatchObject({ granted: false, position: 1, reason: expect.stringMatching(/skipped until/) });
    expect(await t.call(t.b, "prioritize_slot", { slotId: t.answer.slotId, userRequested: true })).toMatch(/gets a slot when it asks again/);
    await t.free();
    expect(t.held()).toEqual([]);
    expect(t.waits()).toEqual([t.b]);
  });

  it("gives up its place when its session ends", async () => {
    const t = await waiting();
    await t.stop();
    expect(t.waits()).toEqual([t.b]);
    await t.backend.settleThread(t.b);
    expect(t.waits()).toEqual([]);
  });

  it("gives up its place when its turn ends, though no call waits", async () => {
    const t = await waiting();
    const uuids = t.backend.getEvents(t.b).flatMap(({ event }) => (event.kind === "user" ? [event.uuid] : []));
    feedSdk(t.backend, t.b, { uuid: crypto.randomUUID(), session_id: "s", type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0, user_message_uuids: uuids });
    expect(t.statusOf(t.b)).toBe("idle");
    expect(t.waits()).toEqual([]);
  });

  it("keeps its place when its turn is stopped, for the instructions that follow", async () => {
    const t = await waiting();
    const { answer } = await t.wait();
    await t.stop();
    // Its call is over, so it can't be given a slot nobody would use.
    expect(await answer).toMatchObject({ granted: false });
    await t.free();
    expect(t.held()).toEqual([]);
    expect(t.waits()).toEqual([t.b]);
    t.backend.sendMessage(t.b, "slow, but another way");
    await waitFor(() => t.statusOf(t.b) === "running", "the next turn");
    expect(await t.ask()).toEqual({ slotId: t.answer.slotId, note: expect.any(String) });
  });

  it("frees the slot it holds when its turn is stopped", async () => {
    const t = await waiting();
    await t.free();
    await t.ask();
    expect(t.held()).toEqual([t.b]);
    await t.stop();
    expect(t.backend.slots.state()).toEqual({ limit: 1, held: [], waiting: [] });
  });

  it("keeps its place when a queued message is sent now", async () => {
    const t = await waiting();
    const sent = vi.spyOn(t.runners[1], "send");
    t.backend.sendUserMessage(t.b, "slow, but another way");
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.b).items[0].id, "now");
    await waitFor(() => sent.mock.calls.some(([input]) => /another way/.test(input.text)), "the message");
    expect(t.waits()).toEqual([t.b]);
  });
});

describe.each(["claude", "codex"] as const)("a slot's run (%s)", (provider) => {
  /** `a` is in a turn that lasts until the test ends it, and got the only slot; `b` waits for one. */
  async function holding({ before, asker }: { before?: (s: ReturnType<typeof session>) => void; asker?: string } = {}) {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1, providers: ["claude", "codex"] });
    const a = await t.thread("one", undefined, provider === "codex" ? "codex" : undefined);
    const b = await t.thread("two");
    t.runners[0]["timeScale"] = 100_000;
    t.backend.sendMessage(a, "slow");
    await waitFor(() => t.statusOf(a) === "running", "a's turn");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    const told = new Map<string | undefined, string>();
    const s = session(t.backend, a, (command, agent) => {
      const text = hooks.note!(agent, command);
      if (text) told.set(agent, text);
    });
    /** What the main agent, or the sub-agent, is told: with its command's result if its provider could, or else with its next. */
    const note = (agent?: string) => {
      const text = told.get(agent) ?? hooks.note!(agent);
      told.delete(agent);
      return text;
    };
    before?.(s);
    const request = async (agent?: string) => {
      const toolUseId = s.asks(agent);
      return JSON.parse((await t.tools(a).call("request_slot", { label: "npm test" }, { toolUseId })).content[0].text) as { slotId: string; note: string };
    };
    const { slotId } = await request(asker);
    void t.call(b, "request_slot", { label: "cargo test" }).catch(() => {});
    await pass(0);
    return { ...t, ...s, a, b, slotId, request, hooks, note };
  }

  /** What `threadId`'s session reports, through its provider's own conversion. */
  function session(backend: unknown, threadId: string, returned: (command: ReturnedCall, agent?: string) => void) {
    const emit = (events: AgentEvent[]) => {
      for (const event of events) (backend as { onAgentEvent(id: string, event: AgentEvent): void }).onAgentEvent(threadId, event);
    };
    const codex = new CodexEvents("root");
    const claude = (message: Record<string, unknown>) => emit(claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", ...message }));
    const system = (m: Record<string, unknown>) => claude({ type: "system", ...m });
    const parent = (agent?: string) => ({ parent_tool_use_id: agent && `toolu_${agent}` });
    const item = (id: string, status: string, agent?: string) => ({
      threadId: agent ?? "root", item: { type: "commandExecution", id, command: "npm test", status, ...(status !== "inProgress" && { exitCode: 0, aggregatedOutput: "" }) },
    });
    if (provider === "codex") emit(codex.notification("turn/started", { threadId: "root", turn: { id: "turn" } }));
    const started = new Map<string, number>();
    const claudeResult = (id: string, agent?: string, content = "") => claude({ type: "user", ...parent(agent), message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
    let asked = 0;
    return {
      command(id: string, agent?: string) {
        started.set(id, Date.now());
        if (provider === "codex") return emit(codex.notification("item/started", item(id, "inProgress", agent)));
        claude({ type: "assistant", ...parent(agent), message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test" } }] } });
      },
      /** The command ended. Claude Code's hook says so first, with how long it ran: `ms`, or since it was called. */
      result(id: string, agent?: string, ms = Date.now() - started.get(id)!) {
        if (provider === "codex") return emit(codex.notification("item/completed", item(id, "completed", agent)));
        returned({ id, background: false, ms }, agent);
        claudeResult(id, agent);
      },
      /** The command was denied, which Claude Code's hook doesn't tell of. */
      denied: (id: string) => provider === "codex" ? emit(codex.notification("item/completed", item(id, "declined"))) : claudeResult(id),
      /**
       * The command goes on in the background: Claude Code's call returns, after its hook, and Codex's stays
       * open. Codex lists any command still running, as its terminals do (see BackgroundTerminals).
       */
      background(id: string, agent?: string, output = "") {
        if (provider === "codex") return emit([{ type: "record", event: { kind: "task", change: "started", type: "command", taskId: `codex-${id}`, toolId: id, commandCwd: "/", background: true, ambient: false, description: "npm test" } }]);
        system({ subtype: "task_started", task_id: `task-${id}`, tool_use_id: id, description: "npm test", task_type: "local_bash", is_backgrounded: true });
        returned({ id, background: true }, agent);
        claudeResult(id, agent, output);
      },
      /** The command's process ends. Codex says so in its result, before its terminals notice. */
      backgroundEnds(id: string, status = "completed") {
        if (provider === "codex") return this.result(id);
        system({ subtype: "task_updated", task_id: `task-${id}`, patch: { status, end_time: Date.now() } });
      },
      backgroundEndReported(id: string) {
        if (provider === "codex") return emit([{ type: "record", event: { kind: "task", change: "ended", type: "command", taskId: `codex-${id}`, toolId: id, commandCwd: "/", reason: "terminal_closed" } }]);
        system({ subtype: "task_notification", task_id: `task-${id}`, tool_use_id: id, status: "completed", output_file: "", summary: "" });
      },
      agent: (id: string) => provider === "codex"
        ? emit(codex.notification("item/started", { threadId: "root", item: { type: "subAgentActivity", id: `start-${id}`, kind: "started", agentThreadId: id, agentPath: "reviewer" } }))
        : system({ subtype: "task_started", task_id: id, tool_use_id: `toolu_${id}`, description: "review", task_type: "local_agent", is_backgrounded: true }),
      /** A request_slot call begins; its id, as the call gives it. */
      asks(agent?: string): string {
        const id = `ask-${++asked}`;
        if (provider === "codex") {
          emit(codex.notification("item/started", { threadId: agent ?? "root", item: { type: "dynamicToolCall", id, namespace: "nimis", tool: "request_slot", arguments: {} } }));
          return codex.toolId(agent ?? "root", id);
        }
        claude({ type: "assistant", ...parent(agent), message: { content: [{ type: "tool_use", id, name: "mcp__nimis__request_slot", input: {} }] } });
        return id;
      },
    };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const agentEnds = (t: Awaited<ReturnType<typeof holding>>) => {
    const [taskId] = [...t.backend["tasksOf"](t.a)].find(([, { subagent }]) => subagent)!;
    t.backend["onAgentEvent"](t.a, { type: "record", event: { kind: "task", change: "ended", taskId, status: "completed" } });
  };
  const turnEnds = (t: Awaited<ReturnType<typeof holding>>) => {
    const answers = t.backend.getEvents(t.a).flatMap(({ event }) => (event.kind === "user" && event.uuid ? [event.uuid] : []));
    t.backend["onAgentEvent"](t.a, { type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: 0, answers } });
  };

  if (provider === "claude") it("shows the latest output returned while a background task still runs", async () => {
    const t = await holding();
    t.command("build");
    t.background("build", undefined, "earlier" + "x".repeat(2000) + "latest");
    expect(t.backend.buildQueue().held[0].commands?.[0].output).toBe("x".repeat(1994) + "latest");
  });

  it("stops just the displayed command and keeps releasing a reservation separate", async () => {
    const t = await holding();
    t.command("build");
    t.background("build");
    const { slotId } = t;
    const taskId = provider === "codex" ? "codex-build" : "task-build";
    const stop = vi.spyOn(t.runners[0], "stopTask").mockResolvedValue(undefined);
    const change = { action: "stop", slotId, taskId, toolId: "build" };
    expect(t.backend.buildQueue().held[0].commands).toMatchObject([{ command: "npm test", taskId }]);
    await expect(t.backend.controlBuild({ ...change, toolId: "other" })).rejects.toThrow(/changed/);
    expect(stop).not.toHaveBeenCalled();
    await t.backend.controlBuild(change);
    expect(stop).toHaveBeenCalledWith(taskId, expect.any(Function));
    expect(t.held()).toEqual([t.a]);
    await t.backend.controlBuild({ action: "release", slotId });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(t.held()).toEqual([t.b]);
    await expect(t.backend.controlBuild(change)).rejects.toThrow(/changed/);
  });

  it("frees it when it ends, however long it took, and not before", async () => {
    const t = await holding();
    await pass(60_000);
    t.command("build");
    await pass(3 * 60 * 60_000);
    // b's first call was brief; it asks again.
    void t.call(t.b, "request_slot", { label: "cargo test" }).catch(() => {});
    expect(t.held()).toEqual([t.a]);
    t.result("build");
    expect(t.held()).toEqual([t.b]);
    expect(await t.call(t.a, "release_slot", { slotId: t.slotId })).toMatch(/^Already freed\. Request another/);
    expect(t.held()).toEqual([t.b]);
  });

  it("isn't a quick command, before or during it", async () => {
    const t = await holding();
    const quick = async (id: string) => {
      t.command(id);
      await pass(SLOT_RUN_MS - 1);
      t.result(id);
    };
    await quick("status");
    await quick("grep");
    expect(t.held()).toEqual([t.a]);
    t.command("build");
    await quick("log");
    await quick("diff");
    expect(t.held()).toEqual([t.a]);
    t.result("build");
    expect(t.held()).toEqual([t.b]);
  });

  it("goes on in the background until it ends", async () => {
    const t = await holding();
    t.command("build");
    t.background("build");
    await pass(SLOT_RUN_MS);
    t.command("wait");
    await pass(SLOT_RUN_MS);
    t.result("wait");
    expect(t.held()).toEqual([t.a]);
    t.backgroundEnds("build");
    expect(t.held()).toEqual([t.b]);
  });

  it.each([false, true])("goes on past the turn, and its agent is told and may go ahead (a server from before: %s)", async (server) => {
    const t = await holding({ before: (s) => { if (server) { s.command("server"); s.background("server"); } } });
    t.command("build");
    t.background("build");
    await pass(60_000);
    turnEnds(t);
    expect(t.statusOf(t.a)).toBe("idle");
    void t.call(t.b, "request_slot", { label: "cargo test" }).catch(() => {});
    expect(t.held()).toEqual([t.a]);
    t.backgroundEnds("build");
    expect(t.held()).toEqual([t.b]);
    t.backgroundEndReported("build");
    expect(t.note()).toMatch(/was freed because its run ended/);
    expect(t.backend.slots.wasFreed(t.a, t.slotId)).toBe(true);
    expect(t.held()).toEqual([t.b]);
  });

  it("isn't over while another command started with the slot runs, but one from before doesn't count", async () => {
    const t = await holding({ before: (s) => { s.command("server"); s.background("server"); } });
    t.command("build");
    t.command("other");
    await pass(SLOT_RUN_MS);
    t.result("build");
    expect(t.held()).toEqual([t.a]);
    t.result("other");
    expect(t.held()).toEqual([t.b]);
  });

  it("is only what the agent that asked runs", async () => {
    const main = await holding({ before: (s) => s.agent("sub") });
    main.command("review", "sub");
    await pass(SLOT_RUN_MS);
    main.result("review", "sub");
    expect(main.held()).toEqual([main.a]);
    vi.useRealTimers();

    const sub = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    sub.command("other");
    sub.command("build", "sub");
    await pass(SLOT_RUN_MS);
    sub.result("other");
    expect(sub.held()).toEqual([sub.a]);
    sub.result("build", "sub");
    expect(sub.held()).toEqual([sub.b]);
  });

  it.each([true, false])("doesn't count a wait for approval (allowed: %s)", async (allow) => {
    const t = await holding();
    await t.backend.setPermissionMode(t.a, "auto");
    t.command("status");
    const asked = t.hooks.requestApproval("Bash", { command: "git status" }, "status", undefined, new AbortController().signal);
    await pass(60_000);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, allow);
    await asked;
    await pass(0);
    if (allow) t.result("status", undefined, 40);
    else t.denied("status");
    expect(t.held()).toEqual([t.a]);
  });

  it("goes on past the turn when it's a background sub-agent's", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("build", "sub");
    await pass(60_000);
    turnEnds(t);
    expect(t.statusOf(t.a)).toBe("idle");
    void t.call(t.b, "request_slot", { label: "cargo test" }).catch(() => {});
    expect(t.held()).toEqual([t.a]);
    t.result("build", "sub");
    expect(t.held()).toEqual([t.b]);
  });

  it("may still start once the turn is over, by a background sub-agent", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    turnEnds(t);
    expect(t.statusOf(t.a)).toBe("idle");
    expect(t.held()).toEqual([t.a]);
  });

  it("goes on past the turn and the sub-agent that left it running", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("build", "sub");
    if (provider === "claude") t.background("build", "sub");
    await pass(SLOT_RUN_MS);
    agentEnds(t);
    turnEnds(t);
    void t.call(t.b, "request_slot", { label: "cargo test" }).catch(() => {});
    expect(t.held()).toEqual([t.a]);
    if (provider === "claude") t.backgroundEnds("build");
    else t.result("build", "sub");
    expect(t.held()).toEqual([t.b]);
  });

  it("is over once the sub-agent that asked is, though a call to another server never returned", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    const agent = provider === "codex" ? "codex-agent:sub" : "toolu_sub";
    t.backend["onAgentEvent"](t.a, { type: "record", event: { kind: "reply", agent, blocks: [{ type: "tool", id: "call", name: "mcp__xcode__build", input: {} }] } });
    await pass(1000);
    expect(t.held()).toEqual([t.a]);
    agentEnds(t);
    expect(t.held()).toEqual([t.b]);
  });

  it("is over once the sub-agent that asked is, if it left nothing running", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("fails", "sub");
    await pass(1000);
    t.result("fails", "sub");
    expect(t.held()).toEqual([t.a]);
    agentEnds(t);
    expect(t.held()).toEqual([t.b]);
    expect(t.note()).toMatch(/was freed/);
  });

  it("isn't over while a server started after getting the slot goes on", async () => {
    const t = await holding();
    t.command("server");
    t.background("server");
    t.command("build");
    await pass(SLOT_RUN_MS);
    t.result("build");
    expect(t.held()).toEqual([t.a]);
    expect(await t.call(t.a, "release_slot", { slotId: t.slotId })).toBe("Released.");
    expect(t.held()).toEqual([t.b]);
    // It knows, having released it.
    t.backgroundEnds("server");
    expect(t.note()).toBeUndefined();
  });

  it.each(provider === "claude" ? ["failed", "killed", undefined] : ["completed", undefined])("is over when it ends in the background, however that's reported (%s)", async (status) => {
    const t = await holding();
    t.command("build");
    t.background("build");
    await pass(SLOT_RUN_MS);
    if (status) t.backgroundEnds("build", status);
    else t.backgroundEndReported("build");
    expect(t.held()).toEqual([t.b]);
  });

  it("isn't over when another server's tool returns quickly, or one of nimis's own takes long", async () => {
    const t = await holding();
    for (const [name, ms, holds] of [["mcp__docs__search", 1000, true], ["mcp__nimis__get_thread", 60_000, true], ["mcp__nimis-browser__wait_for", 60_000, true], ["mcp__xcode__build", SLOT_RUN_MS, false]] as const) {
      const record = (event: Extract<AgentEvent, { type: "record" }>["event"]) => t.backend["onAgentEvent"](t.a, { type: "record", event });
      record({ kind: "reply", blocks: [{ type: "tool", id: name, name, input: {} }] });
      await pass(ms);
      record({ kind: "tool-results", results: [{ toolId: name, text: "", isError: false }] });
      expect([name, t.held()[0] === t.a]).toEqual([name, holds]);
    }
  });

  it("is over when the turn is stopped", async () => {
    const t = await holding();
    t.command("build");
    await pass(SLOT_RUN_MS);
    await t.backend.interruptThread(t.a);
    await pass(0);
    expect(t.held()).toEqual([t.b]);
    expect(t.note()).toBeUndefined();
  });

  it("goes on in the background when the turn is stopped", async () => {
    const t = await holding();
    t.command("build");
    t.background("build");
    await pass(SLOT_RUN_MS);
    await t.backend.interruptThread(t.a);
    await pass(0);
    expect(t.statusOf(t.a)).toBe("idle");
    void t.call(t.b, "request_slot", { label: "cargo test" }).catch(() => {});
    expect(t.held()).toEqual([t.a]);
    t.backgroundEnds("build");
    expect(t.held()).toEqual([t.b]);
  });

  it("leaves nothing to tell the next session", async () => {
    const t = await holding();
    // In the background, as Claude is told of any other with its result.
    t.command("build");
    t.background("build");
    await pass(SLOT_RUN_MS);
    t.backgroundEnds("build");
    vi.useRealTimers();
    await t.backend.interruptThread(t.a);
    await t.backend.settleThread(t.a);
    expect(t.note()).toBeUndefined();
  });

  it("has its agent told once, and not after it got another slot", async () => {
    const t = await holding();
    const run = async (id: string) => {
      t.command(id);
      await pass(SLOT_RUN_MS);
      t.result(id);
    };
    expect(t.note()).toBeUndefined();
    await run("build");
    expect(t.note("sub")).toBeUndefined();
    expect(t.note()).toBe(`From Nimis: Build slot ${t.slotId} was freed because its run ended. Request another with request_slot before the next heavy build or test.`);
    expect(t.note()).toBeUndefined();

    t.backend.slots.releaseHeld(t.b);
    await t.request();
    t.command("again");
    t.background("again");
    await pass(SLOT_RUN_MS);
    t.backgroundEnds("again");
    expect(t.held()).toEqual([]);
    await t.request();
    expect(t.note()).toBeUndefined();
  });

  it("has the sub-agent that asked told if its provider can, or else the main agent", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("build", "sub");
    await pass(SLOT_RUN_MS);
    t.result("build", "sub");
    const told = [t.note("other"), t.note(), t.note("sub")].map(Boolean);
    expect(told).toEqual(provider === "codex" ? [false, true, false] : [false, false, true]);
  });

  it("has the agent that asked told, even if another got a slot since", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("build", "sub");
    if (provider === "claude") t.background("build", "sub");
    await pass(SLOT_RUN_MS);
    if (provider === "claude") t.backgroundEnds("build");
    else t.result("build", "sub");
    t.backend.slots.releaseHeld(t.b);
    await t.request(undefined);
    // Codex's main agent, told for the sub-agent, has a new slot.
    expect([t.note(), t.note("sub")].map(Boolean)).toEqual(provider === "codex" ? [false, false] : [false, true]);
  });

  it("has the main agent told once the sub-agent that asked is done", async () => {
    const t = await holding({ before: (s) => s.agent("sub"), asker: "sub" });
    t.command("build", "sub");
    if (provider === "claude") t.background("build", "sub");
    await pass(SLOT_RUN_MS);
    if (provider === "claude") t.backgroundEnds("build");
    else t.result("build", "sub");
    agentEnds(t);
    expect(t.note()).toMatch(/was freed because its run ended/);
  });
});

describe("telling an agent about its slot", () => {
  it("frees it and says so with the run's own result, when the session says it ended", async () => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await t.call(a, "request_slot", { label: "npm test" });
    feedSdk(t.backend, a, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "build", name: "Bash", input: { command: "npm test" } }] } });
    now += SLOT_RUN_MS;
    expect(hooks.note!(undefined, { id: "another", background: false, ms: SLOT_RUN_MS })).toBeUndefined();
    expect(t.held()).toEqual([a]);
    expect(hooks.note!(undefined, { id: "build", background: false, ms: SLOT_RUN_MS })).toMatch(/was freed because its run ended/);
    expect(t.held()).toEqual([]);
  });

  it("frees one its thread waited for", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const [a, b] = [await t.thread("one"), await t.thread("two")];
    const { slotId } = JSON.parse(await t.call(a, "request_slot", { label: "npm test" }));
    const waiting = t.call(b, "request_slot", { label: "cargo test" });
    await t.settle();
    t.backend.slots.release(a, slotId);
    await waiting;
    feedSdk(t.backend, b, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "build", name: "Bash", input: { command: "cargo test" } }] } });
    expect(t.held()).toEqual([b]);
    const { hooks } = t.runners[1] as unknown as { hooks: RunnerHooks };
    expect(hooks.note!(undefined, { id: "build", background: false, ms: SLOT_RUN_MS })).toMatch(/was freed because its run ended/);
    expect(t.held()).toEqual([]);
  });

  it("goes by how long the session says a command ran, not how long it waited for others", async () => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await t.call(a, "request_slot", { label: "npm test" });
    feedSdk(t.backend, a, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "status", name: "Bash", input: { command: "git status" } }] } });
    now += SLOT_RUN_MS * 2;
    expect(hooks.note!(undefined, { id: "status", background: false, ms: 40 })).toBeUndefined();
    feedSdk(t.backend, a, { type: "user", uuid: "r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "status", content: "" }] } });
    expect(t.held()).toEqual([a]);
  });

  it("doesn't count the time another server's call spent queued", async () => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await t.call(a, "request_slot", { label: "npm test" });
    for (const [id, ms, held] of [["quick", 100, [a]], ["build", SLOT_RUN_MS, []]] as const) {
      feedSdk(t.backend, a, { type: "assistant", uuid: id, session_id: "s", message: { content: [{ type: "tool_use", id, name: "mcp__xcode__build", input: {} }] } });
      now += SLOT_RUN_MS * 2;
      hooks.note!(undefined, { id, background: false, ms });
      feedSdk(t.backend, a, { type: "user", uuid: `${id}-r`, session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: id, content: "" }] } });
      expect(t.held()).toEqual(held);
    }
  });

  it.each(["Monitor", "mcp__xcode__build"])("keeps a sub-agent's slot while its call goes on as a task after it (%s)", async (name) => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    t.taskStarted(0, "sub", { task_type: "local_agent" });
    const block = (type: "assistant" | "user", id: string, content: Record<string, unknown>) =>
      feedSdk(t.backend, a, { type, uuid: `${id}-${type}`, session_id: "s", parent_tool_use_id: "toolu_sub", message: { content: [content] } });
    block("assistant", "ask", { type: "tool_use", id: "ask", name: "mcp__nimis__request_slot", input: {} });
    await t.tools(a).call("request_slot", { label: "npm test" }, { toolUseId: "ask" });
    block("assistant", "toolu_watch", { type: "tool_use", id: "toolu_watch", name, input: {} });
    t.taskStarted(0, "watch");
    block("user", "toolu_watch", { type: "tool_result", tool_use_id: "toolu_watch", content: "" });
    t.taskEnded(0, "sub");
    expect(t.held()).toEqual([a]);
    t.taskEnded(0, "watch");
    expect(t.held()).toEqual([]);
  });

  it("frees it when the sub-agent that asked is stopped during its run", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    t.backend.sendMessage(a, "slow");
    await waitFor(() => t.statusOf(a) === "running", "the turn");
    t.taskStarted(0, "sub", { task_type: "local_agent" });
    const use = (id: string, name: string) => feedSdk(t.backend, a, { type: "assistant", uuid: id, session_id: "s", parent_tool_use_id: "toolu_sub", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
    use("ask", "mcp__nimis__request_slot");
    await t.tools(a).call("request_slot", { label: "npm test" }, { toolUseId: "ask" });
    use("build", "Bash");
    expect(t.held()).toEqual([a]);
    t.taskEnded(0, "sub");
    expect(t.held()).toEqual([]);
  });

  it("doesn't count a command that was denied without asking, however long it was queued", async () => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 2 });
    const a = await t.thread("one");
    expect(JSON.parse(await t.call(a, "request_slot", { label: "npm test" })).note).toBe(slotGrantedNote(2));
    feedSdk(t.backend, a, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "denied", name: "Bash", input: { command: "rm -r x" } }] } });
    now += SLOT_RUN_MS * 2;
    feedSdk(t.backend, a, { type: "user", uuid: "r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "denied", content: "", is_error: true }] } });
    expect(t.held()).toEqual([a]);
  });

  it("keeps the slot while a command moved to the background midway may run, whatever Claude Code reports", async () => {
    // Claude Code 0.3.354 sent no task events for one the user moved seven seconds in, only the hook's word
    // for it. It did for one that reached its timeout.
    for (const reported of [false, true]) {
      let now = Date.now();
      const t = await setUp({ now: () => now });
      await t.backend.updateSettings({ buildSlots: 1 });
      const a = await t.thread("one");
      const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
      await t.call(a, "request_slot", { label: "npm test" });
      feedSdk(t.backend, a, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "npm test" } }] } });
      if (reported) t.taskStarted(0, "build", { is_backgrounded: false });
      now += SLOT_RUN_MS * 2;
      expect(hooks.note!(undefined, { id: "toolu_build", background: true, ms: SLOT_RUN_MS * 2 })).toBeUndefined();
      feedSdk(t.backend, a, { type: "user", uuid: "r", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "toolu_build", content: "" }] } });
      expect(t.held()).toEqual([a]);
      if (reported) t.taskEnded(0, "build");
      else t.turnEnds(a);
      expect(t.held()).toEqual([]);
    }
  });

  it.each(["Monitor", "mcp__xcode__build"])("keeps the slot while a call that returned goes on as a task (%s)", async (name) => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await t.call(a, "request_slot", { label: "npm test" });
    const use = (id: string, tool: string) => feedSdk(t.backend, a, { type: "assistant", uuid: id, session_id: "s", message: { content: [{ type: "tool_use", id, name: tool, input: {} }] } });
    const result = (id: string, ms: number) => {
      hooks.note!(undefined, { id, background: false, ms });
      feedSdk(t.backend, a, { type: "user", uuid: `${id}-r`, session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: id, content: "" }] } });
    };
    use("toolu_watch", name);
    t.taskStarted(0, "watch");
    result("toolu_watch", 10);
    use("toolu_other", "PowerShell");
    now += SLOT_RUN_MS;
    result("toolu_other", SLOT_RUN_MS);
    expect(t.held()).toEqual([a]);
    t.taskEnded(0, "watch");
    expect(t.held()).toEqual([]);
  });

  it("frees it after a run Claude Code calls a task from a few seconds in", async () => {
    let now = Date.now();
    const t = await setUp({ now: () => now });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await t.call(a, "request_slot", { label: "npm test" });
    feedSdk(t.backend, a, { type: "assistant", uuid: "u", session_id: "s", message: { content: [{ type: "tool_use", id: "toolu_build", name: "Bash", input: { command: "npm test" } }] } });
    now += SLOT_RUN_MS * 2;
    t.taskStarted(0, "build", { is_backgrounded: false });
    expect(t.held()).toEqual([a]);
    t.taskEnded(0, "build");
    expect(t.held()).toEqual([]);
    expect(hooks.note!(undefined, { id: "toolu_build", background: false, ms: SLOT_RUN_MS * 2 })).toMatch(/was freed because its run ended/);
  });

  it("gives each slot its share of the cores, when there's more than one", () => {
    expect(slotGrantedNote(3, 14)).toMatch(/about 4 parallel jobs/);
    expect(slotGrantedNote(8, 4)).toMatch(/one job at a time/);
    expect(slotGrantedNote(1, 14)).not.toMatch(/parallel/);
  });
});
