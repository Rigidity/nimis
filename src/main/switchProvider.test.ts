import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { GO_ON_NOTE } from "./turnYields";
import type { Thread } from "@shared/types";
import { FakeRunner, resetFakeUsage } from "../sandbox/fakeRunner";
import { type BackendTestOptions, commit, holdNextTurn, makeBackend, makeProject, sh, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { forkPoints } from "@shared/forks";
import type { AgentInput, RunnerHooks } from "./runner";

const findAgent = () => "/fake/agent";
const CLAUDE = "claude-sonnet-5-6";
const CODEX = "gpt-6-luna";

const words = (input: AgentInput) => (typeof input === "string" ? input : input.text);

/** A project whose sessions record what they're sent and how they start. `broken` sessions exit on their first message. */
async function setup(options: BackendTestOptions = {}) {
  const sent: { provider: string; text: string }[] = [];
  const hooksOf: RunnerHooks[] = [];
  const state = { broken: null as string | null, missing: null as string | null, held: false };
  const runner = (thread: Thread, hooks: RunnerHooks) => {
    if (state.missing === thread.provider) throw new Error("No binary.");
    hooksOf.push(hooks);
    const fake = new FakeRunner(thread, hooks, { timeScale: 0.02, ...options.fake });
    const send = fake.send.bind(fake);
    vi.spyOn(fake, "send").mockImplementation((text, uuid, ...rest) => {
      sent.push({ provider: thread.provider, text: words(text) });
      if (state.broken === thread.provider) hooks.onExit(new Error("Not signed in."));
      else if (!state.held) send(text, uuid, ...rest);
    });
    return fake;
  };
  const t = await makeProject({ ...options, runner, backend: { findAgent, ...options.backend } });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const start = async (prompt = "hello", over: Partial<Parameters<typeof t.backend.createThread>[0]> = {}) => {
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", model: CLAUDE, permissionMode: "bypassPermissions", ...over });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    // The fake reports its own name as the model.
    t.store.updateThread(thread.id, { model: over.model ?? CLAUDE });
    return thread.id;
  };
  const done = (id: string, turns: number) => waitFor(() => t.results(id).length === turns && t.statusOf(id) === "idle", `${turns} turns`);
  /** A lead in the middle of a turn, and its tools. */
  const lead = async () => {
    const id = await start("lead");
    const release = holdNextTurn(t.runners.at(-1)!);
    onTestFinished(release);
    t.backend.sendMessage(id, "work");
    return { id, release, mcp: nimisMcp(t.backend, id) };
  };
  /** Sends a message whose turn stays open until the session ends. */
  const hold = async (id: string) => {
    state.held = true;
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
  };
  const switches = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => (event.kind === "provider-switched" ? [event] : []));
  return { ...t, sent, hooksOf, state, start, done, lead, hold, switches, runner };
}

const last = <T,>(list: T[]) => list.at(-1)!;

// Worktrees and several sessions a test, which takes a while on a busy machine.
describe("continuing a thread on another provider", { timeout: 60_000 }, () => {
  it.each([["claude", CLAUDE, "codex", CODEX], ["codex", CODEX, "claude", CLAUDE]] as const)("moves from %s to %s's sessions with a handoff, in the same worktree and timeline", async (from, model, to, target) => {
    const t = await setup();
    const id = await t.start("Never touch the docs folder", { workspace: "worktree", model, effort: "high", permissionMode: "auto" });
    const before = t.thread(id)!;
    commit(before.cwd, "work.txt", "half\n", "Add the first half");
    writeFileSync(join(before.cwd, "draft.txt"), "rest\n");
    await t.backend.switchProvider(id, { provider: to, model: target });

    const after = t.thread(id)!;
    expect(after).toMatchObject({ provider: to, model: target, effort: "high", permissionMode: "auto", sessionId: null, costUsd: 0, status: "idle",
      cwd: before.cwd, branch: before.branch, worktreePath: before.worktreePath, title: before.title, parentId: before.parentId });
    expect(t.switches(id)).toEqual([{ kind: "provider-switched", from: { provider: from, model }, provider: to, model: target }]);
    // Nothing runs until the next message.
    expect(t.sent).toHaveLength(1);

    t.backend.sendMessage(id, "Finish the second half");
    await t.done(id, 2);
    const seed = last(t.sent);
    expect(seed.provider).toBe(to);
    expect(seed.text).toMatch(/history only[\s\S]*Never touch the docs folder[\s\S]*Finish the second half$/);
    expect(seed.text).toContain(`Branch: ${before.branch} at ${sh(before.cwd, "rev-parse", "--short=7", "HEAD")}`);
    expect(seed.text).toContain("> Add the first half");
    expect(seed.text).toContain("draft.txt");
    // The timeline has the message as the user sent it.
    expect(last(t.backend.getEvents(id).filter((e) => e.event.kind === "user")).event).toMatchObject({ text: "Finish the second half" });

    // Later messages go to the same session, without the handoff.
    const session = t.thread(id)!.sessionId;
    expect(session).not.toBe(before.sessionId);
    t.backend.sendMessage(id, "again");
    await t.done(id, 3);
    expect(last(t.sent).text).toBe("again");
    expect(t.thread(id)!.sessionId).toBe(session);
  });

  it("previews what the thread will get, with the model it last used there", async () => {
    const t = await setup();
    const id = await t.start("hello", { effort: "low", permissionMode: "plan" });
    expect(t.backend.previewProviderSwitch(id, "codex")).toEqual({ model: expect.stringMatching(/^gpt/), blocked: null });
    await t.backend.switchProvider(id, { provider: "codex", effort: "medium" });
    t.backend.sendMessage(id, "hello");
    await t.done(id, 2);
    expect(t.backend.previewProviderSwitch(id, "claude")).toEqual({ model: CLAUDE, blocked: null });
    expect(() => t.backend.previewProviderSwitch(id, "codex")).toThrow(/already runs on Codex/);
    await expect(t.backend.switchProvider(id, { provider: "claude", model: CODEX })).rejects.toThrow(/model/i);
    expect(t.thread(id)?.provider).toBe("codex");
    // The old session is gone for good once the new one has worked: this is a new one.
    await t.backend.switchProvider(id, { provider: "claude" });
    expect(t.thread(id)).toMatchObject({ provider: "claude", model: CLAUDE, sessionId: null });
    expect(last(t.switches(id)).resumed).toBeUndefined();
  });

  it("is refused while the thread is working, waiting, settled, or can't use the provider", async () => {
    const t = await setup({ fake: { backgroundRuns: () => new Promise(() => {}) } });
    const id = await t.start("hello", { permissionMode: "auto" });
    const refused = async (reason: RegExp) => {
      const before = t.thread(id);
      expect(t.backend.previewProviderSwitch(id, "codex").blocked).toMatch(reason);
      await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow(reason);
      expect(t.thread(id)).toEqual(before);
      expect(t.switches(id)).toEqual([]);
    };
    t.backend.sendMessage(id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "an approval");
    await refused(/pending approval or question/);
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    t.backend.sendMessage(id, "slow report");
    await refused(/Wait for the turn to finish/);
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.updateSettings({ providers: ["claude"] });
    await refused(/Codex is turned off/);
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.settleThread(id);
    await refused(/Unsettle this thread/);
    await t.backend.unsettleThread(id);
    // These are moments too short to catch here.
    const b = t.backend as unknown as Record<"resumes" | "compacting" | "forcing" | "changingPermissions" | "pendingStops", { has(id: string): boolean }>;
    for (const [state, reason] of [["resumes", /resuming after a restart/], ["compacting", /Wait for the turn/], ["forcing", /Wait for the turn/], ["changingPermissions", /permission change/], ["pendingStops", /Wait for the turn/]] as const) {
      const spy = vi.spyOn(b[state], "has").mockReturnValue(true);
      await refused(reason);
      spy.mockRestore();
    }
    await t.backend.setPermissionMode(id, "bypassPermissions");
    t.backend.sendMessage(id, "background");
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.previewProviderSwitch(id, "codex").blocked !== null, "background work");
    await refused(/Background work is still running/);
  });

  it("isn't offered for an assistant or a provider that isn't installed", async () => {
    const t = await setup({ backend: { findAgent: (p) => (p === "claude" ? "/fake/agent" : null) } });
    const id = await t.start();
    await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow(/Codex isn't installed/);
    const assistant = await t.backend.createAssistant({});
    await expect(t.backend.switchProvider(assistant.id, { provider: "codex" })).rejects.toThrow(/Settings → Assistant/);
  });

  it("keeps the queue and its pause, and starts the new session with its first message", async () => {
    const t = await setup();
    const id = await t.start();
    t.backend.sendMessage(id, "slow report");
    t.backend.sendMessage(id, "first");
    t.backend.sendMessage(id, "second");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    const { paused } = t.backend.getQueue(id);
    expect(paused).toBeTruthy();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    expect(t.queued(id)).toEqual(["first", "second"]);
    expect(t.backend.getQueue(id).paused).toBe(paused);
    expect(t.sent.filter((s) => s.provider === "codex")).toEqual([]);
    t.backend.resumeQueue(id);
    await waitFor(() => t.queued(id).length === 0 && t.statusOf(id) === "idle", "the queue");
    const [first, second] = t.sent.filter((s) => s.provider === "codex");
    expect(first.text).toMatch(/last turn may have been cut off[\s\S]*first$/);
    expect(second.text).toBe("second");
  });

  it("leaves a queue an agent paused to the user after a switch, there or back", async () => {
    const t = await setup();
    const id = await t.start();
    const { mcp, release } = await t.lead();
    const agents = () => t.store.getValue<{ agents: object }>("queuePauses")!.agents;
    t.backend.sendMessage(id, "slow report");
    t.backend.sendUserMessage(id, "for Claude");
    for (const [provider, model, to] of [["codex", CODEX, "Codex"], ["claude", CLAUDE, "Claude Code"]] as const) {
      // Going back, as if the agent had paused the new provider's queue.
      if (provider === "claude") t.backend["queuePausedBy"].set(id, "agent");
      else await mcp.call("interrupt_thread", { pauseQueue: true, threadId: id });
      await waitFor(() => t.statusOf(id) === "idle", "the stop");
      await t.backend.switchProvider(id, { provider, model });
      expect(agents()).toEqual({});
      expect(t.backend.getQueue(id).paused).toBe(`The thread moved to ${to}. Resume to send these.`);
      const { revision } = JSON.parse((await mcp.call("get_queue", { threadId: id })).content[0].text);
      expect((await mcp.call("resume_queue", { threadId: id, revision })).content[0].text).toMatch(/did not create this pause/);
      expect(t.queued(id)).toEqual(["for Claude"]);
    }
    release();
  });

  it("waits for a resume before sending the new session what a failure left queued", async () => {
    const t = await setup();
    const id = await t.start();
    t.backend.sendMessage(id, "slow apierror");
    t.backend.sendMessage(id, "for claude");
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    expect(t.backend.getQueue(id).paused).toMatch(/continues/);
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    const paused = "The thread moved to Codex. Resume to send these.";
    expect(t.backend.getQueue(id).paused).toBe(paused);
    t.backend.sendMessage(id, "carry on");
    await t.done(id, 3);
    expect(t.queued(id)).toEqual(["for claude"]);
    expect(t.backend.getQueue(id).paused).toBe(paused);
  });

  it("waits for a resume too when the new session fails with nothing to give back", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    // As when its turn was on a thread's news, which is never sent again.
    const goBack = t.store.goBack.bind(t.store);
    vi.spyOn(t.store, "goBack").mockImplementationOnce((...args) => ({ ...goBack(...args)!, restored: [] }));
    await t.hold(id);
    t.backend.sendMessage(id, "next");
    last(t.hooksOf).onExit(new Error("Died."));
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    expect(t.queued(id)).toContain("next");
    expect(t.backend.getQueue(id).paused).toBe("The thread moved to Claude Code. Resume to send these.");
  });

  it("holds a message sent during the switch for the new session", async () => {
    const t = await setup();
    const id = await t.start();
    const switching = t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "meanwhile");
    await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow(/already switching/);
    await switching;
    await t.done(id, 2);
    expect(last(t.sent)).toMatchObject({ provider: "codex", text: expect.stringMatching(/meanwhile$/) });
  });

  it("still knows whose work a note was to go on with when it goes back to the queue", async () => {
    const t = await setup();
    const id = await t.start();
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend["sendNow"](id, GO_ON_NOTE, [], { note: true, directReportAt: 5 });
    await waitFor(() => t.thread(id)!.provider === "claude" && t.queued(id).length === 1, "the return");
    expect(t.store.listQueue(id)[0].origin).toMatchObject({ fromNimis: true, directReportAt: 5 });
  });

  it("goes back to the old session, with the messages queued, when the new one can't start", async () => {
    const t = await setup();
    const id = await t.start();
    const before = t.thread(id)!;
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX, effort: "max" });
    t.backend.sendUserMessage(id, "carry on");
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    expect(t.thread(id)).toMatchObject({ provider: "claude", model: CLAUDE, effort: before.effort, sessionId: before.sessionId, costUsd: before.costUsd, permissionMode: before.permissionMode });
    expect(t.queued(id)).toEqual(["carry on"]);
    expect(t.backend.getQueue(id).paused).toMatch(/didn't answer/);
    expect(last(t.switches(id))).toEqual({ kind: "provider-switched", from: { provider: "codex", model: CODEX }, provider: "claude", model: CLAUDE, resumed: true });
    expect(t.backend.getEvents(id).some(({ event }) => event.kind === "error" && /Codex failed before doing any work, so this thread is back on Claude/.test(event.text) && event.restoredSeqs?.length === 1)).toBe(true);
    // The failure stays visible, as the other provider's.
    expect(t.thread(id)).toMatchObject({ status: "error", error: expect.stringMatching(/^Codex failed before doing any work/) });
    // The old session takes it, as the user's own message and without a handoff.
    t.backend.resumeQueue(id);
    await t.done(id, 2);
    expect(last(t.sent)).toEqual({ provider: "claude", text: "carry on" });
    expect(last(t.backend.getEvents(id).filter((e) => e.event.kind === "user")).event).toMatchObject({ fromUser: true });
    expect(t.thread(id)!.sessionId).toBe(before.sessionId);
    // The model that failed isn't the one to offer next time.
    expect(t.backend.previewProviderSwitch(id, "codex").model).not.toBe(CODEX);
  });

  it.each(["auto", "plan"] as const)("rechecks a delegated prompt after rollback with a %s limit", async mode => {
    const t = await setup();
    const creator = await t.start("owner", { permissionMode: "auto" });
    const id = await t.start("target", { permissionMode: mode });
    const s = t.backend.scheduleTools.createFor(creator, "rollback", {
      projectId: t.project.id, name: "check", prompt: "report", threadId: id, workspace: "local",
      model: CLAUDE, permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" },
    });
    t.state.held = true;
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    await t.backend.runScheduleNow(s.id);
    await waitFor(() => last(t.sent).provider === "codex", "new session");
    if (mode === "plan") t.backend.updateSchedule(s.id, { ...s, permissionMode: mode });
    // A second occurrence queues while the first is still starting.
    await t.backend.runScheduleNow(s.id);
    expect(t.store.listQueue(id)).toHaveLength(1);
    t.state.held = false;
    last(t.hooksOf).onExit(new Error("Not signed in."));
    await waitFor(() => t.thread(id)!.provider === "claude", "rollback");
    t.store.updateThread(id, { permissionMode: "bypassPermissions" });
    t.backend.resumeQueue(id);
    expect(t.backend.getQueue(id).paused).toMatch(/permissions/);
    expect(t.store.listQueue(id)).toHaveLength(1);
    expect(t.store.listQueue(id)[0].origin?.scheduled?.check?.mode).toBe(mode);
    t.store.updateThread(id, { permissionMode: mode });
    t.backend.resumeQueue(id);
    await t.done(id, 2);
    expect(last(t.sent)).toMatchObject({ provider: "claude", text: expect.stringContaining("report") });
  });

  it("sends a queued follow-up once after its owner and paused recipient switch providers", async () => {
    const t = await setup({ backend: { scheduleTimer: false } });
    const owner = await t.backend.createAssistant({ permissionMode: "auto", model: CLAUDE });
    const id = await t.start("first", { permissionMode: "plan" });
    const s = t.backend.createSchedule({
      projectId: t.project.id, name: "check", prompt: "report", threadId: id, workspace: "local",
      model: CLAUDE, permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" },
      route: { assistantId: owner.projectId, primaryId: owner.id, delivery: "thread", provider: owner.provider, targetMode: "plan", condition: "ready" },
    });
    t.backend.pauseForUser(id);
    await t.backend.runScheduleNow(s.id);
    await t.backend.startNewSession(owner.id, CODEX);
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    expect(t.backend.getQueue(id).paused).toBeTruthy();
    await expect(t.backend.runScheduleNow(s.id)).rejects.toThrow(/already queued/);
    t.backend.resumeQueue(id);
    await t.done(id, 2);
    expect(last(t.sent)).toMatchObject({ provider: "codex", text: expect.stringContaining("report") });
    expect(t.thread(id)?.permissionMode).toBe("plan");
    const events = t.backend.getEvents(id).filter(e => e.event.kind === "user" && e.event.scheduled?.id === s.id);
    expect(events).toMatchObject([{ event: { scheduled: { check: { mode: "auto", target: "plan" } } } }]);
    expect(t.store.listQueue(id)).toHaveLength(0);
  });

  it("can resume a recovered idle assistant follow-up once all other work is gone", async () => {
    const t = await setup({ backend: { scheduleTimer: false } });
    const owner = await t.backend.createAssistant({ permissionMode: "auto" });
    const id = await t.start("target", { permissionMode: "auto" });
    const s = t.backend.createSchedule({
      projectId: t.project.id, name: "check", prompt: "report", threadId: id, workspace: "local",
      model: CLAUDE, permissionMode: "auto", effort: "low", when: { kind: "idle" },
      route: { assistantId: owner.projectId, primaryId: owner.id, delivery: "thread", provider: owner.provider, targetMode: "auto", condition: "ready" },
    });
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    await t.backend.runScheduleNow(s.id);
    await waitFor(() => t.thread(id)!.provider === "claude", "rollback");
    t.backend.sendUserMessage(id, "continue");
    await t.done(id, 2);
    t.store.enqueue({ id: "other", threadId: id, text: "later", createdAt: Date.now(), attachments: [] });
    t.backend.resumeQueue(id);
    expect(t.backend.getQueue(id).paused).toMatch(/not ready/);
    t.backend.removeQueuedMessage("other");
    t.backend.resumeQueue(id);
    await t.done(id, 3);
    expect(last(t.sent).text).toContain("report");
    expect(t.store.listQueue(id)).toHaveLength(0);
  });

  it("remembers which unread message one in the queue sends again when it goes back", async () => {
    const t = await setup();
    const id = await t.start();
    t.store.appendEvent(id, { kind: "user", text: "use the dev build", uuid: "u", fromUser: true });
    t.store.appendEvent(id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["u"], unread: ["u"] });
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX, effort: "max" });
    t.backend.resendMessage(id, "u");
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    expect(t.backend.getQueue(id).items.map((m) => m.origin?.resends)).toEqual(["u"]);
    expect(t.store.unreadMessages(id).get("u")?.resent).toBe(false);
    expect(() => t.backend.resendMessage(id, "u")).toThrow(/already waiting in the queue/);
  });

  it("keeps track of the user's answers from the dashboard when it goes back", async () => {
    const t = await setup();
    const id = await t.start();
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX, effort: "max" });
    const body = { kind: "question" as const, question: "Which?", context: "", options: [{ label: "A", consequence: "" }], recommended: "A", why: null, held: "x", carryingOn: null, decided: null };
    const item = t.store.dashboard.add({ body, ...t.backend.dashboard.about(t.thread(id)!) }, Date.now());
    t.backend.dashboard.answer({ id: item.id, revision: 1, choice: "A" });
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    const [message] = t.backend.getQueue(id).items;
    expect(t.store.dashboard.get(item.id)!.answer).toMatchObject({ delivery: "queued", messageId: message.id });
    t.backend.resumeQueue(id);
    await t.done(id, 2);
    expect(t.store.dashboard.get(item.id)!.answer!.delivery).toBe("sent");
    expect(last(t.backend.getEvents(id).filter((e) => e.event.kind === "user")).event).toMatchObject({ dashboardAnswers: [{ itemId: item.id }] });
  });

  it("keeps an answer the user denied from being quoted again when its message goes back", async () => {
    const t = await setup();
    const [lead, id] = [await t.start(), await t.start()];
    const body = { kind: "question" as const, question: "Which?", context: "", options: [], recommended: null, why: null, held: "x", carryingOn: null, decided: null };
    const { id: itemId } = t.store.dashboard.add({ body, ...t.backend.dashboard.about(t.thread(id)!), leadId: lead }, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.backend.sendUserMessage(lead, "Hide it.");
    await t.done(lead, 2);
    t.state.broken = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX, effort: "max" });
    const quote = () => t.backend.dashboardAgents.close(lead, { itemId, as: "answered-in-chat", note: "Hide it." });
    quote();
    t.backend.dashboard.reopen(itemId);
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    expect(t.store.dashboard.answers(itemId)).toMatchObject([{ takenBack: "denied", delivery: "queued", messageId: expect.any(String) }]);
    expect(quote).toThrow("must copy the user's own words exactly");
    expect(t.store.dashboard.get(itemId)).toMatchObject({ state: "open", answer: null });
  });

  it.each(["fail", "apierror"])("goes back when the new session's first turn ends in an error (%s)", async (failure) => {
    const t = await setup();
    const id = await t.start();
    const { sessionId } = t.thread(id)!;
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, failure);
    t.backend.sendMessage(id, "next");
    await waitFor(() => t.thread(id)!.provider === "claude", "the return");
    expect(t.thread(id)).toMatchObject({ model: CLAUDE, sessionId });
    expect(t.queued(id)).toEqual([failure, "next"]);
    expect(t.backend.getQueue(id).paused).toBeTruthy();
    expect(t.switches(id).map((s) => !!s.resumed)).toEqual([false, true]);
    expect(t.sent).toHaveLength(2);
  });

  it("puts back every message sent since in order, with its files and sender, but not a watch report", async () => {
    const t = await setup();
    const id = await t.start();
    const note = { seq: 1, summary: "Earlier instructions", pending: true, kind: "compaction" as const };
    t.store.noteAfterCompaction(id, note.seq, note.summary, true);
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    const file = { id: "f", name: "notes.txt", mediaType: "text/plain", size: 1 } as never;
    t.store.appendEvent(id, { kind: "user", text: "with a file", uuid: "1", fromUser: true, attachments: [file] });
    t.store.appendEvent(id, { kind: "user", text: "news", uuid: "2", watchUpdates: [{ github: "CI failed", warning: true }] });
    t.store.appendEvent(id, { kind: "user", text: "from a thread", uuid: "3", delegatedBy: "lead" });
    t.store.appendEvent(id, { kind: "user", text: "planned", uuid: "4", scheduled: "Nightly", fromNimis: true } as never);
    t.store.enqueue({ id: "later", threadId: id, text: "later", attachments: [], createdAt: Date.now() });
    (t.backend as unknown as { queuePaused: Map<string, string> }).queuePaused.set(id, "Paused");
    await t.backend.switchProvider(id, { provider: "claude" });
    const queue = t.backend.getQueue(id).items;
    expect(queue.map((m) => m.text)).toEqual(["with a file", "from a thread", "planned", "later"]);
    expect(t.store.listQueue(id)[2].origin).toMatchObject({ scheduled: "Nightly", fromNimis: true });
    expect(t.store.continuity(id)).toEqual(note);
    expect(queue[0]).toMatchObject({ fromUser: true, attachments: [file] });
    const authors = (t.backend as unknown as { queueAuthors: Map<string, { sender: string }> }).queueAuthors;
    expect(authors.get(queue[1].id)?.sender).toBe("lead");
    const notice = t.backend.getEvents(id).findLast((e) => e.event.kind === "error")!.event;
    // Closed, so a restart doesn't send them again beside the queue.
    expect(notice).toMatchObject({ text: expect.stringMatching(/Check the watch updates above/), closes: ["1", "2", "3", "4"], restoredSeqs: { length: 3 } });
  });

  it("goes back when the new session can't even be created, or fails with a second message in it", async () => {
    const t = await setup();
    const id = await t.start();
    const { sessionId } = t.thread(id)!;
    const back = async (queued: string[]) => {
      await waitFor(() => t.thread(id)!.provider === "claude" && !t.backend["handoffs"].has(id), "the return");
      expect(t.thread(id)).toMatchObject({ sessionId, status: "error", error: expect.stringMatching(/^Codex failed before doing any work/) });
      expect(t.queued(id)).toEqual(queued);
    };
    t.state.missing = "codex";
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    try {
      t.backend.sendMessage(id, "one");
    } catch (err) {
      expect(err).toMatchObject({ message: "No binary." });
    }
    await back(["one"]);
    t.state.missing = null;
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.state.held = true;
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.steer(id, "two");
    last(t.hooksOf).onExit(new Error("Died."));
    await back(["one", "two"]);
  });

  it("hands what the user said to a session they stopped to the next one", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "slow report, never push");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    // Git failing doesn't stop a switch: the agent can look for itself.
    vi.spyOn(t.backend["changes"], "getChanges").mockRejectedValueOnce(new Error("git failed"));
    await t.backend.switchProvider(id, { provider: "claude" });
    expect(t.thread(id)).toMatchObject({ provider: "claude", sessionId: null });
    expect(t.queued(id)).toEqual([]);
    t.backend.resumeQueue(id);
    t.backend.sendMessage(id, "go on");
    await waitFor(() => t.sent.length === 3 && t.statusOf(id) === "idle", "the next turn");
    expect(last(t.sent)).toMatchObject({ provider: "claude", text: expect.stringMatching(/never push[\s\S]*go on$/) });
  });

  it("stays on the new provider when its first turn fails after calling a tool", async () => {
    const t = await setup();
    const id = await t.start("hello", { permissionMode: "auto" });
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the tool call");
    last(t.hooksOf).onExit(new Error("Died."));
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    // The return would have started by now, so a switch would be refused as one already running.
    expect(t.backend.previewProviderSwitch(id, "claude").blocked).toBeNull();
    expect(t.thread(id)?.provider).toBe("codex");
    expect(t.store.switchedFrom(id)).toBeNull();
  });

  it("stays on the new provider when the thread is settled in its first turn", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    await t.hold(id);
    await t.backend.settleThread(id);
    expect(t.backend["handoffs"].has(id)).toBe(false);
    expect(t.thread(id)).toMatchObject({ provider: "codex" });
    expect(t.queued(id)).toEqual([]);
    expect(t.eventKinds(id).filter((k) => k === "provider-switched")).toHaveLength(1);
  });

  it("changes nothing if the thread is settled during the switch, or its session won't stop", async () => {
    const t = await setup();
    const id = await t.start();
    const runner = last(t.runners);
    const stop = vi.spyOn(runner, "stop").mockRejectedValueOnce(new Error("Won't stop."));
    await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow("Won't stop.");
    stop.mockRestore();
    expect(t.thread(id)).toMatchObject({ provider: "claude" });
    t.backend.sendMessage(id, "still here");
    await t.done(id, 2);
    expect(last(t.sent)).toEqual({ provider: "claude", text: "still here" });
    const switching = t.backend.switchProvider(id, { provider: "codex" });
    const settling = t.backend.settleThread(id);
    await expect(switching).rejects.toThrow(/Unsettle this thread/);
    await settling;
    expect(t.thread(id)?.provider).toBe("claude");
    expect(t.switches(id)).toEqual([]);
  });

  it("ignores what a session it left still reports", async () => {
    const t = await setup();
    const id = await t.start();
    const old = last(t.hooksOf);
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    const before = t.backend.getEvents(id).length;
    old.onEvent({ type: "record", event: { kind: "session", sessionId: "old", model: "old-model" } } as never);
    old.onExit(new Error("Late."));
    expect(t.thread(id)).toMatchObject({ provider: "codex", model: CODEX, sessionId: null, status: "idle", error: null });
    expect(t.backend.getEvents(id)).toHaveLength(before);
  });

  it("stays on the new provider when it fails after getting to work", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "hello");
    await t.done(id, 2);
    t.state.broken = "codex";
    t.backend.sendMessage(id, "more");
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    expect(t.thread(id)?.provider).toBe("codex");
    // An errored thread can still move away from the provider that fails.
    await t.backend.switchProvider(id, { provider: "claude" });
    expect(t.thread(id)).toMatchObject({ provider: "claude", status: "idle", error: null });
    t.backend.resumeQueue(id);
    t.backend.sendMessage(id, "again");
    await t.done(id, 3);
    expect(last(t.sent).text).toMatch(/history only[\s\S]*again$/);
  });

  it("restores the old session when switched back before the new one was used", async () => {
    const t = await setup();
    const id = await t.start();
    const { sessionId } = t.thread(id)!;
    await t.backend.switchProvider(id, { provider: "codex" });
    await t.backend.switchProvider(id, { provider: "claude", effort: "low" });
    expect(t.thread(id)).toMatchObject({ provider: "claude", model: CLAUDE, effort: "low", sessionId });
    t.backend.sendMessage(id, "hello again");
    await t.done(id, 2);
    expect(last(t.sent)).toEqual({ provider: "claude", text: "hello again" });
    expect(t.eventKinds(id)).not.toContain("error");
  });

  it("doesn't go back because the user stopped the new session's first turn", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "slow report");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    // A return would hold this for the old session.
    t.backend.resumeQueue(id);
    t.backend.sendMessage(id, "carry on");
    await waitFor(() => t.sent.length === 3 && t.statusOf(id) === "idle", "the next turn");
    expect(last(t.sent)).toMatchObject({ provider: "codex", text: expect.stringMatching(/carry on$/) });
    expect(t.switches(id)).toHaveLength(1);
  });

  it("doesn't go back when the session the user stopped dies before its turn ends", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    await t.hold(id);
    void t.backend.interruptThread(id);
    last(t.hooksOf).onExit(new Error("Died."));
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    expect(t.backend.previewProviderSwitch(id, "claude").blocked).toBeNull();
    expect(t.thread(id)?.provider).toBe("codex");
    expect(t.queued(id)).toEqual([]);
  });

  it("gives the handoff once to a session that got to work, even if its turn failed", async () => {
    const t = await setup();
    const id = await t.start("hello", { permissionMode: "auto" });
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    await t.hold(id);
    last(t.hooksOf).onEvent({ type: "record", event: { kind: "tool-results", results: [] } } as never);
    last(t.hooksOf).onExit(new Error("Died."));
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    t.state.held = false;
    t.backend.resumeQueue(id);
    t.backend.sendMessage(id, "go on");
    await waitFor(() => t.sent.length === 3 && t.statusOf(id) === "idle", "the next turn");
    expect(t.sent[1].text).toMatch(/history only/);
    expect(last(t.sent)).toEqual({ provider: "codex", text: "go on" });
  });

  it("gives a note again if the steered message carrying it may not have been read", async () => {
    const t = await setup();
    const id = await t.start("hello", { permissionMode: "auto" });
    await t.hold(id);
    t.store.noteAfterCompaction(id, 1, "Never push", true);
    t.steer(id, "also this");
    expect(last(t.sent).text).toMatch(/Never push[\s\S]*also this$/);
    last(t.hooksOf).onEvent({ type: "record", event: { kind: "tool-results", results: [] } } as never);
    last(t.hooksOf).onExit(new Error("Died."));
    await waitFor(() => t.statusOf(id) === "error", "the failure");
    t.state.held = false;
    t.backend.resumeQueue(id);
    t.backend.sendMessage(id, "go on");
    await waitFor(() => t.sent.length === 4 && t.statusOf(id) === "idle", "the next turn");
    expect(last(t.sent).text).toMatch(/Never push[\s\S]*go on$/);
  });

  it("changes nothing if Nimis quits during the switch", async () => {
    const t = await setup();
    const id = await t.start();
    const switching = t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    const refused = expect(switching).rejects.toThrow();
    t.backend.shutdown();
    await refused;
    const u = await makeBackend(t.dir, { runner: t.runner, backend: { findAgent } });
    onTestFinished(() => u.backend.shutdown());
    expect(u.thread(id)?.provider).toBe("claude");
    expect(u.store.switchedFrom(id)).toBeNull();
  });

  it("carries the handoff over a restart, and can still go back", async () => {
    const t = await setup();
    const id = await t.start("Keep the API stable");
    const { sessionId } = t.thread(id)!;
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { runner: t.runner, backend: { findAgent } });
    onTestFinished(() => u.backend.shutdown());
    t.state.broken = "codex";
    u.backend.sendMessage(id, "go on");
    await waitFor(() => u.thread(id)!.provider === "claude", "the return");
    expect(last(t.sent).text).toMatch(/Keep the API stable[\s\S]*go on$/);
    expect(u.thread(id)?.sessionId).toBe(sessionId);
    expect(u.queued(id)).toEqual(["go on"]);
  });

  it("starts a new session for a fork instead of forking its source again", async () => {
    const t = await setup();
    const id = await t.start("Original request", { workspace: "worktree" });
    const forkOf = (threadId: string, seq: number, prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "worktree", permissionMode: "bypassPermissions", fork: { threadId, seq } });
    const [point] = forkPoints(t.backend.getEvents(id));
    await waitFor(() => t.store.turnCommit(id, point.resultSeq) !== null, "the turn's commit");
    const fork = await forkOf(id, point.seq, "Fork request");
    await t.done(fork.id, 1);
    const [old] = forkPoints(t.backend.getEvents(fork.id));
    expect(old).toBeDefined();
    await t.backend.switchProvider(fork.id, { provider: "codex", model: CODEX });
    t.backend.sendMessage(fork.id, "go on");
    await t.done(fork.id, 2);
    expect(last(t.hooksOf).freshSession).toBe(true);
    expect(last(t.sent).text).toMatch(/Original request[\s\S]*Fork request[\s\S]*go on$/);
    expect(t.thread(fork.id)?.forkedFrom?.threadId).toBe(id);
    // Replies from before the switch are in the old provider's session, so they can't be forked now.
    await expect(forkOf(fork.id, old.seq, "again")).rejects.toThrow(/last reply in a turn that finished/);
  });

  it("keeps links, watches, schedules and the parent, and counts each turn for the provider that ran it", async () => {
    resetFakeUsage();
    const t = await setup();
    const { id: parent, mcp, release } = await t.lead();
    const created = await mcp.call("create_thread", { prompt: "hello", workspace: "local", model: CLAUDE, watch: ["finished"] });
    expect(created.isError, created.content[0].text).toBeFalsy();
    const { id } = JSON.parse(created.content[0].text) as { id: string };
    await t.done(id, 1);
    await t.backend.addLink(id, "https://github.com/acme/app/pull/3", "implementing");
    const schedule = await t.backend.createSchedule({ projectId: t.project.id, name: "Later", prompt: "check", when: { kind: "once", at: Date.now() + 1e8 }, threadId: id, workspace: "local", model: CLAUDE, permissionMode: "auto", effort: "medium" });
    const kept = () => {
      const { links, parentId } = t.thread(id)!;
      return { links, parentId, watching: t.store.watching(parent).map((w) => w.threadId), schedule: t.backend.listSchedules().find((s) => s.id === schedule.id) };
    };
    const reply = () => t.store.finalReply(id, t.store.lastSuccessfulEnd(id)!);
    const [before, final] = [kept(), reply()];
    expect(final).toBeTruthy();
    expect(before).toMatchObject({ parentId: parent, links: [expect.anything()], watching: [id] });
    const switching = t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    const send = await mcp.call("send_message", { threadId: id, text: "now", delivery: "idleOnly" });
    expect(send).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/switching sessions/) }] });
    await switching;
    expect(kept()).toEqual(before);
    // What a lead reviews and settles by.
    expect(reply()).toEqual(final);
    release();
    const news = () => t.sent.filter((s) => s.text.includes(id) && /finished/.test(s.text)).length;
    await waitFor(() => news() === 1 && t.statusOf(parent) === "idle", "news of the first turn");
    t.backend.sendMessage(id, "hello");
    await t.done(id, 2);
    await waitFor(() => news() === 2 && t.statusOf(parent) === "idle", "news of the turn after the switch");
    // And when it's the lead that moves.
    await t.backend.switchProvider(parent, { provider: "codex", model: CODEX });
    t.backend.sendMessage(id, "hello");
    await waitFor(() => news() === 3, "news for the lead's new session");
    expect(t.sent.findLast((s) => s.text.includes(id))!.provider).toBe("codex");
    await t.done(id, 3);
    expect(kept()).toEqual(before);
    await t.backend.runScheduleNow(schedule.id);
    await t.done(id, 4);
    expect(last(t.sent.filter((s) => s.text.includes("check")))).toMatchObject({ provider: "codex" });
    expect(t.store.listTurnUsage(0).filter((u) => u.threadId === id).map((u) => u.provider)).toEqual(["claude", "codex", "codex", "codex"]);
  });

  it("moves off a provider stopped at its usage limit, and says why the queue it paused still waits", async () => {
    resetFakeUsage();
    const t = await setup();
    const id = await t.start("hello", { permissionMode: "auto" });
    await t.backend.updateSettings({ usageStopPercent: 40 });
    t.backend.sendMessage(id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "an approval");
    t.backend.sendMessage(id, "held");
    await t.backend.createThread({ projectId: t.project.id, prompt: "burn", workspace: "local", model: CLAUDE });
    await waitFor(() => /weekly usage limit/.test(t.backend.getQueue(id).paused ?? "") && t.statusOf(id) === "idle", "the usage stop");
    await t.backend.switchProvider(id, { provider: "codex", model: CODEX });
    expect(t.backend.getQueue(id).paused).toBe("The thread moved to Codex. Resume to send these.");
    // Not the other way: the provider it left is still stopped.
    expect(t.backend.previewProviderSwitch(id, "claude").blocked).toMatch(/stopped at its usage limit/);
    t.backend.resumeQueue(id);
    await waitFor(() => t.queued(id).length === 0 && t.statusOf(id) === "idle", "the queue");
    expect(last(t.sent)).toMatchObject({ provider: "codex", text: expect.stringMatching(/held$/) });
  });
});
