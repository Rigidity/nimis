// "Hide from other computers", checked from both sides. A linked desktop must find nothing of a hidden
// thread: not in a list, by its id, through its agents, or in what Nimis writes about it in threads that
// are visible. A phone connected to the computer that owns it sees and controls it as usual.
import { referenceText } from "@shared/messageRefs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import type { DesktopRequest } from "@shared/desktop";
import type { StoredEvent, Thread } from "@shared/types";
import { withSenderNote } from "@shared/threadRefs";
import { frameWatchNote } from "@shared/watchNote";
import { STALE_DECISION } from "@shared/workDecision";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeProject, waitFor } from "../test/helpers";
import { call as httpCall, events as httpEvents, freePort, pair } from "../test/pairedClient";
import { setup } from "../test/pairedDesktops";
import { createHandlers } from "./api";
import { handleAgentRequest } from "./pairedAgents";
import { nimisMcp, type NimisToolName } from "./mcp";
import { RemoteAccess, type CallTable } from "./remote";
import type { RunnerHooks } from "./runner";

const TITLE = "Sentinel heron plans";
const WORDS = "sentinelHeronPrompt";

/** Two linked desktops: x (on a) looks at y (on b). `wire` is everything b sent to a, before it's sealed. */
async function linked() {
  const t = await setup();
  const { a, b, x, y } = t;
  const wire: string[] = [];
  type Dispatch = { dispatch(peer: unknown, channel: string, body: unknown): Promise<unknown> };
  const [owner, viewer] = [y, x] as unknown as [Dispatch, Dispatch];
  const [answer, take] = [owner.dispatch.bind(y), viewer.dispatch.bind(x)];
  owner.dispatch = async (...args) => {
    try {
      const reply = await answer(...args);
      wire.push(JSON.stringify(reply) ?? "");
      return reply;
    } catch (error) {
      wire.push(String(error));
      throw error;
    }
  };
  viewer.dispatch = (peer, channel, body) => {
    wire.push(JSON.stringify(body));
    return take(peer, channel, body);
  };
  t.hold.a = true;
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  await waitFor(() => t.sessions.has(lead.id), "lead active");
  const tool = async (name: NimisToolName, input: Record<string, unknown>) => {
    const result = await t.sessions.get(lead.id)!.nimis.call(name, input);
    return { error: !!result.isError, text: (result.content[0] as { text: string }).text };
  };
  const target = () => ({ device: x.state().device!, trustId: x.state().trustId!, grant: x.state().directory?.grant ?? "" });
  const ask = (request: DesktopRequest) => x.ui({ op: "thread", ...target(), request });
  const human = (method: "getEvents" | "resolveApproval", args: unknown[]) =>
    x.ui({ op: "human", device: y.state().id, trustId: x.state().trustId!, method, args } as Parameters<typeof x.ui>[0]);
  const start = async (prompt: string, title: string, from?: string, extra: { hideFromComputers?: boolean } = {}) => {
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt, title, permissionMode: "auto", ...extra }, from);
    return id;
  };
  const idle = (id: string) => waitFor(() => b.statusOf(id) === "idle", "idle thread");
  return { ...t, wire, lead: lead.id, tool, ask, human, start, idle };
}

it("gives a linked desktop nothing of a hidden thread, by any route", async () => {
  const { b, x, y, wire, tool, ask, human, start, idle } = await linked();
  const visible = await start("hello", "Visible work");
  const secret = await start(`${WORDS} tool`, TITLE, undefined, { hideFromComputers: true });
  await waitFor(() => b.backend.pendingApprovals().some(r => r.threadId === secret), "approval");
  await idle(visible);
  b.backend.createSchedule({ ...scheduleFor(b.project.id), name: "Heron schedule", threadId: secret });
  const quoted = referenceText({ threadId: secret, seq: 1, title: TITLE, author: "the user", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text: WORDS });
  const shown = b.backend.createSchedule({ ...scheduleFor(b.project.id), name: "Visible schedule", prompt: `Follow up on ${quoted}`, threadId: visible });
  // Left without a name, it's named after its prompt.
  const unnamed = b.backend.createSchedule({ ...scheduleFor(b.project.id), name: "", prompt: `${quoted} each day`, threadId: visible });
  expect(unnamed.name).toBe("[quoted message] each day");
  // One it set up for a visible thread, and one of the user's that last ran in it.
  const planned = { ...b.store.getSchedule(shown.id)!, id: randomUUID(), name: "Heron plan" };
  b.store.saveSchedule(planned);
  b.store.delegateSchedule(planned.id, secret, "auto", "plan");
  b.store.saveSchedule({ ...b.store.getSchedule(shown.id)!, lastThreadId: secret });
  wire.length = 0;

  // What arrives without asking for the thread.
  await x.poll();
  await y.poll();
  const directory = x.state().directory!;
  expect(directory.threads.map(t => t.id)).toEqual([visible]);
  expect(directory.approvals).toEqual([]);
  const { view } = await x.ui({ op: "view", device: y.state().id, trustId: x.state().trustId! });
  expect(view!.threads.map(t => t.id)).toEqual([visible]);
  expect(view!.approvals).toEqual([]);
  const listed = await tool("list_threads", {});
  expect(listed.text).toContain(visible);
  const device = x.pairedThreads().find(t => t.thread.id === visible)!.device;
  const schedules = await tool("list_schedules", { device, projectId: b.project.id });
  expect(schedules.error, schedules.text).toBe(false);
  expect(schedules.text).toContain(shown.id);
  expect(schedules.text).toContain("Follow up on [Quoted a message from a thread hidden from this computer]");
  expect(wire.join("\n")).toContain("Visible work");
  const passive = [...wire, JSON.stringify(x.state()), listed.text, schedules.text].join("\n");
  for (const word of [secret, TITLE, WORDS, "Heron schedule", "Heron plan"]) expect(passive).not.toContain(word);

  // Asked for by its id, as if it didn't exist.
  const missing = randomUUID();
  expect(await ask({ kind: "read", id: secret, after: 0 })).toEqual({ missingThread: true });
  const operation = () => ({ operation: randomUUID(), revision: "0".repeat(64) });
  for (const request of [
    { kind: "changes" }, { kind: "diff", section: "committed", path: "README.md", untracked: false },
    { kind: "changes", turn: 1 }, { kind: "diff", section: "committed", path: "README.md", untracked: false, turn: 1 },
    { kind: "queue", ...operation(), text: "hi" }, { kind: "interrupt", ...operation() },
    { kind: "pause", ...operation() }, { kind: "resume", ...operation() },
    { kind: "sidebar", ...operation(), command: { action: "settle" } },
  ]) {
    const refusal = async (id: string) => {
      const error = await ask({ ...request, ...("operation" in request && { operation: randomUUID() }), id } as DesktopRequest).then(() => null, (e: Error) => e.message);
      // Refused by the owner, not for how it was asked.
      expect(error, request.kind).toMatch(/unavailable/);
      return error;
    };
    expect(await refusal(secret), request.kind).toBe(await refusal(missing));
  }
  const events = (id: string) => human("getEvents", [id, null]).then(() => null, (e: Error) => e.message);
  expect(await events(secret)).toMatch(/unavailable/);
  expect(await events(missing)).toBe(await events(secret));
  await expect(human("resolveApproval", [b.backend.pendingApprovals()[0].id, true])).rejects.toThrow(/expired/);
  const named = (text: string, id: string) => text.replaceAll(id, "ID");
  const calls: [NimisToolName, Record<string, unknown>][] = [
    ["get_thread", {}], ["get_events", {}], ["search_thread", { query: WORDS }], ["get_queue", {}], ["get_changes", {}], ["list_tasks", {}],
    ["send_message", { text: "hi" }], ["watch_thread", { events: ["finished"] }], ["interrupt_thread", { pauseQueue: true }], ["settle_thread", { userRequested: true }],
    ["rename_thread", { title: "Mine" }],
  ];
  for (const [name, args] of calls) {
    const [there, nowhere] = [await tool(name, { ...args, threadId: secret }), await tool(name, { ...args, threadId: missing })];
    expect(there.error, name).toBe(true);
    expect(named(there.text, secret), name).toBe(named(nowhere.text, missing));
  }
  // Each way of naming a thread, refused in the same words as for one that isn't there.
  const { projectId, prompt, name: label } = scheduleFor(b.project.id);
  for (const input of [(threadId: string) => ({ ...scheduleFor(projectId), threadId }), (primaryId: string) => ({ projectId, prompt, name: label, threadId: null, primaryId, workspace: "local", delivery: "assistant", condition: "ready", when: { kind: "cron", cron: "@daily" } })])
    for (const userRequested of [true, undefined]) {
      const schedule = (id: string) => tool("create_schedule", { device, requestId: randomUUID(), userRequested, input: input(id) });
      const [there, nowhere] = [await schedule(secret), await schedule(missing)];
      expect(there.error).toBe(true);
      expect(there.text).toMatch(/^(Choose an active|Follow-up destination unavailable)/);
      expect(there.text).not.toContain(secret);
      expect(there.text).toBe(nowhere.text);
    }
  const own = b.backend.listSchedules().find(s => s.threadId === secret)!;
  for (const target of [own, planned]) for (const [name, args] of [["update_schedule", { input: scheduleFor(b.project.id) }], ["set_schedule_paused", { paused: true }], ["set_schedule_paused", { paused: false }], ["run_schedule_now", {}], ["delete_schedule", {}]] as const)
    for (const asked of name === "run_schedule_now" ? [{}] : [{}, { userRequested: true }]) {
      const attempt = (id: string) => tool(name, { device, id, expectedUpdatedAt: target.updatedAt, ...asked, ...args });
      const there = await attempt(target.id);
      expect(there.error, name).toBe(true);
      expect(there, name).toEqual(await attempt(missing));
    }
  expect(b.backend.listSchedules()).toHaveLength(4);
  // Nor can an agent there hide one it sees, or learn that another is hidden.
  const hide = (threadId: string) => tool("change_settings", { threadId, hideFromComputers: false, userRequested: true });
  expect(await hide(visible)).toEqual({ error: true, text: expect.stringMatching(/^That thread is on .*only with threads on this desktop/) });
  expect(await hide(secret)).toEqual(await hide(missing));
  expect([visible, secret].map((id) => b.thread(id)!.hideFromComputers)).toEqual([null, true]);
  // Its alert stays for this computer and the phone.
  const cleared = b.events.length;
  const dismiss = (id: string) => y["dispatch"](y["peers"].get(x.state().id)!, "human", { op: "dismiss", id, stamp: y.alertStamp(id, "approval:" + b.backend.pendingApprovals()[0].id) });
  const grouped = (y as unknown as { data: { group?: unknown } }).data;
  grouped.group ??= {};
  const dropped = vi.spyOn(y, "dismiss").mockReturnValue(undefined);
  await dismiss(secret);
  expect(dropped).not.toHaveBeenCalled();
  await dismiss(visible);
  expect(dropped).toHaveBeenCalledOnce();
  expect(b.events.slice(cleared).filter(e => e.type === "paired-clear")).toEqual([]);
  for (const word of [TITLE, WORDS]) expect(wire.join("\n")).not.toContain(word);
  expect(b.thread(secret)).toMatchObject({ title: TITLE, settledAt: null });
  expect(b.queued(secret)).toEqual([]);
  expect(b.store.watching(secret, true)).toEqual([]);
});

it("keeps a hidden thread out of what Nimis writes in visible threads", async () => {
  const { b, x, wire, ask, human, tool, start, idle } = await linked();
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  const child = await start("hello", "Visible child", secret);
  expect(b.thread(child)!.hideFromComputers).toBe(true);
  b.backend.setHideFromComputers(child, false);
  await idle(child);
  b.store.setWatch(child, secret, ["finished"], Date.now());
  const line = `Watched thread ${secret} "${TITLE}" finished its turn.`;
  const append = (event: StoredEvent["event"]) => b.store.appendEvent(child, event);
  append({ kind: "user", text: withSenderNote("please continue", secret), delegatedBy: secret });
  append({ kind: "user", text: frameWatchNote([line]), fromNimis: true } as StoredEvent["event"]);
  const long = append({ kind: "user", text: frameWatchNote([line, `Garden report. ${"row ".repeat(2000)}report ends`]), fromNimis: true } as StoredEvent["event"]);
  append({ kind: "reply", blocks: [{ type: "tool", id: "read", name: "mcp__nimis__get_thread", input: { threadId: secret } }, { type: "tool", id: "list", name: "mcp__nimis__list_threads", input: {} }] });
  append({ kind: "tool-results", results: [{ toolId: "read", text: `{"title":"${TITLE}"}`, isError: false }, { toolId: "list", text: `[{"id":"${secret}","title":"${TITLE}"}]`, isError: false }] });
  append({ kind: "imported", message: { kind: "user", text: `Typed in a terminal. ${referenceText({ threadId: secret, seq: 1, title: TITLE, author: "the user", sent: "today", text: "hello" })}` } });
  append({ kind: "reply", blocks: [{ type: "text", text: "All done here." }] });
  wire.length = 0;

  const check = async () => {
    await x.poll();
    const row = x.state().directory!.threads.find(t => t.id === child)!;
    expect(row).toMatchObject({ title: "Visible child", parentId: null });
    const { events, conversation } = await ask({ kind: "read", id: child, after: 0 });
    expect(conversation!.thread.parentId).toBeNull();
    expect(JSON.stringify(events)).toContain("please continue");
    expect(JSON.stringify(events)).toContain("All done here.");
    await human("getEvents", [child, null]);
    expect(wire.join("\n")).toContain("please continue");
    expect((await tool("get_thread", { threadId: child })).error).toBe(false);
    expect((await tool("get_events", { threadId: child })).text).toContain("All done here.");
    expect(JSON.parse((await tool("get_events", { threadId: child })).text).items[1]).toMatchObject({ from: "imported", text: expect.stringContaining("Typed in a terminal.") });
    expect((await tool("search_thread", { threadId: child, query: TITLE })).text).not.toContain(TITLE);
    // Following a long message to its end shows no more than its excerpt.
    let page = JSON.parse((await tool("get_events", { threadId: child, beforeSeq: long.seq + 1, limit: 1 })).text).items[0], text = "";
    while (page.read_message) text += (page = JSON.parse((await tool("read_message", { threadId: child, ...page.read_message })).text)).text;
    expect(text).toContain("report ends");
    for (const word of [secret, TITLE]) expect(text).not.toContain(word);
    for (const word of [secret, TITLE]) expect(wire.join("\n")).not.toContain(word);
  };
  await check();
  // The computer that has it keeps everything.
  expect(JSON.stringify(b.backend.getEvents(child))).toContain(secret);
  expect(b.thread(child)!.parentId).toBe(secret);
  // Notes about it outlive it.
  await b.backend.deleteThread(secret, false);
  expect(b.thread(secret)).toBeUndefined();
  await check();
  // Turns are listed by the start of the message that began them.
  b.backend["deliverMessage"](child, `From Nimis: ${line}`, { note: true, unsnooze: false });
  await waitFor(() => b.results(child).length === 2, "a turn begun by news of it");
  await b.backend.turnsRecorded();
  expect(b.backend.turnChanges(child)[0].prompt).toContain(secret);
  expect((await ask({ kind: "read", id: child, after: 0 })).conversation!.turns!.map(turn => turn.prompt))
    .toEqual(["From Nimis: About a thread hidden from this computer.", "hello"]);
});

it("keeps what a hidden thread's PRs took out of usage and reports in visible threads", async () => {
  const PRS = 7331733173317331; // Longer than any run of digits in a random ID, which can contain a short one.
  const { b, x, ask, start, idle } = await linked();
  const visible = await start("hello", "Visible work");
  await idle(visible);
  const append = (event: StoredEvent["event"]) => b.store.appendEvent(visible, event);
  append({ kind: "reply", blocks: [{ type: "tool", id: "usage", name: "mcp__nimis__get_usage", input: {} }, { type: "tool", id: "cut", name: "mcp__nimis__get_usage", input: {} }, { type: "tool", id: "report", name: "mcp__nimis__record_pr_outcome", input: { pr: "acme/heron#1", reviewRounds: 2 } },
    { type: "tool", id: "waiting", name: "mcp__nimis__get_thread", input: {} }] });
  // Another thread's report that waits for approval, as get_thread really shows it.
  const { hooks } = b.runners[0] as unknown as { hooks: RunnerHooks };
  void hooks.requestApproval("mcp__nimis__record_pr_outcome", { pr: "acme/heron#2", reviewRounds: 9 }, "waiting", undefined, new AbortController().signal);
  void hooks.requestApproval("mcp__nimis__mark_ready", { pr: "acme/heron#3", changed: "It", tested: "All" }, "note", undefined, new AbortController().signal);
  await waitFor(() => b.backend.pendingApprovals().length === 2, "the approvals");
  const waiting = await nimisMcp(b.backend, visible).call("get_thread", { threadId: visible });
  expect(waiting.content[0].text).toContain("acme/heron#2");
  expect(waiting.content[0].text).toContain("Nimis · mark_ready");
  append({ kind: "tool-results", results: [{ toolId: "usage", text: JSON.stringify({ plans: "limits", mergedPrs: { models: [{ prs: PRS }] } }), isError: false },
    { toolId: "cut", text: `{"mergedPrs":{"models":[{"prs":${PRS}`, isError: false }, // can't be read, so none of it shows
    { toolId: "report", text: "Recorded for acme/heron#1.", isError: false },
    { toolId: "waiting", text: waiting.content[0].text, isError: false }] });
  const shown = async () => {
    await x.poll();
    return JSON.stringify((await ask({ kind: "read", id: visible, after: 0 })).events);
  };
  for (const part of [String(PRS), "limits", "acme/heron#1", "acme/heron#2"]) expect(await shown()).toContain(part);
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  const check = async () => {
    const text = await shown();
    expect(text).toContain("limits");
    for (const part of [String(PRS), "mergedPrs", "acme/heron"]) expect(text).not.toContain(part);
  };
  await check();
  await b.backend.deleteThread(secret, false);
  await check();
});

it("keeps the dashboard's calls and answers in visible threads out of linked desktops while a thread is hidden", async () => {
  const { b, x, ask, start, idle } = await linked();
  const visible = await start("hello", "Visible work");
  await idle(visible);
  const question = "Should the heron list stay?";
  const append = (event: StoredEvent["event"]) => b.store.appendEvent(visible, event);
  const dashboardAnswers = [{ answerId: "a", itemId: "i", kind: "answer" as const, question, answer: "Yes, the heron one" }];
  append({ kind: "reply", blocks: [{ type: "tool", id: "asked", name: "mcp__nimis__ask_user", input: { question } }, { type: "tool", id: "listed", name: "mcp__nimis__list_dashboard", input: {} },
    { type: "tool", id: "closed", name: "mcp__nimis__close_item", input: { itemId: "i", as: "answered-in-chat", note: "Keep the heron" } }] });
  append({ kind: "tool-results", results: [{ toolId: "asked", text: "Recorded heron", isError: false }, { toolId: "listed", text: "A heron list", isError: false }, { toolId: "closed", text: "Closed heron", isError: false }] });
  append({ kind: "user", text: `From Nimis: the user replied from the dashboard.\n\nQuestion: ${question}`, dashboardAnswers });
  b.store.enqueue({ id: "queued", threadId: visible, text: `From Nimis: the user replied from the dashboard.\n\n${question} again`, attachments: [], createdAt: 1, fromUser: false, origin: { dashboard: dashboardAnswers } });
  // One the user edited there doesn't say what it is any more.
  b.store.enqueue({ id: "edited", threadId: visible, text: "Keep the edited heron", attachments: [], createdAt: 2, fromUser: false, origin: { dashboard: dashboardAnswers } });
  // Other tools quote both, as get_thread really shows them.
  const { hooks } = b.runners[0] as unknown as { hooks: RunnerHooks };
  const quote = async (id: string) => {
    const { content: [{ text }] } = await nimisMcp(b.backend, visible).call("get_thread", { threadId: visible });
    append({ kind: "reply", blocks: [{ type: "tool", id, name: "mcp__nimis__get_thread", input: {} }] });
    append({ kind: "tool-results", results: [{ toolId: id, text: text!, isError: false }] });
    return text;
  };
  expect(await quote("answered")).toContain(`Question: ${question}`);
  for (let i = 0; i < 12; i++) append({ kind: "reply", blocks: [{ type: "text", text: "Working." }] });
  void hooks.requestApproval("mcp__nimis__ask_user", { question: "May the heron wait?" }, "waiting", undefined, new AbortController().signal, "helper");
  await waitFor(() => b.backend.pendingApprovals().length === 1, "the call's approval");
  expect(await quote("asking")).toContain("May the heron wait?");
  // An edited answer that was sent, and an update about a thread that asks.
  append({ kind: "user", text: "Keep the sent heron", directEdit: true, dashboardAnswers });
  expect(await quote("sent")).toContain("Keep the sent heron");
  for (let i = 0; i < 12; i++) append({ kind: "reply", blocks: [{ type: "text", text: "Working." }] });
  append({ kind: "user", text: `From Nimis: Updates\n- "Worker" finished. It waits for the user's answer on the dashboard: "May a heron nest?" (item i).`, fromNimis: true });
  expect(await quote("update")).toContain("May a heron nest?");
  const shown = async () => {
    await x.poll();
    return JSON.stringify(await ask({ kind: "read", id: visible, after: 0 }));
  };
  const before = await shown();
  for (const part of ["Recorded heron", "A heron list", "Keep the heron", "Closed heron", "Keep the edited heron", "May the heron wait?", `Question: ${question}`, `${question} again`]) expect(before).toContain(part);
  // Linked desktops have no dashboard, so they're never given the answers' parts, only that a message has some.
  expect(before).toContain('"dashboardAnswers":[]');
  expect(before).not.toMatch(/"dashboardAnswers":\[[^\]]|"answerId"/);
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  expect(await shown()).not.toContain("heron");
  expect(await shown()).toMatch(/The text isn't shown on linked computers while a thread is hidden\.[^}]*"dashboardAnswers":\[\]/);
  await b.backend.deleteThread(secret, false);
  expect(await shown()).not.toContain("heron");
});

it("keeps what Nimis writes about the dashboard in visible threads out of linked desktops too", async () => {
  const { b, x, ask, start, idle, wire } = await linked();
  const [lead, relies] = [await start("hello", "Lead"), await start("hello", "Relies")];
  await Promise.all([idle(lead), idle(relies)]);
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  const body = {
    kind: "question" as const, question: "Should the heron list stay?", context: "The heron plan.", options: ["Keep heron", "Hide heron"].map((label) => ({ label, consequence: "" })),
    recommended: "Keep heron", why: "Herons.", held: "Heron work", carryingOn: null, decided: null,
  };
  const decided = { ...body, held: null, decided: { costNow: "x", costLater: null, until: "never" as const, reached: null, step: null, reliedOnBy: [{ label: "Heron nest", threadId: relies }], instructed: false } };
  const add = (threadId: string, what: typeof body | typeof decided) => b.store.dashboard.add({ body: what, ...b.backend.dashboard.about(b.thread(threadId)!) }, Date.now()).id;
  // A lead hears that its worker waits.
  const { id: worker } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "slow", title: "Worker", permissionMode: "auto" }, lead, ["finished"]);
  add(worker, body);
  await waitFor(() => b.backend.getEvents(lead).some((e) => e.event.kind === "user" && e.event.text.includes("heron")), "the news");
  await idle(lead);
  // A thread is started for a hidden one that's gone, and another hears that its choice changed.
  const item = add(secret, decided);
  await b.backend.deleteThread(secret, false);
  b.backend.dashboard.answer({ id: item, revision: 1, choice: "Hide heron" });
  const started = await b.backend.dashboard.start(item);
  await Promise.all([idle(started.id), idle(relies)]);
  expect(b.backend.getEvents(relies).some((e) => e.event.kind === "user" && e.event.text.includes("Heron nest"))).toBe(true);
  // Even one that wasn't about it: its title would say what was asked.
  const unrelated = await start("hello", "Gone");
  await idle(unrelated);
  const other = add(unrelated, body);
  await b.backend.deleteThread(unrelated, false);
  b.backend.dashboard.answer({ id: other, revision: 1, choice: "Hide heron" });
  const { id: titled } = await b.backend.dashboard.start(other);
  await idle(titled);
  // One the user took back.
  const chat = add(relies, body);
  b.store.dashboard.setDelivery([b.store.dashboard.answer(chat, 1, { kind: "chat", choice: null, note: "heron", device: null, client: null }, 1).item.answer!.id], "sent");
  b.backend.dashboard.reopen(chat);
  await idle(relies);
  wire.length = 0;
  await x.poll();
  // Not the replies, where the fake agent repeats all it's told: those are the visible threads' own words.
  const told: string[] = [];
  for (const id of [lead, relies, worker]) told.push(...(await ask({ kind: "read", id, after: 0 })).events!.flatMap(({ event }) => event.kind === "user" ? [event.text, JSON.stringify(event.watchUpdates ?? [])] : []));
  for (const id of [started.id, titled]) expect(await ask({ kind: "read", id, after: 0 })).toEqual({ missingThread: true });
  expect(told.join()).toContain("It waits for the user's answer on the dashboard.");
  expect(told.filter((text) => text.startsWith("From Nimis: this is about the user's dashboard."))).toHaveLength(2);
  expect(told.join()).not.toMatch(/heron/i);
});

it("takes a thread off a linked desktop when hidden, ends its watches and brings it back when shown", async () => {
  const { a, b, x, y, tool, ask, start, idle, lead } = await linked();
  const id = await start("hello", TITLE);
  await idle(id);
  await x.poll();
  const ids = () => x.state().directory!.threads.map(t => t.id);
  expect(ids()).toEqual([id]);
  expect((await tool("watch_thread", { threadId: id, events: ["finished"] })).error).toBe(false);
  await x.poll();
  b.backend.setHideFromComputers(id, true);
  await x.poll();
  await y.poll();
  expect(ids()).toEqual([]);
  expect(await ask({ kind: "read", id, after: 0 })).toEqual({ missingThread: true });
  const told = () => [...a.backend.getEvents(lead).map(e => JSON.stringify(e.event)), ...a.queued(lead)].join("\n");
  for (let i = 0; i < 5 && !told().includes("no longer reachable"); i++) await x.poll();
  expect(told()).toContain("no longer reachable");
  b.backend.setHideFromComputers(id, false);
  await x.poll();
  expect(ids()).toEqual([id]);

  // The setting covers threads without a choice of their own, existing ones included.
  const other = await start("hello", "Other work");
  await x.poll();
  expect(ids()).toContain(other);
  await b.backend.updateSettings({ hideFromComputers: true });
  await x.poll();
  expect(ids()).toEqual([id]);
  // Whoever asks from there can reach what they started.
  const { created } = await ask({ kind: "create", operation: randomUUID(), id: b.project.id, revision: x.state().directory!.defaults.revision, workspace: "local", text: "hello" } as DesktopRequest);
  expect(b.thread(created!)!.hideFromComputers).toBe(false);
  const made = await tool("create_thread", { device: y.state().id, prompt: "hello", workspace: "local", watch: [] });
  expect(made.error, made.text).toBe(false);
  await x.poll();
  expect(ids()).toEqual(expect.arrayContaining([id, created, JSON.parse(made.text).id]));
  // An assignment and a scheduled run, too.
  a.store.appendEvent(lead, { kind: "user", fromUser: true, text: "Delegate it." });
  const known = new Set(b.backend.listThreads().map(t => t.id));
  const fresh = () => b.backend.listThreads().filter(t => !known.has(t.id));
  expect((await tool("manage_desktop_work", { action: "start", device: y.state().id, request: randomUUID(), project: b.project.id, text: "hello", reason: "Only there" })).error).toBe(false);
  await x.poll();
  await waitFor(() => fresh().length === 1, "assignment");
  const { device } = x.pairedThreads()[0];
  const planned = await tool("create_schedule", { device, requestId: "new", input: { ...scheduleFor(b.project.id), when: { kind: "cron", cron: "@hourly" } } });
  expect(planned.error, planned.text).toBe(false);
  b.store.saveSchedule({ ...b.store.getSchedule(JSON.parse(planned.text).id)!, nextRunAt: Date.now() - 60_000 });
  await b.backend.runDueSchedules();
  await waitFor(() => fresh().length === 2, "scheduled thread");
  // So is a worker this computer's assistant starts for a follow-up asked for there.
  const primary = await b.backend.createAssistant({ permissionMode: "auto" });
  known.add(primary.id);
  const role = b.backend.createTemplate({ kind: "role", projectId: b.project.id, name: "Reports", text: "Summarize.", workspace: null, permissionMode: null, effort: null, model: null });
  const { model: _model, effort: _effort, permissionMode: _mode, ...basics } = scheduleFor(b.project.id);
  const followUp = await tool("create_schedule", { device, requestId: "worker", input: { ...basics, primaryId: primary.id, condition: "ready", delivery: "worker", roleId: role.id, when: { kind: "cron", cron: "@hourly" } } });
  expect(followUp.error, followUp.text).toBe(false);
  b.store.saveSchedule({ ...b.store.getSchedule(JSON.parse(followUp.text).id)!, nextRunAt: Date.now() - 60_000 });
  await b.backend.runDueSchedules();
  await waitFor(() => fresh().length === 3, "the follow-up's worker");
  expect(fresh().map(t => t.hideFromComputers)).toEqual([false, false, false]);
});

it("stops a linked desktop's schedules, PR news and assignments for a thread once it's hidden", async () => {
  const { a, b, x, y, wire, tool, start, idle, lead } = await linked();
  const id = await start("hello", TITLE);
  await idle(id);
  await x.poll();
  const created = await tool("create_schedule", { requestId: "one", input: { ...scheduleFor(b.project.id), threadId: id, when: { kind: "cron", cron: "@hourly" } } });
  expect(created.error, created.text).toBe(false);
  const schedule = () => b.store.getSchedule(JSON.parse(created.text).id)!;
  const due = async () => {
    b.store.saveSchedule({ ...schedule(), nextRunAt: Date.now() - 60_000 });
    await b.backend.runDueSchedules();
  };
  const prompts = () => b.backend.getEvents(id).filter(e => e.event.kind === "user").length;
  b.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open",
    status: { head: "a", checks: "pending", running: 1, conflicts: false, unresolved: 0, review: null, failed: [] } });
  await b.backend.addLink(id, "acme/app#1", "implementing");
  await b.backend.refreshLinks(id);
  expect((await tool("watch_thread", { threadId: id, events: ["pr-ci"] })).error).toBe(false);
  // News of it goes to the other desktop until it's hidden.
  b.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
  await b.backend.refreshLinks(id);
  const owner = (y as unknown as { data: { prWatches?: Record<string, unknown[]>; prNews?: Record<string, unknown[]> } }).data;
  expect(owner.prNews?.[x.state().id]).toHaveLength(1);
  a.store.appendEvent(lead, { kind: "user", fromUser: true, text: "Delegate it." });
  expect((await tool("manage_desktop_work", { action: "start", device: y.state().id, request: randomUUID(), project: b.project.id, text: "use tools", reason: "Only there" })).error).toBe(false);
  await x.poll();
  const jobs = async () => JSON.stringify(await x.inspect(lead));
  await waitFor(() => b.backend.listThreads().length === 2, "assignment");
  const worker = b.backend.listThreads().find(t => t.id !== id)!;
  await x.poll();
  expect(await jobs()).toContain(worker.id);

  b.github.setStatus("acme/app", 1, { checks: "passing" });
  await b.backend.refreshLinks(id);
  expect(owner.prNews?.[x.state().id]).toHaveLength(1);
  for (const t of [id, worker.id]) b.backend.setHideFromComputers(t, true);
  wire.length = 0;
  // News that was waiting isn't sent, even for a request that's overtaken by one that watched it.
  expect(y["prNewsFor"](x.state().id, { op: "prNews", device: y.state().id, gen: 1, watches: [], ack: [] } as never).items).toEqual([]);
  // News that comes before the watch ends isn't kept for it.
  expect(owner.prWatches?.[x.state().id]).toHaveLength(1);
  b.github.setStatus("acme/app", 1, { checks: "failing" });
  await b.backend.refreshLinks(id);
  expect(owner.prNews?.[x.state().id] ?? []).toEqual([]);
  // Watching it again before the directory catches up keeps nothing either.
  expect((await tool("watch_thread", { threadId: id, events: ["pr-ci"] })).error).toBe(true);
  expect(owner.prWatches?.[x.state().id]).toBeUndefined();
  expect(owner.prNews?.[x.state().id]).toBeUndefined();
  await x.poll();
  await x.poll();
  expect(await jobs()).toContain("unavailable");
  const steer = vi.spyOn(b.backend, "steerDesktopWorker");
  const [job] = x.state().jobs;
  // As from a desktop that hasn't heard yet.
  for (const action of ["steer", "stop"] as const)
    expect(await y["execute"]({ action, id: job.id, owner: job.owner, project: job.project, reason: "Only there", operation: randomUUID(), text: "keep going", ceiling: "auto" }, y["peers"].get(x.state().id)!))
      .toEqual({ error: "Assignment unavailable." });
  expect(steer).not.toHaveBeenCalled();
  // Agents on its own computer still see who has the PR.
  const local = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "lead", hideFromComputers: true });
  expect(JSON.stringify(y.inspect(local.id, { project: b.project.name, ref: "acme/app#1" }).route)).toContain(id);
  const before = prompts();
  await due();
  expect(prompts()).toBe(before);
  expect(schedule()).toMatchObject({ paused: false, lastError: expect.stringMatching(/^Skipped/) });
  expect(schedule().nextRunAt).toBeGreaterThan(Date.now());
  for (const word of [TITLE, worker.title, worker.id]) expect(wire.join("\n")).not.toContain(word);
  b.backend.setHideFromComputers(id, false);
  await due();
  await waitFor(() => prompts() === before + 1, "scheduled turn");
});

it("keeps a hidden thread hidden when it moves to the other provider and back", async () => {
  const { b, x, wire, ask, start, idle } = await linked();
  const [visible, secret] = [await start("hello", "Visible work"), await start("hello", TITLE, undefined, { hideFromComputers: true })];
  await Promise.all([idle(visible), idle(secret)]);
  await b.backend.updateSettings({ providers: ["claude", "codex"] });
  vi.spyOn(b.backend, "providerStatus").mockReturnValue((["claude", "codex"] as const).map((provider) => ({ provider, installed: true, path: null })));
  for (const provider of ["codex", "claude"] as const) {
    for (const id of [visible, secret]) await b.backend.switchProvider(id, { provider });
    // From the hidden thread's schedule. Unanswered, it goes back in the queue on the way back.
    if (provider === "codex") b.store.appendEvent(visible, { kind: "user", text: "Weekly report", uuid: randomUUID(), scheduled: { id: "heron", name: TITLE } });
    expect(b.thread(secret)).toMatchObject({ provider, hideFromComputers: true });
    await x.poll();
    expect(x.state().directory!.threads.map((t) => [t.id, t.provider])).toEqual([[visible, provider]]);
  }
  // One that's visible shows both moves there.
  const read = await ask({ kind: "read", id: visible, after: 0 });
  expect(read.events!.filter((e) => e.event.kind === "provider-switched")).toHaveLength(2);
  expect(b.store.listQueue(visible)[0].origin?.scheduled?.name).toBe(TITLE);
  expect(read.conversation!.queue.items).toMatchObject([{ text: "Weekly report" }]);
  expect(await ask({ kind: "read", id: secret, after: 0 })).toEqual({ missingThread: true });
  for (const word of [TITLE, secret]) expect(wire.join("\n")).not.toContain(word);
});

it("refuses hidden threads on their own computer, whatever the other one asks, and leaves them out of its counts", async () => {
  const { b, x, y, wire, start, idle } = await linked();
  const [visible, secret] = [await start("hello", "Visible work"), await start("hello", TITLE, undefined, { hideFromComputers: true })];
  await Promise.all([idle(visible), idle(secret)]);
  // As from a desktop whose list is out of date, or that doesn't check.
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  const requests = (id: string) => [
    { kind: "read", id, sender }, { kind: "send", id, sender, text: "hi" }, { kind: "interrupt", id, sender }, { kind: "settle", id, sender, userRequested: true },
    { kind: "snooze", id, sender, minutes: 5 }, { kind: "answer", id, sender, approvalId: randomUUID(), allow: true }, { kind: "unsettle", id, sender }, { kind: "unsnooze", id, sender }, { kind: "rename", id, sender, title: "Mine" }, { kind: "changes", id, sender },
    { kind: "manage", id, sender, change: { action: "delete", removeWorktree: false }, userRequested: true },
    { kind: "manage", id, sender, change: { action: "provider", provider: "codex" }, userRequested: true },
    { kind: "inspect", id, sender, tool: "get_events", args: { threadId: id } },
  ];
  const missing = randomUUID();
  for (const [i, request] of requests(secret).entries()) {
    const refusal = (r: unknown) => handleAgentRequest(b.backend, r).then(() => "", (e: Error) => e.message);
    const text = await refusal(request);
    expect(text, request.kind).toMatch(/No thread has the id|unavailable/);
    expect(text.replace(secret, "ID"), request.kind).toBe((await refusal(requests(missing)[i])).replace(missing, "ID"));
  }
  expect(b.thread(secret)).toMatchObject({ title: TITLE, settledAt: null, snoozedUntil: null });
  expect(b.queued(secret)).toEqual([]);

  const count = { taskIds: ["t"], subagents: 1, otherTasks: 0 };
  vi.spyOn(b.backend, "liveTasks").mockReturnValue({ [visible]: count, [secret]: count });
  vi.spyOn(b.backend, "pendingFormIds").mockReturnValue({ [visible]: ["f"], [secret]: ["f"] });
  vi.spyOn(b.backend, "changeTotals").mockReturnValue({ [visible]: { files: 1 }, [secret]: { files: 1 } } as never);
  vi.spyOn(b.backend, "titlingThreads").mockReturnValue([visible, secret]);
  const work = (id: string, ownerId: string, threadIds: string[]) => ({ id, ownerId, assistant: false, pr: "acme/app#1", threadIds, updatedAt: 1 });
  vi.spyOn(b.backend, "listPrAssignments").mockReturnValue([work("a", secret, [visible]), work("b", visible, [secret]), work("c", visible, [secret, visible])]);
  const respond = vi.spyOn(b.backend, "respondDecision").mockReturnValue();
  wire.length = 0;
  await x.poll();
  const { tasks, forms, sidebar } = x.state().directory!;
  for (const ids of [Object.keys(tasks), Object.keys(forms!), Object.keys(sidebar!.totals), sidebar!.titling, Object.keys(sidebar!.revisions!)]) expect(ids).toEqual([visible]);
  const at = { device: y.state().id, trustId: x.state().trustId! };
  expect((await x.ui({ op: "view", ...at })).view!.work).toEqual([work("c", visible, [visible])]);
  for (const target of [{ id: "a", worker: visible }, { id: "b", worker: visible }, { id: "c", worker: secret }])
    await expect(x.ui({ op: "human", ...at, method: "respondDecision", args: [{ kind: "changes", text: "Do it", target }] } as never)).rejects.toThrow(STALE_DECISION);
  expect(respond).not.toHaveBeenCalled();
  expect(wire.join("\n")).not.toContain(secret);
});

it("hides the call that starts a hidden thread, before and after it's answered", async () => {
  const { b, x, wire, remote, hold, ask } = await linked();
  hold.b = true;
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "lead", title: "Visible lead", permissionMode: "auto" });
  await waitFor(() => remote.has(id), "lead active");
  await x.poll();
  const read = async () => JSON.stringify((await ask({ kind: "read", id, after: 0 })).events);
  const input = { prompt: WORDS, title: TITLE, workspace: "local", watch: [] };
  const say = (toolId: string, args: Record<string, unknown>) =>
    b.store.appendEvent(id, { kind: "reply", blocks: [{ type: "tool", id: toolId, name: "mcp__nimis__create_thread", input: args }] });
  const run = async (toolId: string, args: Record<string, unknown>) => {
    const result = await remote.get(id)!.nimis.call("create_thread", args);
    const { text } = result.content[0] as { text: string };
    expect(result.isError, text).toBeFalsy();
    b.store.appendEvent(id, { kind: "tool-results", results: [{ toolId, text, isError: false }] });
    return JSON.parse(text).id as string;
  };
  // The first hidden thread: nothing else is hidden when the call is seen.
  say("one", { ...input, hideFromComputers: true });
  expect(await read()).not.toContain(TITLE);
  const first = await run("one", { ...input, hideFromComputers: true });
  expect(await read()).not.toMatch(new RegExp(`${TITLE}|${WORDS}|${first}`));
  // Hidden by the setting, then shown.
  b.backend.setHideFromComputers(id, false);
  await b.backend.updateSettings({ hideFromComputers: true });
  say("two", input);
  expect(await read()).not.toContain(TITLE);
  const second = await run("two", input);
  expect(await read()).not.toMatch(new RegExp(`${TITLE}|${WORDS}|${second}`));
  expect(wire.join("\n")).not.toContain(TITLE);
  b.backend.setHideFromComputers(second, false);
  expect(await read()).toContain(TITLE);
  // A fork, before and after.
  b.store.appendEvent(id, { kind: "reply", blocks: [{ type: "tool", id: "three", name: "mcp__nimis__manage_thread", input: { threadId: id, change: { action: "fork", seq: 1, prompt: "forkedHeron" } } }] });
  expect(await read()).not.toContain("forkedHeron");
  b.store.appendEvent(id, { kind: "tool-results", results: [{ toolId: "three", text: JSON.stringify({ id: first }), isError: false }] });
  expect(await read()).not.toContain("forkedHeron");
});

it("hides the call in the approval and in the news of it to a watching thread, before any thread is hidden", async () => {
  const { b, x, wire, remote, hold, ask, tool } = await linked();
  hold.b = true;
  const start = async (title: string) => {
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "go", title, permissionMode: "auto" });
    await waitFor(() => remote.has(id), "active thread");
    return id;
  };
  const [worker, watcher] = [await start("Visible worker"), await start("Visible watcher")];
  b.store.setWatch(watcher, worker, ["needs-input"], Date.now());
  const input = { prompt: WORDS, title: TITLE, workspace: "local", hideFromComputers: true };
  void remote.get(worker)!.requestApproval("mcp__nimis__create_thread", input, "call", undefined, new AbortController().signal);
  await waitFor(() => b.backend.getQueue(watcher).items.length === 1, "watch news");
  const [queued] = b.backend.getQueue(watcher).items;
  expect(queued.text).toMatch(new RegExp(`${WORDS}|${TITLE}`));
  expect(b.store.hasHiddenThreads()).toBe(false);
  // Also once it has been delivered.
  b.store.appendEvent(watcher, { kind: "user", text: queued.text, fromNimis: true });
  wire.length = 0;
  await x.poll();
  for (const id of [worker, watcher]) {
    await ask({ kind: "read", id, after: 0 });
    for (const name of ["get_thread", "get_queue", "get_events"] as const) expect((await tool(name, { threadId: id })).error, name).toBe(false);
  }
  expect(wire.join("\n")).toContain("to use Nimis · create_thread.");
  for (const word of [WORDS, TITLE]) expect(wire.join("\n")).not.toContain(word);
});

it("hides what a visible thread waits for, has queued and follows up for a hidden one", async () => {
  const { b, x, wire, remote, hold, ask, tool, start, idle } = await linked();
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  hold.b = true;
  const id = await start("go", "Visible work");
  await waitFor(() => remote.has(id), "active thread");
  await b.backend.updateSettings({ buildSlots: 1 });
  const signal = new AbortController().signal;
  const { slotId } = await b.backend.requestSlot(secret, "build heron", null, signal);
  void remote.get(id)!.nimis.call("release_slot", { slotId });
  void remote.get(id)!.requestApproval("mcp__nimis__send_message", { threadId: secret, text: WORDS }, "call", undefined, signal);
  await waitFor(() => b.backend.pendingApprovals().length === 2, "approvals");
  expect(JSON.stringify(b.backend.pendingApprovals())).toContain(TITLE);
  b.backend.sendAgentMessage(id, withSenderNote("queued words", secret), secret);
  await waitFor(() => b.backend.getQueue(id).items.length === 1, "queued message");
  vi.spyOn(b.backend, "prFollowUp").mockReturnValue({ parent: secret, ref: "acme/app#1" } as never);
  wire.length = 0;
  await x.poll();
  expect(x.state().directory!.approvals).toHaveLength(2);
  const { conversation } = await ask({ kind: "read", id, after: 0 });
  expect(conversation!.approvals).toHaveLength(2);
  expect(JSON.stringify(conversation!.queue)).toContain("queued words");
  const details = await tool("get_thread", { threadId: id });
  expect(details).toMatchObject({ error: false, text: expect.stringContaining("hidden from this computer") });
  for (const word of [secret, TITLE, WORDS, "build heron"]) expect(wire.join("\n")).not.toContain(word);
});

it("answers about a hidden schedule creator only for schedules it made on the other desktop", async () => {
  const { b, x, y, start, idle } = await linked();
  const secret = await start("hello", TITLE, undefined, { hideFromComputers: true });
  await idle(secret);
  const ask = (thread: string) => y["dispatch"](y["peers"].get(x.state().id)!, "human", { op: "scheduleCreator", device: y.state().id, thread });
  expect(await ask(secret)).toEqual(await ask(randomUUID()));
  vi.spyOn(y, "scheduleDependsOn").mockReturnValue(true);
  expect(await ask(secret)).toMatchObject({ permissionMode: "auto" });
  expect(b.thread(secret)).toBeDefined();
});

it("refuses a diff when the thread is hidden while it's read, and names no hidden worker in a settle report", async () => {
  const { b, x, ask, tool, start, idle } = await linked();
  const id = await start("hello", "Visible lead");
  await idle(id);
  await x.poll();
  for (const [request, method] of [
    [{ kind: "changes", id }, "getChanges"],
    [{ kind: "diff", id, section: "committed", path: "README.md", untracked: false }, "getFileDiff"],
    [{ kind: "changes", id, turn: 1 }, "reviewList"],
    [{ kind: "diff", id, section: "committed", path: "README.md", untracked: false, turn: 1 }, "turnDiff"],
  ] as const) {
    const read = vi.spyOn(b.backend, method).mockImplementationOnce(async () => {
      b.backend.setHideFromComputers(id, true);
      return {} as never;
    });
    await expect(ask(request)).rejects.toThrow(/unavailable/);
    expect(read).toHaveBeenCalledOnce();
    b.backend.setHideFromComputers(id, false);
  }
  // An agent's reads, too.
  const sender = { thread: randomUUID(), permissionMode: "auto" as const };
  const hiding = async () => void b.backend.setHideFromComputers(id, true);
  const reading = handleAgentRequest(b.backend, { kind: "changes", id, sender });
  void hiding();
  await expect(reading).rejects.toThrow(/unavailable/);
  b.backend.setHideFromComputers(id, false);
  vi.spyOn(b.backend, "reviewForTool").mockImplementationOnce(hiding as never);
  await expect(handleAgentRequest(b.backend, { kind: "read", id, sender, reviewTurn: "turn" }, "trust", "device")).rejects.toThrow(/No thread has the id/);
  b.backend.setHideFromComputers(id, false);
  // A busy hidden worker it watches.
  const secret = await start("tool", TITLE, id, { hideFromComputers: true });
  await waitFor(() => b.backend.pendingApprovals().some(r => r.threadId === secret), "busy worker");
  b.store.setWatch(id, secret, ["finished"], Date.now());
  await x.poll();
  // Local callers are told, by title and id; the other desktop hears nothing of it.
  const spy = vi.spyOn(b.backend, "settleAtUserRequest");
  const settled = await tool("settle_thread", { threadId: id, userRequested: true });
  expect((await spy.mock.results[0].value as { left: string[] }).left.join()).toContain(`${TITLE} (${secret})`);
  expect(settled).toMatchObject({ error: false, text: expect.not.stringContaining("worker") });
});

it("starts a hidden thread's children and forks hidden, leaves assistants out, and keeps a choice when the setting changes", async () => {
  const t = await makeProject();
  onTestFinished(() => t.backend.shutdown());
  const { backend, project } = t;
  const start = (from?: string, extra: { hideFromComputers?: boolean } = {}) =>
    backend.createThread({ projectId: project.id, workspace: "local", prompt: "hello", ...extra }, from);
  const own = (thread: Thread) => t.thread(thread.id)!.hideFromComputers;
  const plain = await start();
  expect(own(plain)).toBeNull();
  const secret = await start(undefined, { hideFromComputers: true });
  const child = await start(secret.id);
  // A child can't opt out while starting, only afterwards.
  const insisting = await start(secret.id, { hideFromComputers: false });
  expect([own(secret), own(child), own(insisting), own(await start(child.id))]).toEqual([true, true, true, true]);
  await waitFor(() => t.statusOf(secret.id) === "idle", "idle");
  const seq = backend.getEvents(secret.id).findLast(e => e.event.kind === "reply")!.seq;
  const fork = await backend.createThread({ projectId: project.id, prompt: "hello", fork: { threadId: secret.id, seq } });
  expect(own(fork)).toBe(true);
  // A fork shown, then forked again: a linked desktop learns nothing of the first one's folder.
  backend.setHideFromComputers(fork.id, false);
  await waitFor(() => t.statusOf(fork.id) === "idle", "idle fork");
  const last = backend.getEvents(fork.id).findLast(e => e.event.kind === "reply")!.seq;
  const again = await backend.createThread({ projectId: project.id, prompt: "hello", fork: { threadId: fork.id, seq: last } });
  expect(own(again)).toBeNull();
  expect(t.thread(again.id)!.forkedFrom!.cwds).toHaveLength(2);
  expect(backend.desktopView.thread(t.thread(again.id)!).forkedFrom).toMatchObject({ threadId: fork.id, cwds: [] });
  // Showing the parent leaves its children as they are.
  backend.setHideFromComputers(secret.id, false);
  expect([own(secret), own(child)]).toEqual([false, true]);
  expect(own(await start(secret.id))).toBeNull();
  // A choice to show it outlasts the setting too.
  backend.setHideFromComputers(child.id, false);

  await backend.updateSettings({ hideFromComputers: true });
  expect([plain, secret, child].map(s => t.store.isHiddenFromComputers(s.id))).toEqual([true, false, false]);
  backend.setHideFromComputers(plain.id, false);
  expect(t.store.isHiddenFromComputers(plain.id)).toBe(false);
  backend.setHideFromComputers(secret.id, true);
  await backend.updateSettings({ hideFromComputers: false });
  expect([plain, secret].map(s => t.store.isHiddenFromComputers(s.id))).toEqual([false, true]);

  // What only the setting hides goes back to being visible with it, threads it started included.
  await backend.updateSettings({ hideFromComputers: true });
  const parent = await start();
  const worker = await start(parent.id);
  expect([parent, worker].map(s => t.store.isHiddenFromComputers(s.id))).toEqual([true, true]);
  await backend.updateSettings({ hideFromComputers: false });
  expect([parent, worker].map(s => t.store.isHiddenFromComputers(s.id))).toEqual([false, false]);

  const assistant = await backend.createAssistant({ permissionMode: "auto" });
  expect(() => backend.setHideFromComputers(assistant.id, true)).toThrow(/assistant/);
  await backend.updateSettings({ hideFromComputers: true });
  expect(t.store.isHiddenFromComputers(assistant.id)).toBe(false);
  expect(() => backend.setHideFromComputers(plain.id, "yes" as never)).toThrow(/on or off/);
  await expect(backend.updateSettings({ hideFromComputers: "yes" as never })).rejects.toThrow(/on or off/);
});

it("shows hidden threads to a connected phone as usual, and lets it hide and show them", async () => {
  const t = await makeProject({ runner: (thread, hooks) => new FakeRunner(thread, hooks, { timeScale: 0.02 }) });
  const { backend, project, store } = t;
  onTestFinished(() => backend.shutdown());
  const handlers = createHandlers(backend, {
    pickDirectory: async () => null, openPath: async () => {}, launch: async () => {}, speech: new FakeSpeech(() => {}),
  });
  const remote = new RemoteAccess({
    store, serveApp: (_req, res) => res.end(), onChange: () => {}, proposal: id => backend.remoteProposal(id), approvalThread: id => backend.approvalThread(id),
  });
  onTestFinished(() => remote.stop());
  await remote.start(handlers as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  const request = async (name: string, ...args: unknown[]) => {
    const res = await httpCall(phone, name, args, cookie);
    expect(res.status, name).toBe(200);
    return JSON.stringify(await res.json());
  };
  const { id } = await backend.createThread({ projectId: project.id, workspace: "local", title: TITLE, prompt: `${WORDS} tool`, permissionMode: "auto", hideFromComputers: true });
  await waitFor(() => backend.pendingApprovals().length > 0, "approval");
  expect(await request("listThreads")).toContain(TITLE);
  expect(await request("getEvents", id)).toContain(WORDS);
  expect(await request("pendingApprovals")).toContain(id);
  expect(await request("searchThreads", WORDS)).toContain(id);
  const live = await httpEvents(phone, cookie);
  onTestFinished(() => void live.res.destroy());
  await request("setHideFromComputers", id, false);
  expect(t.thread(id)!.hideFromComputers).toBe(false);
  await request("setHideFromComputers", id, true);
  expect(t.thread(id)!.hideFromComputers).toBe(true);
  await request("resolveApproval", backend.pendingApprovals()[0].id, true);
  await waitFor(() => t.statusOf(id) === "idle", "idle");
  // It can look at what each turn changed.
  await backend.turnsRecorded();
  const turns = await request("turnChanges", id);
  expect(turns).toContain(WORDS);
  await request("reviewList", id, `turn:${JSON.parse(turns)[0].seq}`);
  const image = Buffer.from("GIF89a\0paired");
  writeFileSync(join(project.path, "paired.gif"), image);
  expect(await request("reviewFile", id, { source: "uncommitted", path: "paired.gif", untracked: true }))
    .toContain("data:image/gif;base64," + image.toString("base64"));
  // Ask about it in a side chat.
  await request("askSideChat", id, "What's this about?");
  await waitFor(() => backend.sideChats.get(id)[0]?.status === "done", "a side answer");
  expect(await request("sideChat", id)).toContain("You asked: “What's this about?”");
  remote.broadcast(t.events.findLast((e) => e.type === "side-chat-updated")!);
  await waitFor(() => live.text().includes("side-chat-updated"), "side chat update");
  // Stopping keeps it, and closing doesn't.
  await request("askSideChat", id, "slow");
  await request("stopSideChat", id);
  expect(backend.sideChats.get(id).map((e) => e.status)).toEqual(["done", "stopped"]);
  await request("closeSideChat", id);
  expect(await request("sideChat", id)).not.toContain("You asked");
  // And move it to the other provider.
  await backend.updateSettings({ providers: ["claude", "codex"] });
  vi.spyOn(backend, "providerStatus").mockReturnValue((["claude", "codex"] as const).map((provider) => ({ provider, installed: true, path: null })));
  expect(await request("previewProviderSwitch", id, "codex")).toContain('"blocked":null');
  await request("switchProvider", id, { provider: "codex" });
  expect(t.thread(id)).toMatchObject({ provider: "codex", hideFromComputers: true });
  // Nothing Nimis wrote about it is taken out either.
  const { id: other } = await backend.createThread({ projectId: project.id, workspace: "local", title: "Visible", prompt: "hello", hideFromComputers: false });
  await waitFor(() => t.results(other).length === 1, "a visible thread");
  backend["deliverMessage"](other, `From Nimis: Watched thread ${id} finished its turn.`, { note: true, unsnooze: false });
  await waitFor(() => t.results(other).length === 2, "a turn begun by news of it");
  await backend.turnsRecorded();
  expect(await request("turnChanges", other)).toContain(id);
  // Nor are live updates.
  remote.broadcast({ type: "thread-updated", thread: t.thread(id)! });
  await waitFor(() => live.text().includes(id), "live update");
  remote.broadcast({ type: "turn-changes-updated", threadId: id });
  await waitFor(() => live.text().includes("turn-changes-updated"), "turn update");
});

function scheduleFor(projectId: string) {
  return { projectId, prompt: "report", name: "check", workspace: "local" as const, model: "claude-haiku-5-5", permissionMode: "auto" as const,
    effort: "low" as const, threadId: null as string | null, when: { kind: "cron" as const, cron: "@daily" } };
}
