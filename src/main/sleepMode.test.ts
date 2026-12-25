// Sleep mode: until it's turned off, agents carry on without the user and alerts wait, except wake-up alarms.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { BackendEvent, PermissionMode } from "@shared/types";
import { makeBackend, makeProject, waitFor, withhold } from "../test/helpers";
import { createHandlers } from "./api";
import { nimisMcp } from "./mcp";
import type { Classified, SafetyCheck, UserOnly } from "./runner";
import type { WakeRequest } from "./wake";

const HOUR = 60 * 60_000;
const BEDTIME = new Date(2026, 0, 1, 23).getTime();

async function setUp() {
  const clock = { now: BEDTIME };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const wake = vi.fn(async (_request: WakeRequest, accepted: () => void) => (accepted(), "started" as const));
  const backend = { fetch, wake, now: () => clock.now, scheduleTimer: false };
  const t = await makeProject({ backend });
  await t.backend.updateSettings({ ntfyTopic: "test", wakeAlarms: true });
  const start = (prompt: string, permissionMode: PermissionMode = "auto") =>
    t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode });
  const idle = async (prompt = "hello", mode?: PermissionMode) => {
    const { id } = await start(prompt, mode);
    await waitFor(() => t.statusOf(id) === "idle" && t.results(id).length === 1, "the turn to finish");
    return id;
  };
  const sleep = () => t.backend.updateSettings({ sleepingSince: 1 });
  const wakeUp = () => t.backend.updateSettings({ sleepingSince: null });
  /** A tool call's request, as a session makes it. Settles only if Nimis answers it. */
  const ask = (threadId: string, toolName: string, how: { input?: Record<string, unknown>; safety?: SafetyCheck; userOnly?: UserOnly; agentId?: string; classified?: Classified } = {}) => {
    const toolUseId = randomUUID();
    const answered = t.backend["requestApproval"](threadId, toolName, how.input ?? {}, toolUseId, undefined, new AbortController().signal, how.agentId, how.safety ?? null, how.userOnly ?? false, undefined, undefined, how.classified);
    return { toolUseId, answered };
  };
  const waiting = () => t.backend.pendingApprovals().map((r) => r.toolName);
  const questions = () => t.backend.dashboard.snapshot().items.map((i) => (i.body.kind === "question" ? i.body.question : ""));
  const phone = () => fetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { message: string }).message);
  return { ...t, clock, fetch, wake, start, idle, sleep, wakeUp, ask, waiting, questions, phone, options: { backend } };
}
const alerts = (events: BackendEvent[]) => events.flatMap((e) => (e.type === "thread-attention" ? [e] : []));

it("moves questions to the dashboard, asked before or after, and lets their threads finish", async () => {
  const t = await setUp();
  const before = await t.start("ask me a question", "bypassPermissions");
  await waitFor(() => t.waiting().length === 1, "the question");
  const own = t.questions().length;
  await t.sleep();
  expect(t.waiting()).toEqual([]);
  expect(t.questions().length).toBe(own + 2);
  const after = await t.start("ask me a question", "plan");
  await waitFor(() => t.statusOf(before.id) === "idle" && t.statusOf(after.id) === "idle" && t.results(after.id).length === 1, "both turns to finish");
  expect(t.questions().length).toBe(own + 4);
  // Never stopped for it, and it's answered from the dashboard like any other.
  expect(t.events.filter((e) => e.type === "approval-requested" && e.request.threadId === after.id)).toEqual([]);
  const item = t.backend.dashboard.snapshot().items.find((i) => i.threadId === after.id)!;
  expect(t.backend.dashboard.answer({ id: item.id, revision: item.revision, choice: null, note: "Day.js" }).status).toBe("done");
  await waitFor(() => t.results(after.id).length === 2, "the answer's turn");
  await t.backend.shutdown();
});

it("sends a sub-agent's question back to the agent that started it, and holds a private thread's", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.sleep();
  const input = { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] };
  expect(await t.ask(id, "AskUserQuestion", { input, agentId: "sub" }).answered).toMatchObject({ allow: false, later: true, message: expect.stringMatching(/away/) });
  expect(t.questions()).toEqual([]);
  const hidden = withhold(t.store, await t.idle());
  void t.ask(hidden.id, "AskUserQuestion", { input }).answered;
  expect(t.questions()).toEqual([]);
  expect(t.backend["hasPendingApproval"](hidden.id)).toBe(true);
  // Also one that was already open when they went to bed.
  await t.wakeUp();
  await t.sleep();
  expect(t.questions()).toEqual([]);
  // One Nimis can't show isn't run without an answer.
  void t.ask(id, "AskUserQuestion", { input: { questions: [] } }).answered;
  expect(t.waiting()).toEqual(["AskUserQuestion"]);
  await t.backend.shutdown();
});

it("allows ordinary approvals in Auto and says so, and leaves the rest to the user", async () => {
  const t = await setUp();
  const [auto, plan] = [await t.idle(), await t.idle("hello", "plan")];
  // What was on screen when they went to bed is still theirs.
  void t.ask(auto, "Bash", { input: { command: "early" } }).answered;
  await t.sleep();
  expect(t.waiting()).toEqual(["Bash"]);
  t.backend.pendingApprovals().forEach((r) => t.backend.resolveApproval(r.id, false));

  const ran = t.ask(auto, "Bash", { input: { command: "npm test" } });
  expect(await ran.answered).toEqual({ allow: true, input: { command: "npm test" } });
  expect(t.backend.getEvents(auto).map((e) => e.event)).toContainEqual({ kind: "auto-answered", toolUseId: ran.toolUseId, allowed: true, asleep: true });
  expect(t.waiting()).toEqual([]);

  for (const safety of ["check", "sandbox", "wide-removal"] as const) void t.ask(auto, safety, { safety }).answered;
  for (const userOnly of ["rule", "classifier", true] as const) void t.ask(auto, String(userOnly), { userOnly }).answered;
  const reserved = ["mcp__nimis__create_schedule", "mcp__nimis__relaunch_nimis"];
  for (const tool of reserved) void t.ask(auto, tool).answered;
  // What Claude's own check kept blocking isn't ordinary either.
  void t.ask(auto, "curl", { classified: true }).answered;
  void t.ask(plan, "Edit").answered;
  expect(t.waiting()).toEqual(["check", "sandbox", "wide-removal", "rule", "classifier", "true", ...reserved, "curl", "Edit"]);
  // Awake again, everything asks.
  await t.wakeUp();
  void t.ask(auto, "Bash").answered;
  expect(t.waiting().at(-1)).toBe("Bash");
  await t.backend.shutdown();
});

it("doesn't widen what a thread led from a linked computer may do, and leaves its questions to its lead", async () => {
  const t = await setUp();
  const id = await t.idle();
  t.store.setSetting(`pairedLead:${id}`, { device: "other", owner: "lead" });
  await t.sleep();
  void t.ask(id, "Bash").answered;
  void t.ask(id, "AskUserQuestion", { input: { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] } }).answered;
  expect(t.waiting()).toEqual(["Bash", "AskUserQuestion"]);
  expect(t.questions()).toEqual([]);
  await t.backend.shutdown();
});

it("holds results, requests and phone messages for one catch-up, across a restart", async () => {
  const t = await setUp();
  await t.sleep();
  const done = await t.idle();
  await t.backend.notifyUser(done, { message: "routine" }, true);
  await t.backend.notifyUser(done, { message: "urgent", priority: "high" });
  expect(await t.backend.notifyUser(done, { message: "asked for" }, false, true)).toMatch(/Sleep mode is on/);
  expect(alerts(t.events)).toEqual([]);
  expect(t.fetch).not.toHaveBeenCalled();
  // Linked computers are told the same.
  const paired = (id: string) => t.backend.attention.paired(t.thread(id)!, String(t.thread(id)!.attentionAt), t.backend.getSettings());
  expect(paired(done)).toBe(false);
  await t.backend.shutdown();
  const next = await makeBackend(t.dir, t.options);
  expect(next.backend.getSettings().sleepingSince).toBe(BEDTIME);
  await next.backend.updateSettings({ sleepingSince: null });
  expect(alerts(next.events)).toMatchObject([{ recap: expect.stringContaining("ready for review") }]);
  await waitFor(() => t.fetch.mock.calls.length === 1, "the phone's catch-up");
  expect(t.phone()[0].split("\n").sort()).toEqual(["asked for", "routine", "urgent"]);
  await next.backend.updateSettings({ sleepingSince: null });
  expect(alerts(next.events)).toHaveLength(1);
  await next.backend.shutdown();
});

it("describes a request that's still waiting in the catch-up", async () => {
  const t = await setUp();
  await t.sleep();
  const done = await t.idle();
  void t.ask(await t.idle(), "rm", { safety: "check" }).answered;
  await t.wakeUp();
  expect(alerts(t.events)).toMatchObject([{ recap: expect.stringMatching(/ready for review[\s\S]*waiting for input|waiting for input[\s\S]*ready for review/) }]);
  expect(t.backend.attention.paired(t.thread(done)!, String(t.thread(done)!.attentionAt), t.backend.getSettings())).toBe("recap");
  await t.backend.shutdown();
});

it("keeps what Focus held through the night and goes back to Focus", async () => {
  const t = await setUp();
  await t.backend.updateSettings({ attentionMode: "focus" });
  const id = await t.idle();
  await t.sleep();
  expect(alerts(t.events)).toEqual([]);
  void t.ask(await t.idle(), "rm", { safety: "check" }).answered;
  await t.wakeUp();
  // Focus alerts for a request and still holds results.
  expect(alerts(t.events).map((e) => e.recap)).toEqual([expect.stringMatching(/waiting for input$/)]);
  expect(t.backend.getSettings().attentionMode).toBe("focus");
  await t.backend.updateSettings({ attentionMode: "normal" });
  expect(alerts(t.events)).toHaveLength(2);
  expect(alerts(t.events)[1].members?.map((m) => m.threadId)).toEqual([id]);
  await t.backend.shutdown();
});

it("keeps an urgent message for the catch-up through the thread's later turns", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.sleep();
  await t.backend.notifyUser(id, { message: "routine" }, true);
  await t.backend.notifyUser(id, { message: "urgent", priority: "high" });
  t.backend.sendMessage(id, "carry on");
  await waitFor(() => t.results(id).length === 2, "a later turn");
  await t.wakeUp();
  await waitFor(() => t.fetch.mock.calls.length === 1, "the phone's catch-up");
  // Routine news of an earlier turn is out of date, as in Focus.
  expect(t.phone()).toEqual(["urgent"]);
  await t.backend.shutdown();
});

it("keeps an urgent message whatever happens to the request its thread waits on, or if its window is left open", async () => {
  const t = await setUp();
  const [cancelled, answered, open] = [await t.idle(), await t.idle(), await t.idle()];
  await t.sleep();
  const controller = new AbortController();
  void t.backend["requestApproval"](cancelled, "Bash", {}, randomUUID(), undefined, controller.signal, undefined, "sandbox");
  void t.ask(answered, "Bash", { safety: "sandbox" }).answered;
  for (const id of [cancelled, answered, open]) await t.backend.notifyUser(id, { message: id, priority: "high" });
  controller.abort();
  t.backend.markThreadSeen(open);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  await t.wakeUp();
  await waitFor(() => t.fetch.mock.calls.length === 1, "the phone's catch-up");
  for (const id of [cancelled, answered, open]) expect(t.phone()[0]).toContain(id);
  await t.backend.shutdown();
});

it("drops a proposal's phone message once it's decided, and one read in quiet hours after waking", async () => {
  const t = await setUp();
  const [proposing, read] = [await t.idle(), await t.idle()];
  await t.sleep();
  void t.backend["requestApproval"](proposing, "mcp__nimis__propose_worker_role", {}, randomUUID(), undefined, new AbortController().signal, undefined, null, true, { draft: {} } as never);
  t.backend["announceProposal"](proposing, "Worker role proposal");
  await t.backend.notifyUser(read, { message: "read", priority: "high" });
  await t.backend.updateSettings({ phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
  const held = () => t.store.getValue<{ entries: { line: string }[] }>("deferredPhoneUpdates")?.entries.length ?? 0;
  expect(held()).toBe(2);
  await t.wakeUp();
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
  t.backend.markThreadSeen(read);
  t.backend["phoneDigest"].refresh();
  expect(held()).toBe(0);
  expect(t.phone()).toEqual([]);
  await t.backend.shutdown();
});

it("carries on once the calls the user went to bed on are answered or gone", async () => {
  const t = await setUp();
  const id = await t.idle();
  const two = new AbortController();
  void t.ask(id, "One").answered;
  void t.backend["requestApproval"](id, "Two", {}, randomUUID(), undefined, two.signal);
  await t.sleep();
  // One asked since doesn't count.
  void t.ask(id, "Later", { safety: "sandbox" }).answered;
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  void t.ask(id, "Bash").answered;
  expect(t.waiting()).toEqual(["Two", "Later", "Bash"]);
  two.abort();
  expect(await t.ask(id, "Bash").answered).toMatchObject({ allow: true });
  await t.backend.shutdown();
});

it("leaves the rest to the user when they answer one of several calls they went to bed on", async () => {
  const t = await setUp();
  const id = await t.idle();
  void t.ask(id, "One").answered;
  void t.ask(id, "Two").answered;
  await t.sleep();
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  await t.backend.shutdown();
  const { backend } = await makeBackend(t.dir, t.options);
  void backend["requestApproval"](id, "Two", {}, randomUUID(), undefined, new AbortController().signal);
  expect(backend.pendingApprovals().map((r) => r.toolName)).toEqual(["Two"]);
  await backend.shutdown();
});

it("leaves a call the user went to bed on to them, also when a restart has its thread ask again", async () => {
  const t = await setUp();
  const [id, other] = [await t.idle(), await t.idle()];
  void t.ask(id, "Bash").answered;
  await t.sleep();
  await t.backend.shutdown();
  const { backend } = await makeBackend(t.dir, t.options);
  const ask = (thread: string) => backend["requestApproval"](thread, "Bash", {}, randomUUID(), undefined, new AbortController().signal);
  expect(await ask(other)).toMatchObject({ allow: true });
  void ask(id);
  expect(backend.pendingApprovals().map((r) => r.threadId)).toEqual([id]);
  // It may have waited on more than the one they answer, which nothing says any more.
  backend.resolveApproval(backend.pendingApprovals()[0].id, true);
  void ask(id);
  expect(backend.pendingApprovals().map((r) => r.threadId)).toEqual([id]);
  // Until they turn it off.
  await backend.updateSettings({ sleepingSince: null });
  backend.resolveApproval(backend.pendingApprovals()[0].id, true);
  await backend.updateSettings({ sleepingSince: 1 });
  expect(await ask(id)).toMatchObject({ allow: true });
  await backend.shutdown();
  expect(backend.getSettings().sleepingSince).not.toBeNull();
  expect(await ask(id)).toMatchObject({ allow: true });
  await backend.shutdown();
});

it("asks again as soon as the user is back, however long linked computers take, and can be turned on again meanwhile", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.sleep();
  let reply = () => {};
  vi.spyOn(t.backend.desktops, "prepareCatchUp").mockReturnValueOnce(new Promise((resolve) => { reply = () => resolve((() => []) as never); }));
  const waking = t.wakeUp();
  void t.ask(id, "Bash").answered;
  expect(t.waiting()).toEqual(["Bash"]);
  t.clock.now += 1000;
  await t.sleep();
  reply();
  await waking;
  expect(t.backend.getSettings().sleepingSince).toBe(BEDTIME + 1000);
  expect(await t.ask(await t.idle(), "Bash").answered).toMatchObject({ allow: true });
  await t.wakeUp();
  expect(t.backend.getSettings().sleepingSince).toBeNull();
  await t.backend.shutdown();
});

it("still ends when another change that would end it fails meanwhile", async () => {
  const t = await setUp();
  await t.sleep();
  let reply = () => {};
  vi.spyOn(t.backend.desktops, "prepareCatchUp").mockReturnValueOnce(new Promise((resolve) => { reply = () => resolve((() => []) as never); }));
  const waking = t.wakeUp();
  await expect(t.backend.updateSettings({ sleepingSince: null, commitInstructions: 1 as never })).rejects.toThrow(/characters/);
  reply();
  await waking;
  expect(t.backend.getSettings().sleepingSince).toBeNull();
  await t.backend.shutdown();
});

it("keeps the latest choice about notifications, however long linked computers take", async () => {
  const t = await setUp();
  await t.sleep();
  let reply = () => {};
  vi.spyOn(t.backend.desktops, "prepareCatchUp").mockReturnValueOnce(new Promise((resolve) => { reply = () => resolve((() => []) as never); }));
  const letting = t.backend.updateSettings({ sleepAlerts: true });
  await t.backend.updateSettings({ sleepAlerts: false });
  reply();
  await letting;
  expect(t.backend.getSettings()).toMatchObject({ sleepingSince: BEDTIME, sleepAlerts: false });
  await t.backend.shutdown();
});

it("still rings a wake-up alarm, phone backup included, whatever mode its thread is in", async () => {
  const t = await setUp();
  const early = t.ask(await t.idle("hello", "plan"), "mcp__nimis__wake_user");
  await t.sleep();
  // Also one that was waiting when they went to bed.
  expect(await early.answered).toMatchObject({ allow: true });
  for (const mode of ["auto", "plan", "bypassPermissions"] as const) {
    const id = await t.idle("hello", mode);
    // Asked about first where the mode does, which mustn't wait for the user it's meant to wake.
    expect(await t.ask(id, "mcp__nimis__wake_user").answered).toMatchObject({ allow: true });
    const { isError } = await nimisMcp(t.backend, id).call("wake_user", { requestId: mode, message: "The build passed." });
    expect(isError).toBeFalsy();
  }
  expect(t.wake).toHaveBeenCalledTimes(3);
  expect(t.phone()).toEqual(Array(3).fill("Time to wake up. Open Nimis on your computer for details."));
  // Codex leaves whatever it asks in Plan to the user, which for Claude means a rule or limit of theirs.
  const plan = await t.idle("hello", "plan");
  void t.ask(plan, "mcp__nimis__wake_user", { userOnly: true }).answered;
  expect(t.waiting()).toEqual(["mcp__nimis__wake_user"]);
  // Claude's own check hands what it blocked to a person, which also counts as needing them, unless a rule does too.
  expect(await t.ask(await t.idle(), "mcp__nimis__wake_user", { userOnly: true, classified: "only" }).answered).toMatchObject({ allow: true });
  void t.ask(plan, "mcp__nimis__wake_user", { userOnly: true, classified: true }).answered;
  expect(t.waiting()).toHaveLength(2);
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const codex = (await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "plan", provider: "codex" })).id;
  expect(await t.ask(codex, "mcp__nimis__wake_user", { userOnly: true }).answered).toMatchObject({ allow: true });
  void t.ask(codex, "Bash", { userOnly: true }).answered;
  // Not past the user's own rule about it, or a safety check.
  void t.ask(await t.idle(), "mcp__nimis__wake_user", { userOnly: "rule" }).answered;
  void t.ask(await t.idle(), "mcp__nimis__wake_user", { safety: "check" }).answered;
  expect(t.waiting()).toEqual(["mcp__nimis__wake_user", "mcp__nimis__wake_user", "Bash", "mcp__nimis__wake_user", "mcp__nimis__wake_user"]);
  await t.backend.shutdown();
});

it("stays on whatever the user does, until they turn it off", async () => {
  const t = await setUp();
  const api = createHandlers(t.backend, {} as never);
  const id = await t.idle();
  await t.sleep();
  t.clock.now += 12 * HOUR;
  await api.sendMessage(id, "from the park");
  await waitFor(() => t.results(id).length === 2, "the reply");
  void t.ask(id, "Bash", { userOnly: "rule" }).answered;
  api.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  expect(t.backend.getSettings().sleepingSince).toBe(BEDTIME);
  expect(await t.ask(id, "Bash").answered).toMatchObject({ allow: true });
  await t.wakeUp();
  expect(t.backend.getSettings().sleepingSince).toBeNull();
  await t.backend.shutdown();
});

it("lets notifications through if the user chose to, also while it's on, and still answers for them", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.sleep();
  t.events.length = 0;
  await t.idle();
  await t.backend.notifyUser(id, { message: "held", priority: "high" });
  expect(t.phone()).toEqual([]);
  expect(alerts(t.events)).toEqual([]);
  await expect(t.backend.updateSettings({ sleepAlerts: "yes" as never })).rejects.toThrow(/on or off/);
  await t.backend.updateSettings({ sleepAlerts: true });
  expect(t.events.findLast((e) => e.type === "settings-changed")?.attention).toMatchObject({ sleepingSince: BEDTIME, sleepAlerts: true });
  await waitFor(() => t.phone().length === 1, "what was held");
  expect(alerts(t.events)).toMatchObject([{ recap: expect.stringContaining("ready for review") }]);
  expect(await t.backend.notifyUser(id, { message: "asked for" }, false, true)).toBe("Sent.");
  expect(t.phone()).toEqual([expect.stringContaining("held"), "asked for"]);
  t.events.length = 0;
  await t.idle();
  await waitFor(() => alerts(t.events).length === 1, "the result's alert");
  // Nothing else about sleep mode changes.
  expect(await t.ask(id, "Bash").answered).toMatchObject({ allow: true });
  const own = t.questions().length;
  await t.start("ask me a question");
  await waitFor(() => t.questions().length === own + 2, "the questions");
  // Turned off again, they wait again.
  await t.backend.updateSettings({ sleepAlerts: false });
  expect(await t.backend.notifyUser(id, { message: "later" }, false, true)).toMatch(/Sleep mode is on/);
  expect(t.phone()).toHaveLength(2);
  await t.backend.shutdown();
});

it("leaves what waited to the user, and moves their questions, also with notifications let through", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.backend.updateSettings({ sleepAlerts: true });
  void t.ask(id, "One").answered;
  const own = t.questions().length;
  await t.start("ask me a question");
  await waitFor(() => t.waiting().length === 2, "the question");
  await t.sleep();
  expect(t.waiting()).toEqual(["One"]);
  expect(t.questions().length).toBe(own + 2);
  void t.ask(id, "Two").answered;
  expect(t.waiting()).toEqual(["One", "Two"]);
  await t.backend.shutdown();
});

it("leaves a thread the user went to bed on to them when another thread's agent answers it", async () => {
  const t = await setUp();
  const [lead, id] = [await t.idle(), await t.idle()];
  t.backend.watchThread(lead, id, ["needs-input"]);
  await t.backend.updateSettings({ bypassAsks: "approve" });
  void t.ask(id, "check", { safety: "check" }).answered;
  await t.sleep();
  t.backend.answerForThread(lead, id, t.backend.pendingApprovals()[0].id, { allow: false });
  void t.ask(id, "check", { safety: "check" }).answered;
  void t.ask(id, "Bash").answered;
  expect(t.waiting()).toEqual(["check", "Bash"]);
  await t.backend.shutdown();
});

it("answers safety and sandbox checks in Auto as the setting for bypass says, and nothing else that's the user's", async () => {
  const t = await setUp();
  const [auto, plan, left, led] = [await t.idle(), await t.idle("hello", "plan"), await t.idle(), await t.idle()];
  t.store.setSetting(`pairedLead:${led}`, { device: "other", owner: "lead" });
  void t.ask(left, "left").answered;
  await t.backend.updateSettings({ bypassAsks: "approve" });
  // Not while sleep mode is off.
  void t.ask(auto, "awake", { safety: "check" }).answered;
  await t.sleep();
  t.backend.resolveApproval(t.backend.pendingApprovals().find((r) => r.toolName === "awake")!.id, true);
  const checks = ["check", "sandbox", "wide-removal"] as const;
  for (const safety of checks) expect(await t.ask(auto, safety, { safety }).answered).toMatchObject({ allow: true });
  await t.backend.updateSettings({ bypassAsks: "reject" });
  for (const safety of checks) {
    const { toolUseId, answered } = t.ask(auto, safety, { safety });
    expect(await answered).toMatchObject({ allow: false, bypassDenied: true, message: expect.stringMatching(/while the user is away/) });
    expect(t.backend.getEvents(auto).map((e) => e.event)).toContainEqual({ kind: "auto-answered", toolUseId, allowed: false });
  }
  await t.backend.updateSettings({ bypassAsks: "approve", providers: ["claude", "codex"] });
  // Codex leaves its sandbox requests in Auto to the user, and others a rule of theirs may have caused.
  const codex = (await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto", provider: "codex" })).id;
  expect(await t.ask(codex, "ApplyPatch", { safety: "sandbox", userOnly: true }).answered).toMatchObject({ allow: true });
  const waits = ["left"];
  const wait = (id: string, name: string, how: Parameters<typeof t.ask>[2]) => { waits.push(name); void t.ask(id, name, how).answered; };
  wait(auto, "ruled", { safety: "sandbox", userOnly: true });
  wait(auto, "rule", { userOnly: "rule" });
  wait(auto, "blocked", { classified: true });
  wait(auto, "blocked check", { safety: "check", classified: true });
  wait(auto, "mcp__nimis__relaunch_nimis", { safety: "check" });
  wait(auto, "mcp__nimis__create_schedule", { safety: "check" });
  wait(codex, "command", { userOnly: true });
  wait(plan, "plan", { safety: "check" });
  wait(led, "led", { safety: "check" });
  wait(left, "bedtime", { safety: "check" });
  expect(t.waiting()).toEqual(waits);
  await t.backend.shutdown();
});

it("starts by this computer's clock, once, and takes only on or off", async () => {
  const t = await setUp();
  const id = await t.idle();
  await t.sleep();
  t.clock.now += HOUR;
  void t.ask(id, "check", { safety: "check" }).answered;
  await t.sleep();
  expect(t.backend.getSettings().sleepingSince).toBe(BEDTIME);
  // What waits by then isn't what waited when it was turned on.
  expect(await t.ask(id, "Bash").answered).toMatchObject({ allow: true });
  expect(t.events.findLast((e) => e.type === "settings-changed")?.attention).toMatchObject({ sleepingSince: BEDTIME });
  await expect(t.backend.updateSettings({ sleepingSince: "yes" as never })).rejects.toThrow(/on or off/);
  await t.backend.shutdown();
});

it("opens no server form while the user sleeps, and holds what a session says Claude's own check asks about", async () => {
  const elicit = vi.fn(async () => undefined);
  let hooks!: import("./runner").RunnerHooks;
  const { FakeRunner } = await import("../sandbox/fakeRunner");
  const t = await makeProject({ backend: { elicit }, runner: (thread, h) => new FakeRunner(thread, (hooks = h), { timeScale: 0.02 }) });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "idle", "idle");
  const form = { server: "s", message: "m", fields: [{ name: "token", label: "Token", type: "string", required: true, sensitive: true }] } as never;
  // One an agent could answer stays open to it.
  const early = new AbortController();
  const answerable = { server: "s", message: "m", fields: [{ name: "why", label: "Why", type: "string", required: true }] } as never;
  const open = hooks.elicit!(answerable, early.signal);
  await t.backend.updateSettings({ sleepingSince: 1 });
  const forms = () => Object.values(t.backend["approvals"].pendingFormIds()).flat();
  expect(forms()).toHaveLength(1);
  elicit.mockClear();
  // Also one asked for meanwhile, though no window opens for it.
  const later = hooks.elicit!(answerable, early.signal);
  expect(forms()).toHaveLength(2);
  expect(elicit).not.toHaveBeenCalled();
  early.abort();
  await Promise.all([open, later]);
  // A session says when Claude's own check wants a person, and that waits.
  const ask = (classified: boolean) => hooks.requestApproval("Bash", {}, randomUUID(), undefined, new AbortController().signal, undefined, null, false, classified);
  expect(await ask(false)).toMatchObject({ allow: true });
  void ask(true);
  expect(t.backend.pendingApprovals().map((r) => r.toolName)).toEqual(["Bash"]);
  elicit.mockClear();
  const controller = new AbortController();
  const reply = hooks.elicit!(form, controller.signal);
  controller.abort();
  expect(await reply).toMatchObject({ action: expect.stringMatching(/cancel|decline/) });
  expect(elicit).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("lets an agent turn it on only with the user's own yes outside bypass, and off when asked", async () => {
  const t = await setUp();
  const [auto, bypass] = [await t.idle(), await t.idle("hello", "bypassPermissions")];
  vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  const call = async (id: string, input: Record<string, unknown>) => {
    const { content: [{ text }], isError } = await nimisMcp(t.backend, id).call("change_settings", input);
    if (isError) throw new Error(text);
    return JSON.parse(text) as { sleepMode: boolean };
  };
  for (const change of [{ sleepMode: true }, { sleepNotifications: true }]) await expect(call(auto, change)).rejects.toThrow(/userRequested/);
  for (const allow of [false, true]) {
    const asked = call(auto, { sleepMode: true, userRequested: true });
    await waitFor(() => t.waiting().length === 1, "the user's yes");
    expect(t.backend.getSettings().sleepingSince).toBeNull();
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, allow);
    if (allow) expect(await asked).toMatchObject({ sleepMode: true });
    else await expect(asked).rejects.toThrow(/not approved/);
  }
  expect(await call(auto, { sleepMode: false, userRequested: true })).toMatchObject({ sleepMode: false });
  expect(await call(bypass, { sleepMode: true, userRequested: true })).toMatchObject({ sleepMode: true });
  // Already on, so nothing more to allow.
  expect(await call(auto, { sleepMode: true, wakeAlarms: true, userRequested: true })).toMatchObject({ sleepMode: true });
  expect(await call(auto, { sleepNotifications: true, userRequested: true })).toMatchObject({ sleepMode: true, sleepNotifications: true });
  expect(t.backend.getSettings().sleepAlerts).toBe(true);
  await t.backend.shutdown();
});
