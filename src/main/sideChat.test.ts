import { rmSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SIDE_QUESTION_MAX } from "@shared/sideChat";
import type { ProviderId } from "@shared/providers";
import type { Thread } from "@shared/types";
import { type FakeRunner, resetFakeUsage } from "../sandbox/fakeRunner";
import { fakeAskSide } from "../sandbox/fakeSideChat";
import { holdNextTurn, makeProject, waitFor } from "../test/helpers";
import type { AgentEvent } from "./runner";
import { type SideAsker, type SideHooks, type SideRequest, sidePrompt } from "./sideChat";

const MODELS: Record<ProviderId, string> = { claude: "claude-sonnet-5-6", codex: "gpt-6-luna" };

/** An answer the test writes by hand, whose process exits when the test says so. */
interface Ask {
  request: SideRequest;
  hooks: SideHooks;
  /** Ends the turn, and the process with it. */
  finish(text?: string, costUsd?: number): void;
  exit(): void;
}

function byHand() {
  const asks: Ask[] = [];
  const ask: SideAsker = (request, hooks) => new Promise((exit) => {
    asks.push({
      request, hooks, exit,
      finish(text = "It's teal.", costUsd = 0.01) {
        hooks.onEvent(reply(text));
        hooks.onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: 12.5 + costUsd, turnCostUsd: costUsd } });
        exit();
      },
    });
  });
  return { asks, ask };
}

const reply = (text: string): AgentEvent => ({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text }] } });

async function setup({ askSide, provider = "claude" }: { askSide?: SideAsker; provider?: ProviderId } = {}) {
  resetFakeUsage();
  const hand = byHand();
  const t = await makeProject({ backend: { findAgent: () => "/fake/agent", askSide: askSide ?? hand.ask } });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const start = async (workspace: "local" | "worktree" = "local") => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace, provider, model: MODELS[provider], permissionMode: "bypassPermissions", fromUser: true });
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "the first turn");
    // Naming and anything else the first turn started.
    await t.backend.turnsRecorded();
    return id;
  };
  const chat = (id: string) => t.backend.sideChats.get(id);
  const last = (id: string) => chat(id).at(-1);
  const ended = (id: string) => t.events.flatMap((e) => (e.type === "side-chat-updated" && e.threadId === id && e.ended ? [e.ended] : []));
  return { ...t, asks: hand.asks, start, chat, last, ended, side: t.backend.sideChats };
}

describe("side chats", () => {
  it("keeps a reviewed assignment active while a side answer runs", async () => {
    const t = await setup();
    const lead = await t.start();
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "Investigate" }, lead);
    await waitFor(() => t.results(id).length === 1, "worker report");
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(lead, "Report");
    const token = t.backend.reviewWorker(lead, id);
    expect(token).toBeTruthy();
    t.backend.confirmWorker(lead, id, token!);
    await t.side.ask(id, "What did you find?");
    release();
    await waitFor(() => t.results(lead).length === 2, "lead report");
    expect(t.thread(id)?.settledAt).toBeNull();
    expect(t.last(id)?.status).toBe("running");
    t.asks[0].finish();
  });

  it("answers while the thread's turn runs, leaving no trace in the thread", async () => {
    const t = await setup();
    const id = await t.start();
    const release = holdNextTurn(t.runners.at(-1) as FakeRunner);
    t.backend.sendMessage(id, "keep going");
    await waitFor(() => t.statusOf(id) === "running", "the second turn");
    const state = () => ({ thread: { ...t.thread(id) }, events: t.backend.getEvents(id), queue: t.backend.getQueue(id), sessions: t.runnersCreated() });
    const before = state();
    const seen = t.events.length;

    await t.side.ask(id, "  What's my favourite colour?  ");
    expect(t.asks[0]!.request.prompt).toContain("It's working right now.");
    expect(t.asks[0]!.request).toMatchObject({ provider: "claude", cwd: t.repo, sessionId: before.thread.sessionId, model: before.thread.model, effort: before.thread.effort });
    t.asks[0]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the answer");

    expect(t.chat(id)).toEqual([expect.objectContaining({ question: "What's my favourite colour?", answer: "It's teal.", status: "done" })]);
    expect(state()).toEqual(before);
    expect(t.statusOf(id)).toBe("running");
    // Only its own events, so nothing notifies, watches or renames.
    expect([...new Set(t.events.slice(seen).map((e) => e.type))]).toEqual(["side-chat-updated"]);
    release();
    await waitFor(() => t.results(id).length === 2, "the thread's own turn");
  });

  it("streams the answer, and says what it's looking at", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "What's in the readme?");
    const { hooks, finish } = t.asks[0]!;
    hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Let me look." }, { type: "tool", id: "r", name: "Read", input: { file_path: "/x/README.md" } }] } });
    expect(t.last(id)).toMatchObject({ answer: "Let me look.", activity: "Reading README.md", status: "running" });
    hooks.onEvent({ type: "stream-start", text: true });
    hooks.onEvent({ type: "stream-text", text: "It says" });
    await waitFor(() => t.events.some((e) => e.type === "side-chat-updated" && e.exchanges[0]?.answer === "Let me look.\n\nIt says"), "the streamed text");
    expect(t.last(id)?.activity).toBeUndefined();
    finish("It says hi.");
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    expect(t.last(id)).toMatchObject({ answer: "Let me look.\n\nIt says hi." });
    expect(t.last(id)?.activity).toBeUndefined();
  });

  it("asks each question of the thread's session as it is by then, with what was said before", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    await expect(t.side.ask(id, "Too soon?")).rejects.toThrow("Wait for the answer, or stop it first.");
    t.asks[0]!.finish("One.");
    await waitFor(() => t.last(id)?.status === "done", "the first answer");
    t.store.updateThread(id, { sessionId: "moved-on" });
    await t.side.ask(id, "Second?");
    expect(t.asks[1]!.request.sessionId).toBe("moved-on");
    expect(t.asks[1]!.request.prompt).toContain("User: First?\nYou: One.");
    expect(t.asks[1]!.request.prompt).toMatch(/Side question: Second\?$/);
    // While it's written, only it is sent.
    t.asks[1]!.hooks.onEvent({ type: "stream-text", text: "Tw" });
    await waitFor(() => t.events.some((e) => e.type === "side-chat-updated" && e.from === 1), "the streamed text");
    expect(t.events.at(-1)).toMatchObject({ exchanges: [{ question: "Second?", answer: "Tw" }], from: 1 });
    t.asks[1]!.finish();
  });

  it("stops only the answer, keeping what it wrote, and takes the next question at once", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    t.asks[0]!.hooks.onEvent(reply("Half"));
    let stopped = false;
    const stopping = t.side.stop(id).then(() => (stopped = true));
    expect(t.asks[0]!.hooks.signal.aborted).toBe(true);
    t.asks[0]!.hooks.onEvent(reply("too late"));
    expect(t.last(id)).toMatchObject({ status: "stopped", answer: "Half" });
    await t.side.ask(id, "Second?");
    await expect(t.side.ask(id, "Third?")).rejects.toThrow("Wait for the answer");
    expect(stopped).toBe(false);
    t.asks[0]!.exit();
    await stopping;
    expect(t.chat(id).map((e) => e.status)).toEqual(["stopped", "running"]);
    t.asks[1]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the second answer");
    expect(t.statusOf(id)).toBe("idle");
  });

  it("waits for every process when it's closed, one just stopped too", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    void t.side.stop(id);
    await t.side.ask(id, "Second?");
    let closed = false;
    const closing = t.side.close(id).then(() => (closed = true));
    expect(t.asks.map((a) => a.hooks.signal.aborted)).toEqual([true, true]);
    t.asks[1]!.exit();
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    t.asks[0]!.exit();
    await closing;
    expect(t.chat(id)).toEqual([]);
  });

  it("discards the chat when it's closed, once its process has exited", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    let closed = false;
    const closing = t.side.close(id).then(() => (closed = true));
    expect(t.chat(id)).toEqual([]);
    expect(t.events.at(-1)).toEqual({ type: "side-chat-updated", threadId: id, exchanges: [] });
    const seen = t.events.length;
    t.asks[0]!.hooks.onEvent(reply("late"));
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    t.asks[0]!.exit();
    await closing;
    expect(t.chat(id)).toEqual([]);
    expect(t.events.slice(seen).filter((e) => e.type === "side-chat-updated")).toEqual([]);
  });

  it("shows why a question couldn't be answered, and can be asked again", async () => {
    const t = await setup({ askSide: fakeAskSide(0.02) });
    const id = await t.start();
    await t.side.ask(id, "please fail");
    await waitFor(() => t.last(id)?.status === "failed", "the failure");
    expect(t.last(id)?.error).toBe("The fake side chat failed.");
    await t.side.ask(id, "again");
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    expect(t.last(id)?.answer).toContain("You asked: “again”");
  });

  it("fails an answer whose process ended without one", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    t.asks[0]!.exit();
    await waitFor(() => t.last(id)?.status === "failed", "the failure");
    expect(t.last(id)?.error).toMatch(/stopped before answering/);
  });

  it("fails an answer whose turn failed, and leaves out what sub-agents say", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    const { hooks, exit } = t.asks[0]!;
    hooks.onEvent({ type: "record", event: { kind: "reply", agent: "sub", blocks: [{ type: "text", text: "from a sub-agent" }] } });
    hooks.onEvent(reply("Half"));
    hooks.onEvent({ type: "record", event: { kind: "turn-end", ok: false, failure: "Overloaded.", durationMs: 1, turns: 1, sessionCostUsd: 12.5 } });
    const rows = t.store.listTurnUsage(0).length;
    exit();
    await waitFor(() => t.last(id)?.status === "failed", "the failure");
    expect(t.last(id)).toMatchObject({ answer: "Half", error: "Overloaded." });
    // The total a copy starts from is the thread's, not the answer's.
    expect(t.store.listTurnUsage(0)).toHaveLength(rows);
  });

  it("records its process under the thread, so nothing outlives a quit or a crash", async () => {
    const t = await setup();
    const id = await t.start("local");
    const track = vi.spyOn(t.backend["processes"], "track").mockResolvedValue();
    await t.side.ask(id, "First?");
    const child = { pid: 1 } as never;
    t.asks[0]!.hooks.track!(child);
    expect(track).toHaveBeenCalledWith(child, id, "claude");
    t.asks[0]!.finish();
  });

  it("refuses while the thread changes sessions", async () => {
    const t = await setup();
    const id = await t.start();
    t.backend["handoffs"].set(id, {} as never);
    await expect(t.side.ask(id, "Hi?")).rejects.toThrow("changing sessions");
    t.backend["handoffs"].delete(id);
  });

  it("ends when its assistant is turned off, and can't be asked then", async () => {
    const t = await setup();
    const { id } = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(id) === "idle", "the assistant");
    t.store.updateThread(id, { sessionId: "s" });
    await t.side.ask(id, "First?");
    t.asks[0]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    await t.backend.manageAssistant(id, "disable");
    expect(t.chat(id)).toEqual([]);
    await expect(t.side.ask(id, "Hi?")).rejects.toThrow("Assistant unavailable");
  });

  it.each(["delete", "reset"] as const)("ends with its process before its assistant is gone: %s", async (action) => {
    const t = await setup();
    const { id } = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(id) === "idle", "the assistant");
    t.store.updateThread(id, { sessionId: "s" });
    await t.side.ask(id, "First?");
    const managing = t.backend.manageAssistant(id, action);
    await waitFor(() => t.asks[0]!.hooks.signal.aborted, "the stop");
    expect(t.store.getThread(id)).toBeTruthy();
    t.asks[0]!.exit();
    await managing;
    expect(t.store.getThread(id)).toBeFalsy();
    expect(t.chat(id)).toEqual([]);
  });

  it("refuses what can't be asked", async () => {
    const t = await setup();
    const id = await t.start("worktree");
    await expect(t.side.ask(id, "  ")).rejects.toThrow("Type a question first.");
    await expect(t.side.ask(id, "x".repeat(SIDE_QUESTION_MAX + 1))).rejects.toThrow("too long");
    await expect(t.side.ask("nope", "Hi?")).rejects.toThrow();
    t.store.updateThread(id, { sessionId: null });
    await expect(t.side.ask(id, "Hi?")).rejects.toThrow("hasn't started on this thread yet");
    t.store.updateThread(id, { sessionId: "s" });
    rmSync(t.thread(id)!.cwd, { recursive: true });
    await expect(t.side.ask(id, "Hi?")).rejects.toThrow("no longer exists");
    vi.spyOn(t.backend.desktops, "threadDevice").mockReturnValue("the Mac mini");
    await expect(t.side.ask(id, "Hi?")).rejects.toThrow("That thread is on the Mac mini, and side chats work only with threads on this desktop.");
    expect(t.asks).toEqual([]);
    expect(t.chat(id)).toEqual([]);
  });

  it("stops an answer when the thread is settled, keeping the chat", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    const settling = t.backend.settleThread(id);
    await waitFor(() => t.asks[0]!.hooks.signal.aborted, "the stop");
    t.asks[0]!.exit();
    await settling;
    expect(t.last(id)).toMatchObject({ status: "stopped", error: "The thread was settled." });
    await t.side.ask(id, "Still there?");
    expect(t.thread(id)!.settledAt).not.toBeNull();
    t.asks[1]!.finish();
  });

  it("ends with its process before a deleted thread's worktree goes", async () => {
    const t = await setup();
    const id = await t.start("worktree");
    await t.side.ask(id, "First?");
    const deleting = t.backend.deleteThread(id, true);
    await waitFor(() => t.asks[0]!.hooks.signal.aborted, "the stop");
    await expect(t.side.ask(id, "Now?")).rejects.toThrow("being deleted");
    expect(t.thread(id)).toBeDefined();
    t.asks[0]!.exit();
    await deleting;
    expect(t.thread(id)).toBeUndefined();
    expect(t.chat(id)).toEqual([]);
    expect(t.ended(id)).toEqual(["Removing the thread's folder ended this side chat."]);
  });

  it("ends when its assistant starts a new session, whose conversation starts over", async () => {
    const t = await setup();
    const { id } = await t.backend.createAssistant({});
    await waitFor(() => t.statusOf(id) === "idle", "the assistant");
    t.store.updateThread(id, { sessionId: "s" });
    await t.side.ask(id, "First?");
    t.asks[0]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    await t.backend.startNewSession(id);
    await waitFor(() => t.ended(id).length > 0, "the end");
    expect(t.chat(id)).toEqual([]);
    expect(t.ended(id)).toEqual(["Starting a new session ended this side chat."]);
  });

  it("ends when its project is removed", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    await t.backend.removeProject(t.project.id);
    expect(t.asks[0]!.hooks.signal.aborted).toBe(true);
    expect(t.chat(id)).toEqual([]);
    t.asks[0]!.exit();
  });

  it("ends when the thread is rolled back, which its answers no longer match", async () => {
    const t = await setup();
    const id = await t.start();
    const [first] = t.backend.getEvents(id).filter((e) => e.event.kind === "reply");
    t.backend.sendMessage(id, "more");
    await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the second turn");
    await t.backend.turnsRecorded();
    await t.side.ask(id, "First?");
    const preview = await t.backend.rollbacks.preview(id, first!.seq);
    if (preview.blocked !== null) throw new Error(preview.blocked);
    await t.backend.rollbacks.run(id, first!.seq, preview.state);
    expect(t.asks[0]!.hooks.signal.aborted).toBe(true);
    expect(t.chat(id)).toEqual([]);
    expect(t.ended(id)).toEqual(["Rolling the thread back, or undoing that, ended this side chat."]);
    t.asks[0]!.exit();
  });

  it("waits for its process when Nimis quits, and takes no more questions", async () => {
    const t = await setup();
    const id = await t.start();
    await t.side.ask(id, "First?");
    t.asks[0]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the first answer");
    await t.side.ask(id, "Second?");
    let quit = false;
    const quitting = t.backend.shutdown().then(() => (quit = true));
    await waitFor(() => t.asks[1]!.hooks.signal.aborted, "the stop");
    await expect(t.side.ask(id, "Now?")).rejects.toThrow();
    expect(quit).toBe(false);
    t.asks[1]!.exit();
    await quitting;
  });

  it("counts what an answer cost, and stops at the user's usage stop", async () => {
    const t = await setup();
    const id = await t.start();
    const rows = () => t.store.listTurnUsage(0).filter((u) => u.threadId === id);
    const before = rows().length;
    await t.side.ask(id, "First?");
    t.asks[0]!.finish("One.", 0.25);
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    expect(rows()).toHaveLength(before + 1);
    expect(rows().at(-1)).toMatchObject({ provider: "claude", costUsd: 0.25, projectId: t.project.id });

    await t.side.ask(id, "Second?");
    // The answer's own report is what reaches the limit.
    await t.backend.updateSettings({ usageStopPercent: 90 });
    t.asks[1]!.hooks.onEvent({ type: "plan-usage", windows: [{ id: "seven_day", utilization: 0.95, resetsAt: Date.now() + 3_600_000, status: "allowed" }], complete: false });
    await waitFor(() => t.last(id)?.status === "stopped", "the usage stop");
    expect(t.last(id)?.error).toMatch(/weekly limit is at 95%/);
    t.asks[1]!.exit();
    await expect(t.side.ask(id, "Third?")).rejects.toThrow(/weekly limit is at 95%/);
    expect(t.asks).toHaveLength(2);
  });

  it.each(["claude", "codex"] as const)("counts a %s answer under the model it was asked on, though the thread has switched since", async (provider) => {
    const t = await setup({ provider });
    const id = await t.start();
    const newest = (table: string) => t.store["db"].prepare(`SELECT * FROM ${table} WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1`).get(id);
    const { model } = t.thread(id)!;
    const asked = Date.now();
    await t.side.ask(id, "First?");
    const sent = Date.now();
    await t.backend.switchProvider(id, { provider: provider === "claude" ? "codex" : "claude" });
    expect(t.thread(id)!.model).not.toBe(model);
    await waitFor(() => Date.now() > sent, "the clock to move on");
    // Each provider's usage is what its real answers report: tokens as they go for Codex, a cost at the end for Claude.
    if (provider === "codex") {
      t.asks[0]!.hooks.onEvent({ type: "codex-tokens", turnId: "side", cumulative: 10, input: 8, output: 2, cached: 0, reasoning: 0 });
      expect(newest("codex_requests")).toMatchObject({ turn_id: "side", model });
      t.asks[0]!.finish();
      return;
    }
    t.asks[0]!.finish("One.", 0.25);
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    const row = newest("turn_usage") as { started_at: number };
    expect(row).toMatchObject({ provider, model, cost_usd: 0.25 });
    // When it was asked, so a PR that merged meanwhile still counts it.
    expect(row.started_at).toBeGreaterThanOrEqual(asked);
    expect(row.started_at).toBeLessThanOrEqual(sent);
  });

  it("stops only the provider's side chats at its usage stop", async () => {
    const t = await setup();
    const claude = await t.start();
    const codex = (await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex", model: MODELS.codex })).id;
    await waitFor(() => t.results(codex).length === 1 && t.statusOf(codex) === "idle", "the Codex thread");
    await t.side.ask(claude, "First?");
    await t.side.ask(codex, "First?");
    t.side.stopAccount("claude", "Enough.");
    expect([t.last(claude)?.status, t.last(codex)?.status]).toEqual(["stopped", "running"]);
    // One that was stopped but hasn't exited doesn't take down the thread's next answer, on another provider.
    await t.backend.switchProvider(claude, { provider: "codex" });
    t.store.updateThread(claude, { sessionId: "moved" });
    await t.side.ask(claude, "Second?");
    t.side.stopAccount("claude", "Enough.");
    expect(t.last(claude)?.status).toBe("running");
    t.asks[2]!.finish();
    t.asks[0]!.exit();
    t.asks[1]!.finish();
  });

  it("stops only that account's side chats, not the provider's other account's", async () => {
    const t = await setup();
    const own = await t.start();
    const work = t.backend.addAccount("claude", "Work");
    await t.backend.checkAccount(work);
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "claude", model: MODELS.claude, account: work });
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "the Work thread");
    await t.side.ask(own, "First?");
    await t.side.ask(id, "First?");
    t.backend.updateAccount(work, { off: true });
    expect([t.last(own)?.status, t.last(id)?.status]).toEqual(["running", "stopped"]);
    // Whoever is signed in there by now, a stopped answer's last word on usage doesn't count.
    const usage = (key: "claude" | typeof work) => t.backend.getUsage()[key]?.windows.find((w) => w.id === "seven_day")?.utilization;
    const before = usage(work);
    for (const ask of t.asks) ask!.hooks.onEvent({ type: "plan-usage", windows: [{ id: "seven_day", utilization: 0.77, resetsAt: Date.now() + 3_600_000, status: "allowed" }], complete: false });
    expect([usage("claude"), usage(work)]).toEqual([0.77, before]);
    for (const ask of t.asks) ask!.finish();
  });

  it("learns each provider's rate apart, and nothing from an answer that isn't on a plan", async () => {
    const t = await setup();
    const claude = await t.start();
    const codex = (await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex", model: MODELS.codex })).id;
    await waitFor(() => t.results(codex).length === 1 && t.statusOf(codex) === "idle", "the Codex thread");
    const answer = async (id: string, cost: number, utilization?: number) => {
      await t.side.ask(id, "How much?");
      const ask = t.asks.at(-1)!;
      if (utilization !== undefined) ask.hooks.onEvent({ type: "plan-usage", windows: [{ id: "seven_day", utilization, resetsAt: Date.now() + 3_600_000, status: "allowed" }], complete: false });
      ask.finish("This much.", cost);
      await waitFor(() => t.last(id)?.status === "done", "an answer");
    };
    const saved = (key: string) => t.store.getValue<Record<string, unknown>>(key)?.seven_day;
    const shareOf = (id: string) => t.store.listTurnUsage(0).findLast((u) => u.threadId === id)!.shares;
    // The same cost uses 5 points of one plan and 10 of the other, turn about.
    for (const n of [0, 1, 2]) {
      await answer(claude, 0.1, 0.5 + 0.05 * n);
      const before = saved("planUsageCalibration");
      await answer(codex, 0.1, 0.5 + 0.1 * n);
      expect(saved("planUsageCalibration")).toEqual(before);
    }
    expect(shareOf(claude)!.seven_day).toBeCloseTo(0.05, 4);
    expect(shareOf(codex)!.seven_day).toBeCloseTo(0.1, 4);
    const both = [saved("planUsageCalibration"), saved("planUsageCalibration.codex")];
    // An API key's answers never report plan usage.
    await answer(claude, 5);
    expect(shareOf(claude)).toBeNull();
    expect([saved("planUsageCalibration"), saved("planUsageCalibration.codex")]).toEqual(both);
  });

  it("learns what an answer uses of a limit, with or without others beside it", async () => {
    const t = await setup();
    const id = await t.start();
    const other = await t.start();
    const count = () => t.backend["calibrations"].claude!.seven_day!;
    const report = (utilization: number): AgentEvent => ({ type: "plan-usage", windows: [{ id: "seven_day", utilization, resetsAt: Date.now() + 3_600_000, status: "allowed" }], complete: false });
    await t.side.ask(id, "First?");
    t.asks[0]!.hooks.onEvent(report(0.5));
    t.asks[0]!.finish();
    await waitFor(() => t.last(id)?.status === "done", "the answer");
    expect(count()).toMatchObject({ anchor: 0.5, cost: 0 });
    // One beside it never finishes meanwhile.
    await t.side.ask(other, "Beside?");
    for (const utilization of [0.55, 0.6]) {
      await t.side.ask(id, "More?");
      t.asks.at(-1)!.hooks.onEvent(report(utilization));
      t.asks.at(-1)!.finish("One.", 0.1);
      await waitFor(() => t.last(id)?.status === "done", "a measured answer");
    }
    expect(t.store.listTurnUsage(0).findLast((u) => u.threadId === id)).toMatchObject({ costUsd: 0.1, shares: { seven_day: expect.closeTo(0.05) } });
    // What a stopped one spent is never known, so it leaves the count as it was.
    const before = count();
    const stopped = t.side.stop(other);
    t.asks[1]!.exit();
    await stopped;
    expect(count()).toEqual(before);
  });

  it("counts a Codex answer's tokens", async () => {
    const t = await setup({ provider: "codex" });
    const id = await t.start();
    await t.side.ask(id, "First?");
    const insert = vi.spyOn(t.store, "insertCodexRequest").mockReturnValue(true);
    t.asks[0]!.hooks.onEvent({ type: "codex-tokens" } as unknown as AgentEvent);
    expect(insert).toHaveBeenCalledWith(id, { type: "codex-tokens", model: MODELS.codex }, expect.any(Number));
    expect(t.events.at(-1)).toEqual({ type: "codex-tokens-updated" });
    t.asks[0]!.finish();
  });
});

describe("sidePrompt", () => {
  it("says whether the thread is working, so a step it stopped isn't called running", () => {
    const prompt = (status: Thread["status"]) => sidePrompt({ cwd: "/repo", status }, [], "Done?");
    expect(prompt("running")).toContain("the step is still running in the thread");
    expect(prompt("awaiting-approval")).toContain("It's waiting for the user right now");
    expect(prompt("awaiting-approval")).not.toContain("still running");
    for (const status of ["idle", "error"] as const) {
      expect(prompt(status)).toContain("It isn't working right now.");
      expect(prompt(status)).not.toMatch(/interrupted|still running/);
    }
  });

  it("never reads as a command, whatever is asked", () => {
    expect(sidePrompt({ cwd: "/repo", status: "idle" }, [], "/clear")).toMatch(/^From Nimis: [^]*\n\nSide question: \/clear$/);
  });

  it("carries as much of the latest exchanges as fits", () => {
    const earlier = [{ question: "oldest", answer: "a".repeat(20_000) }, { question: "older", answer: "b".repeat(5000) }, { question: "newest", answer: "" }];
    const prompt = sidePrompt({ cwd: "/repo", status: "idle" }, earlier, "Now?");
    expect(prompt).toContain("User: older\nYou: bbb");
    expect(prompt).toContain("User: newest\nYou: (no answer)");
    expect(prompt).not.toContain("oldest");
    expect(sidePrompt({ cwd: "/repo", status: "idle" }, [{ question: "long", answer: "a".repeat(30_000) }], "Now?")).toMatch(/Earlier in this side chat:\n\n…a{24000}\n\nSide question: Now\?$/);
  });
});
