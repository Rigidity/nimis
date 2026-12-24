import { describe, expect, it, vi } from "vitest";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import { claudeEvents } from "./claude/events";
import { makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp, type NimisToolName } from "./mcp";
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
    void t.call(b, "request_slot", { label: "npm test" }).then((text) => {
      if (JSON.parse(text).granted !== false) bGot = JSON.parse(text).slotId;
    });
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

  it("keep a waiting request's place when the tool call is cancelled", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    await t.call(a, "request_slot", { label: "npm run build" });
    const cancel = new AbortController();
    const result = t.tools(b).call("request_slot", { label: "npm test" }, { signal: cancel.signal });
    await waitFor(() => t.backend.slots.state().waiting.length === 1, "b to wait");
    cancel.abort();
    expect(JSON.parse((await result).content[0].text)).toMatchObject({ granted: false, position: 1 });
    expect(t.backend.slots.state().waiting).toEqual([expect.objectContaining({ threadId: b, reason: expect.stringMatching(/skipped until/) })]);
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

  it("keep a slot and a waiting request for a background sub-agent that may have asked", async () => {
    const t = await setUp({ ownTurnWaitMs: 50 });
    await t.backend.updateSettings({ buildSlots: 1 });
    const a = await t.thread("one");
    const b = await t.thread("two");
    t.backend.sendMessage(a, "slow");
    t.backend.sendMessage(b, "slow");
    await waitFor(() => t.statusOf(a) === "running" && t.statusOf(b) === "running", "both turns");
    t.taskStarted(0, "sub-a", { task_type: "local_agent" });
    t.taskStarted(1, "sub-b", { task_type: "local_agent" });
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
    try {
      const answer = t.ask();
      await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
      expect(await answer).toMatchObject({ slotId: t.answer.slotId, granted: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("isn't given a slot once its call is cancelled", async () => {
    const t = await waiting();
    const cancel = new AbortController();
    const { answer } = await t.wait(cancel.signal);
    cancel.abort();
    expect(await answer).toMatchObject({ granted: false });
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
