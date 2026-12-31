import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { QuestionMode } from "@shared/dashboard";
import { questionGuidance, questionsChanged } from "@shared/questionGuidance";
import type { Thread } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { inputInstructions } from "./codex/questions";
import { type AgentInput, ASSISTANT_DASHBOARD, DASHBOARD_NOTES, type RunnerHooks, sessionPrompt } from "./runner";
import { setup as pairedDesktops } from "../test/pairedDesktops";

async function setUp() {
  const t = await makeProject({ backend: { scheduleTimer: false } });
  const ready = async (id: string, turns = 1) => {
    await waitFor(() => t.results(id).length === turns && t.statusOf(id) === "idle", "idle");
    return id;
  };
  const start = async (prompt = "hello", parent?: string, permissionMode: Thread["permissionMode"] = "auto") =>
    ready((await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode, fromUser: parent ? undefined : true }, parent)).id);
  const promptOf = (id: string) => sessionPrompt(t.runnerThreads.findLast((r) => r.id === id)!);
  /** Sends a message as the user, and returns what Nimis put ahead of it. */
  const ahead = async (id: string, text: string) => {
    const send = vi.spyOn(t.runners.findLast((_, i) => t.runnerThreads[i].id === id)!, "send");
    const turns = t.results(id).length;
    t.backend.sendUserMessage(id, text);
    await ready(id, turns + 1);
    const input = send.mock.calls[0][0] as AgentInput;
    send.mockRestore();
    return input.preferences;
  };
  return { ...t, ready, start, promptOf, ahead };
}

it("starts sessions with the step for who started the thread, or the thread's own", async () => {
  const t = await setUp();
  const own = await t.start();
  expect(t.promptOf(own)).toContain(questionGuidance("ask", false));
  const note = vi.spyOn(t.backend as unknown as { newQuestionGuidance(...args: unknown[]): string }, "newQuestionGuidance");
  const worker = await t.start("work", own);
  expect(t.promptOf(worker)).toContain(questionGuidance("decide", false));
  // Its first message doesn't repeat that as a change.
  expect(note.mock.results.map((r) => r.value)).toEqual([""]);
  note.mockRestore();
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  t.backend.sendMessage(assistant.id, "hello");
  await t.ready(assistant.id);
  expect(t.promptOf(assistant.id)).toContain(questionGuidance("decide", true));
  // The user's own schedule runs while they're away.
  const { id } = await t.backend.runScheduleNow(t.backend.createSchedule({ projectId: t.project.id, name: "", prompt: "check", when: { kind: "cron", cron: "0 * * * *" },
    threadId: null, workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "low" }).id);
  await t.ready(id);
  expect(t.promptOf(id)).toContain(questionGuidance("decide", false));

  // It stays in its group once its parent is gone, and its own choice wins over the setting.
  await t.backend.deleteThread(own, false);
  expect(t.thread(worker)).toMatchObject({ parentId: null, startedByAgent: true });
  await t.backend.updateSettings({ questionModes: { agents: "dashboard", own: "decide" } });
  expect(t.promptOf(await t.start("another"))).toContain(questionGuidance("decide", false));
  expect(await t.ahead(worker, "go on")).toContain(questionGuidance("dashboard", false));
  t.backend.dashboard.setMode(worker, "ask");
  await t.backend.updateSettings({ questionModes: { agents: "decide", own: "ask" } });
  expect(await t.ahead(worker, "go on")).toContain(questionGuidance("ask", false));
  await expect(t.backend.updateSettings({ questionModes: { agents: "never", own: "ask" } as never })).rejects.toThrow(/how agents ask/);
});

it("tells a running session once when its step changes, with the next message that isn't a command", async () => {
  const t = await setUp();
  const id = await t.start();
  expect(await t.ahead(id, "more")).toBeUndefined();
  t.backend.dashboard.setMode(id, "decide");
  expect(await t.ahead(id, "/review")).toBeUndefined();
  expect(await t.ahead(id, "more")).toMatch(/^From Nimis: How to ask the user things from now on\. This replaces[\s\S]+decidedForNow[\s\S]+Original message follows\.\n\n$/);
  expect(await t.ahead(id, "more")).toBeUndefined();
  // Back to the first step: the note in its history would say otherwise.
  t.backend.dashboard.setMode(id, null);
  expect(await t.ahead(id, "more")).toContain(questionGuidance("ask", false));
  // Changed there and back between messages.
  t.backend.dashboard.setMode(id, "decide");
  t.backend.dashboard.setMode(id, null);
  expect(await t.ahead(id, "more")).toBeUndefined();
});

it("keeps a planning thread's guidance for when it leaves Plan mode", async () => {
  const t = await setUp();
  await t.backend.updateSettings({ questionModes: { agents: "decide", own: "dashboard" } });
  const id = await t.start("plan it", undefined, "plan");
  expect(t.promptOf(id)).toContain("In Plan mode, use native questions instead.");
  await t.backend.setPermissionMode(id, "auto");
  expect(await t.ahead(id, "go")).toBeUndefined();
});

it("lets an agent change the setting only when the user asked", async () => {
  const t = await setUp();
  const id = await t.start();
  vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  const call = async (input: Record<string, unknown>) => {
    const { content: [{ text }], isError } = await nimisMcp(t.backend, id).call("change_settings", input);
    if (isError) throw new Error(text);
    return JSON.parse(text);
  };
  await expect(call({ ownQuestions: "decide" })).rejects.toThrow(/only when the user asked/);
  await expect(call({ questions: "decide", userRequested: true })).rejects.toThrow(/Give threadId/);
  await expect(call({ ownQuestions: "never", userRequested: true })).rejects.toThrow();
  expect(await call({ ownQuestions: "dashboard", userRequested: true })).toMatchObject({ agentQuestions: "decide", ownQuestions: "dashboard" });
  // Changing one group leaves the other.
  expect(await call({ agentQuestions: "ask", userRequested: true })).toMatchObject({ agentQuestions: "ask", ownQuestions: "dashboard" });
  await expect(call({ threadId: id, questions: "decide" })).rejects.toThrow(/only when the user asked/);
  expect(t.thread(id)?.questionMode).toBeNull();
  // Saved for later in Plan mode, and it says so.
  const plan = await t.start("plan it", undefined, "plan");
  expect((await call({ threadId: plan, questions: "decide", userRequested: true })).thread).toMatchObject({ questions: "decide" });
  // Not for a thread that can't be managed from here.
  t.store.updateThread(id, { permissionMode: "plan" });
  await expect(call({ threadId: plan, questions: "ask", userRequested: true })).rejects.toThrow(/plan mode/i);
  t.store.updateThread(id, { permissionMode: "auto" });
  expect((await call({ threadId: id, questions: "decide", userRequested: true })).thread).toMatchObject({ questions: "decide" });
  expect(t.thread(id)?.questionMode).toBe("decide");
  expect((await call({ threadId: id, questions: "default", userRequested: true })).thread).toMatchObject({ questions: "dashboard" });
  expect(t.thread(id)?.questionMode).toBeNull();
});

it("merges a change to one group with one made elsewhere to the other", async () => {
  const t = await setUp();
  const base = { questionModes: t.backend.getSettings().questionModes };
  await t.backend.updateSettings({ questionModes: { agents: "ask", own: "ask" } }, base);
  await t.backend.updateSettings({ questionModes: { agents: "decide", own: "dashboard" } }, base);
  expect(t.backend.getSettings().questionModes).toEqual({ agents: "ask", own: "dashboard" });
});

it.each([false, true])("guides visual decisions only in dashboard modes (assistant=%s)", (assistant) => {
  for (const step of ["dashboard", "decide"] as const) {
    const guidance = questionGuidance(step, assistant);
    expect(guidance).toContain("attach relevant screenshots or images directly in ask_user when available and safe");
    expect(guidance).toContain("question's image for shared context and each relevant option's image for its own preview");
    expect(guidance).toContain("In alt text, describe what to notice");
    expect(guidance).toContain("question and choices clear without images");
    expect(guidance).toContain("updating or asking again with itemId, reattach");
    expect(guidance).toContain("Even fresh tool results can have uncertain image numbers. Never guess");
    expect(guidance).toContain("verified alternative such as a relevant attachment from the message that started this turn");
    expect(guidance).toContain("If requested images remain unavailable, report the blocker instead of asking or reasking without them");
    expect(guidance).toContain("In Plan mode, use native questions instead.");
  }
  expect(questionGuidance("ask", assistant)).toBe("Use native questions for blocking input.");
});

it("never points agents at a tool they don't have", async () => {
  const t = await setUp();
  const id = await t.start();
  // What a session gets with build slots off.
  const tools = nimisMcp(t.backend, id).server().tools.map((tool) => tool.name);
  const texts = [ASSISTANT_DASHBOARD, DASHBOARD_NOTES];
  for (const step of ["ask", "dashboard", "decide"] satisfies QuestionMode[]) {
    // Codex's native questions aren't among these tools.
    texts.push(questionGuidance(step, false), questionGuidance(step, true), inputInstructions(step).replace(/nimis_input|request_user_input/g, ""));
  }
  // Nor are the GitHub API fields passed to gh api.
  const named = texts.flatMap((text) => text.replace(/-f merge_\w+(=\w+)?/g, "").match(/\b(?:[a-z]+_)+[a-z]+\b/g) ?? []);
  expect(named).toEqual(expect.arrayContaining(["ask_user", "mark_ready"]));
  expect(tools).toEqual(expect.arrayContaining(named));
});

it("tells an agent again until a turn has read it", async () => {
  const t = await setUp();
  // A command can come first, with the session's own prompt.
  const id = await t.start("/review");
  t.backend.dashboard.setMode(id, "decide");
  const runner = t.runners.at(-1)!;
  const { onEvent } = (runner as unknown as { hooks: RunnerHooks }).hooks;
  // A turn that never ran, as when Codex refuses to start one.
  const send = vi.spyOn(runner, "send").mockImplementationOnce((_input, uuid) => void setTimeout(() => onEvent({ type: "record", event: { kind: "turn-end", ok: false, unstarted: true, failure: "Refused", durationMs: 0, turns: 0, sessionCostUsd: null, answers: [uuid!] } })));
  t.backend.sendUserMessage(id, "one");
  await waitFor(() => t.statusOf(id) !== "running", "refused turn");
  expect((send.mock.calls[0][0] as AgentInput).preferences).toContain("decidedForNow");
  send.mockRestore();
  // It may have read that one, so going back is news too.
  t.backend.dashboard.setMode(id, null);
  const turns = t.results(id).length;
  const again = vi.spyOn(runner, "send");
  t.backend.sendUserMessage(id, "two");
  await t.ready(id, turns + 1);
  expect((again.mock.calls[0][0] as AgentInput).preferences).toContain(questionGuidance("ask", false));
  again.mockRestore();
  expect(await t.ahead(id, "three")).toBeUndefined();
});

it("tells it again once its history lost the note or has an older one", async () => {
  const t = await setUp();
  const id = await t.start();
  t.store.forgetQuestionNote(id);
  // Nothing in its history to correct: the session's prompt has it.
  expect(await t.ahead(id, "more")).toBeUndefined();
  t.backend.dashboard.setMode(id, "decide");
  expect(await t.ahead(id, "more")).toContain(questionGuidance("decide", false));
  // Kept across a restart.
  expect(t.store.questionNote(id)).toBe("decide");
  // What a compaction does.
  (t.backend as unknown as { afterCompaction(id: string, seq: number): void }).afterCompaction(id, t.store.lastEventSequence(id));
  expect(await t.ahead(id, "more")).toContain(questionGuidance("decide", false));
  expect(await t.ahead(id, "more")).toBeUndefined();

  // A fork's copy of the conversation has the note, perhaps an older one than its parent was last told.
  t.backend.dashboard.setMode(id, null);
  await t.ahead(id, "more");
  const { seq } = t.backend.getEvents(id).findLast(({ event }) => event.kind === "reply")!;
  const send = vi.spyOn(t.backend as unknown as { newQuestionGuidance(...args: unknown[]): string }, "newQuestionGuidance");
  const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "try", workspace: "local", permissionMode: "auto", fork: { threadId: id, seq }, fromUser: true });
  await t.ready(fork.id);
  expect(send.mock.results.at(-1)!.value).toContain(questionGuidance("ask", false));
});

it("tells a running Codex thread how to ask natively along with the change, and Claude nothing about Codex's tool", async () => {
  const t = await setUp();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const claude = await t.start();
  const { id: codex } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto", model: "gpt-6-luna", fromUser: true });
  await t.ready(codex);
  expect(t.thread(codex)?.provider).toBe("codex");
  for (const mode of ["decide", "ask"] as const) {
    for (const id of [claude, codex]) t.backend.dashboard.setMode(id, mode);
    expect(await t.ahead(codex, "more")).toBe(questionsChanged(mode, false, inputInstructions(mode)));
    expect(await t.ahead(claude, "more")).toBe(questionsChanged(mode, false));
  }
});

it("corrects an earlier note after a restart, whatever the new session's prompt says", async () => {
  const t = await setUp();
  const id = await t.start();
  t.backend.dashboard.setMode(id, "decide");
  await t.ahead(id, "more");
  // Back to what it was while the session is closed.
  const restart = async () => {
    await (t.backend as unknown as { stopRunner(id: string): Promise<void> }).stopRunner(id);
    const before = t.runners.length;
    const turns = t.results(id).length;
    return { before, turns };
  };
  t.backend.dashboard.setMode(id, null);
  const { before, turns } = await restart();
  // A command starts the session, with nothing ahead of it.
  t.backend.sendUserMessage(id, "/review");
  await t.ready(id, turns + 1);
  expect(t.runners.length).toBe(before + 1);
  expect(t.promptOf(id)).toContain(questionGuidance("ask", false));
  // The same step as the note has, but the prompt came after it.
  t.backend.dashboard.setMode(id, "decide");
  expect(await t.ahead(id, "more")).toContain(questionGuidance("decide", false));
  t.backend.dashboard.setMode(id, null);
  await restart();
  const send = vi.spyOn(t.backend as unknown as { newQuestionGuidance(...args: unknown[]): string }, "newQuestionGuidance");
  t.backend.sendUserMessage(id, "more");
  await waitFor(() => send.mock.results.length === 1, "sent");
  expect(send.mock.results[0].value).toContain(questionGuidance("ask", false));
  await waitFor(() => t.statusOf(id) === "idle", "idle");
});

it("counts only the last note sent as the one its agent goes by", async () => {
  const t = await setUp();
  const id = await t.start();
  const { onEvent } = (t.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks;
  const end = (ok: boolean, uuid: string) => onEvent({ type: "record", event: { kind: "turn-end", ok, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [uuid] } });
  const sent: string[] = [];
  const send = vi.spyOn(t.runners.at(-1)!, "send").mockImplementation((_input, uuid) => void sent.push(uuid!));
  const startTurn = (t.backend as unknown as { startTurn(id: string, text: string, uuid: string, ...rest: unknown[]): void }).startTurn.bind(t.backend);
  // Changed there, back and there again, with a message each time.
  for (const mode of ["decide", "ask", "decide"] as const) {
    t.backend.dashboard.setMode(id, mode);
    startTurn(id, mode, randomUUID());
  }
  expect(send.mock.calls.map(([input]) => !!(input as AgentInput).preferences)).toEqual([true, true, true]);
  end(true, sent[0]);
  end(true, sent[1]);
  end(false, sent[2]);
  expect(t.store.questionNote(id)).toBe("unknown");
});

it("tells a running assistant its own part along with the change", async () => {
  const t = await setUp();
  const { id } = await t.backend.createAssistant({ permissionMode: "auto" });
  t.backend.sendMessage(id, "hello");
  await t.ready(id);
  t.backend.dashboard.setMode(id, "dashboard");
  expect(await t.ahead(id, "more")).toContain(questionGuidance("dashboard", true));
});

it("tells a running turn once per change, and counts it only once the newest was read", async () => {
  const t = await setUp();
  const id = await t.start();
  const { onEvent } = (t.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks;
  const sent: { ahead: string | undefined; uuid: string }[] = [];
  vi.spyOn(t.runners.at(-1)!, "send").mockImplementation((input, uuid) => void sent.push({ ahead: (input as AgentInput).preferences, uuid: uuid! }));
  const steer = (text: string) => (t.backend as unknown as { sendNow(...args: unknown[]): unknown }).sendNow(id, text, [], { fromUser: true, steer: true });
  t.backend.sendUserMessage(id, "work");
  t.backend.dashboard.setMode(id, "decide");
  steer("one");
  steer("two");
  t.backend.dashboard.setMode(id, "ask");
  steer("three");
  expect(sent.map(({ ahead }) => ahead)).toEqual([undefined, expect.stringContaining(questionGuidance("decide", false)), undefined, expect.stringContaining(questionGuidance("ask", false))]);
  // The turn read the first note, and the second is still to come.
  onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: sent.slice(0, 3).map(({ uuid }) => uuid) } });
  expect(t.store.questionNote(id)).toBe("unknown");
  onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [sent[3].uuid] } });
  expect(t.store.questionNote(id)).toBe("ask");
});

it("doesn't count a note as read when the user stopped its turn", async () => {
  const t = await setUp();
  const id = await t.start();
  const runner = t.runners.at(-1)!;
  const { onEvent } = (runner as unknown as { hooks: RunnerHooks }).hooks;
  let sent = "";
  vi.spyOn(runner, "send").mockImplementation((_input, uuid) => void (sent = uuid!));
  // A stopped turn can still end without an error.
  const interrupt = vi.spyOn(runner, "interrupt").mockImplementation(async () => onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [sent] } }));
  t.backend.dashboard.setMode(id, "decide");
  t.backend.sendUserMessage(id, "work");
  await t.backend.interruptThread(id);
  expect(interrupt).toHaveBeenCalled();
  expect(t.store.questionNote(id)).toBe("unknown");
});

it("doesn't count a note as read when its turn was compacted", async () => {
  const t = await setUp();
  const id = await t.start();
  t.backend.dashboard.setMode(id, "decide");
  const { onEvent } = (t.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks;
  vi.spyOn(t.runners.at(-1)!, "send").mockImplementationOnce((_input, uuid) => void setTimeout(() => {
    (t.backend as unknown as { afterCompaction(id: string, seq: number): void }).afterCompaction(id, t.store.lastEventSequence(id));
    onEvent({ type: "record", event: { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null, answers: [uuid!] } });
  }));
  t.backend.sendUserMessage(id, "one");
  await waitFor(() => t.statusOf(id) === "idle", "compacted turn");
  expect(t.store.questionNote(id)).toBe("unknown");
});

it("keeps optional Codex questions in chat for Ask and Plan even after the setting changes", async () => {
  const t = await setUp();
  await t.backend.updateSettings({ providers: ["codex"] });
  const id = await t.ready((await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex" })).id);
  const { onEvent } = (t.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks;
  const optionalQuestions = [{ title: "Which?", options: ["One", "Two"] }];
  const ask = () => onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Context.", optionalQuestions }] } });
  ask();
  expect(t.backend.latestReply(id)?.optional).toEqual(optionalQuestions);
  t.backend.dashboard.setMode(id, "dashboard");
  t.store.updateThread(id, { permissionMode: "plan" });
  ask();
  expect(t.backend.latestReply(id)?.optional).toEqual(optionalQuestions);
  expect(t.backend.dashboard.snapshot().items).toEqual([]);
  t.store.updateThread(id, { permissionMode: "auto" });
  ask();
  expect(t.backend.dashboard.snapshot().items).toHaveLength(1);
  onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Which?\n- A\n- B", optionalQuestions: [{ title: "Which?", options: ["A", "B"] }] }] } });
  expect(t.backend.dashboard.snapshot().items).toHaveLength(2);
  expect(t.backend.latestReply(id)).toMatchObject({ text: "Which?\n- A\n- B" });
  expect(t.backend.latestReply(id)).not.toHaveProperty("optional");
  const sensitive = "api  key=abcdef123456";
  onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: sensitive, optionalQuestions: [{ title: sensitive }] }] } });
  expect(t.backend.latestReply(id)).toEqual({ at: expect.any(Number), text: expect.stringContaining("private key") });
  expect(t.backend.dashboard.snapshot().items).toHaveLength(2);
});

it("uses the agent default for linked assignments, and keeps Ask for leads without dashboard sharing", async () => {
  const { a, b, x, y } = await pairedDesktops();
  await b.backend.updateSettings({ questionModes: { agents: "decide", own: "decide" } });
  const owner = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  x.submit(owner.id, { request: randomUUID(), action: "start", project: b.project.id, device: y.state().id, text: "one task", reason: "Only there" });
  for (let i = 0; i < 3; i++) await x.poll();
  expect(b.backend.listThreads()).toHaveLength(1);
  const assigned = b.backend.listThreads()[0].id;
  const { id } = await b.backend.createThread({ projectId: b.project.id, prompt: "work", workspace: "local" }, undefined, [], undefined, undefined, { pairedLead: "lead", pairedDevice: "other" });
  await waitFor(() => b.backend.listThreads().every((t) => t.status === "idle"), "idle");
  expect(b.thread(assigned)).toMatchObject({ startedByAgent: true, questionMode: null });
  expect(sessionPrompt(b.runnerThreads.findLast(r => r.id === assigned)!)).toContain(questionGuidance("decide", false));
  b.backend.dashboard.setMode(assigned, "dashboard");
  expect(b.backend.questionStep(b.thread(assigned)!)).toBe("dashboard");
  b.backend.dashboard.setMode(assigned, "ask");
  expect(b.backend.questionStep(b.thread(assigned)!)).toBe("ask");
  {
    const thread = b.thread(id)!;
    expect(thread).toMatchObject({ startedByAgent: true, questionMode: "ask" });
    expect(sessionPrompt(b.runnerThreads.findLast((r) => r.id === thread.id)!)).toContain(questionGuidance("ask", false));
    // Nor can that be changed here, by the user or an agent.
    b.backend.dashboard.setMode(thread.id, "ask");
    for (const mode of [null, "decide"] as const) expect(() => b.backend.dashboard.setMode(thread.id, mode)).toThrow(/linked computer leads/);
  }
  // A refused call saves nothing else it asked for.
  const self = (await b.backend.createThread({ projectId: b.project.id, prompt: "mine", workspace: "local", fromUser: true })).id;
  vi.spyOn(b.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  const refused = await nimisMcp(b.backend, self).call("change_settings", { threadId: id, questions: "decide", ownQuestions: "ask", userRequested: true });
  expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("linked computer leads") }] });
  expect(b.backend.getSettings().questionModes.own).toBe("decide");
  vi.restoreAllMocks();

  // The user's own fork of one is theirs to change.
  await waitFor(() => b.statusOf(self) === "idle", "idle");
  const { seq } = b.backend.getEvents(assigned).findLast(({ event }) => event.kind === "reply")!;
  const fork = await b.backend.createThread({ projectId: b.project.id, prompt: "try", workspace: "local", fork: { threadId: assigned, seq }, fromUser: true });
  expect(b.backend.desktops.inbound(fork.id)).toBe(true);
  b.backend.dashboard.setMode(fork.id, "dashboard");
  expect(b.store.getThread(fork.id)?.questionMode).toBe("dashboard");
  await waitFor(() => b.statusOf(fork.id) === "idle", "fork");
});
