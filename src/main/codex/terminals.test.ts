import { expect, it, vi } from "vitest";
import type { TaskEvent } from "@shared/types";
import { FakeRunner } from "../../sandbox/fakeRunner";
import { makeBackend, makeProject, waitFor } from "../../test/helpers";
import { FakeCodexServer } from "./fakeServer";
import { CodexConnection, CodexRpcError } from "./rpc";
import { CodexRunner } from "./runner";
import { BackgroundTerminals } from "./terminals";

const list = "thread/backgroundTerminals/list";
const terminate = "thread/backgroundTerminals/terminate";
const threadId = "codex-thread";
// Wire shape from Codex 0.177.3 generate-ts --experimental. These IDs are opaque.
const build = { itemId: "exec-a", processId: "67046", command: "/bin/zsh -lc 'npm run build'", cwd: "/work",
  osPid: 1234, cpuPercent: null, rssKb: null };
const dev = { ...build, itemId: "exec-b", processId: "098", command: "npm run dev -- --port 3000", osPid: null };
const page = (...data: (typeof build | typeof dev)[]) => ({ data, nextCursor: null });

function setup() {
  const server = new FakeCodexServer({ [list]: () => page(build) });
  const events: TaskEvent[] = [];
  const tasks = new BackgroundTerminals(new CodexConnection(server), threadId, e => events.push(e));
  return { server, tasks, events };
}

it("polls across pages and closes only missing tasks, never on a partial snapshot", async () => {
  vi.useFakeTimers();
  const { server, tasks, events } = setup();
  try {
    server.handle(list, p => p.cursor ? page(dev) : { data: [build], nextCursor: "next" });
    tasks.commandStarted();
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.last(list)).toEqual({ threadId, cursor: "next" });
    expect(events).toMatchObject([{ change: "started", description: "npm run build", ambient: false }, { ambient: true }]);
    server.handle(list, () => ({ data: [], nextCursor: "repeat" }));
    await tasks.refresh(true);
    server.handle(list, () => ({ data: [{}], nextCursor: null }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(events).toHaveLength(2);
    server.handle(list, () => page(dev));
    // The next poll backs off to four seconds after the failed retry.
    await vi.advanceTimersByTimeAsync(3999);
    expect(events).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(events[2]).toMatchObject({ taskId: events[0].taskId, change: "ended", reason: "terminal_closed" });
    tasks.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(3);
  } finally {
    tasks.close();
    vi.useRealTimers();
  }
});

it("says no command is left only once a list read after the turn shows it", async () => {
  const { server, tasks } = setup();
  try {
    expect(tasks.none).toBe(false);
    tasks.commandStarted();
    await tasks.refresh();
    server.handle(list, () => page());
    await tasks.refresh();
    expect(tasks.none).toBe(false); // Still in the turn, which can start more.
    await tasks.refresh(true);
    expect(tasks.none).toBe(true);
    tasks.commandStarted();
    expect(tasks.none).toBe(false);
    server.handle(list, () => page(dev));
    await tasks.refresh(true);
    expect(tasks.none).toBe(false);
    server.handle(list, () => { throw new Error("unavailable"); });
    await tasks.refresh(true);
    expect(tasks.none).toBe(false);
    server.handle(list, () => page());
    await tasks.refresh();
    expect(tasks.none).toBe(true);
  } finally {
    tasks.close();
  }
  expect(tasks.none).toBe(false);
});

it("never says no command is left with an app server that can't list them", async () => {
  const { server, tasks } = setup();
  server.handle(list, () => { throw new CodexRpcError("Method not found", -32601); });
  tasks.commandStarted();
  await tasks.refresh(true);
  expect(tasks.none).toBe(false);
});

it("rejects unconfirmed stops, stale handles, and cancellation during validation", async () => {
  const { server, tasks, events } = setup();
  await tasks.refresh();
  const id = events[0].taskId;
  server.handle(terminate, () => ({ terminated: false }));
  await expect(tasks.stop(id)).rejects.toThrow(/confirm/);
  expect(events).toHaveLength(1);
  const controller = new AbortController();
  server.handle(list, () => { controller.abort(); return page(build); });
  await expect(tasks.stop(id, () => controller.signal.throwIfAborted())).rejects.toThrow();
  server.handle(list, () => page({ ...build, itemId: "replacement", command: "vite build" }));
  await expect(tasks.stop(id)).rejects.toThrow(/no longer/);
  expect(events[1]).toMatchObject({ ambient: false, toolId: "replacement" });
  expect(server.count(terminate)).toBe(1);
  tasks.close();
});

it.each([
  new CodexRpcError("Unknown method", -32601),
  new CodexRpcError("Invalid request: unknown variant `thread/backgroundTerminals/list`", -32600),
])("bounds reads and disables unsupported listing (%s)", async error => {
  vi.useFakeTimers();
  const { server, tasks, events } = setup();
  try {
    let answer!: () => void;
    server.handle(list, () => new Promise(resolve => { answer = () => resolve(page(build)); }));
    const read = tasks.refresh();
    await vi.advanceTimersByTimeAsync(3001);
    await read;
    answer();
    server.handle(list, () => { throw error; });
    await tasks.refresh(true);
    tasks.commandStarted();
    await vi.advanceTimersByTimeAsync(2000);
    await tasks.refresh(true);
    expect(server.count(list)).toBe(2);
    expect(events).toEqual([]);
  } finally {
    tasks.close();
    vi.useRealTimers();
  }
});

async function session(assistant = false, permissionMode: "auto" | "bypassPermissions" = "auto") {
  const server = new FakeCodexServer({ [list]: () => page(build, dev), [terminate]: () => ({ terminated: true }) });
  const t = await makeProject({ runner: (th, hooks) => th.provider === "codex"
    ? new CodexRunner(th, hooks, () => server, async () => []) : new FakeRunner(th, hooks, { timeScale: 0.02 }),
    backend: { findAgent: () => "/opt/codex", watchBatchMs: 5 } });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const options = { provider: "codex", permissionMode } as const;
  const { id } = assistant ? await t.backend.createAssistant(options)
    : await t.backend.createThread({ ...options, projectId: t.project.id, prompt: "hello", workspace: "local" });
  if (assistant) t.backend.sendMessage(id, "hello");
  await waitFor(() => !!server.last("turn/start"), "first turn");
  let turnId = "";
  const start = () => {
    turnId = "t" + server.count("turn/start");
    server.notify("turn/started", { threadId, turn: { id: turnId } });
    server.notify("item/started", { threadId, turnId, item: { type: "userMessage", id: "u", clientId: server.last("turn/start")!.clientUserMessageId } });
  };
  start();
  const finish = async (status = "completed") => {
    server.notify("turn/completed", { threadId, turn: { id: turnId, status } });
    await waitFor(() => t.statusOf(id) === "idle", "turn end");
  };
  return { ...t, server, id, start, finish };
}

it.each([false, true])("restricts stops to the live owner and exact item (assistant %s)", async assistant => {
  const { backend, server, id, start, finish } = await session(assistant);
  try {
    await finish();
    expect(backend.liveTasks()[id]).toMatchObject({ otherTasks: 1, subagents: 0 });
    const [task, persistent] = backend.inspectTasks(id, 20, 0);
    expect(persistent.toolUseId).toBe(dev.itemId);
    backend.sendMessage(id, "stop the build");
    await waitFor(() => server.count("turn/start") === 2, "follow-up");
    start();
    const stop = (owner: string, toolUseId: string, target = id, turnId = "t2") => server.request("item/tool/call", {
      threadId: owner, turnId, callId: "stop", namespace: "nimis", tool: "stop_task",
      arguments: { threadId: target, taskId: task.taskId, toolUseId, confirm: true },
    }).answer;
    await stop(threadId, build.itemId, id, "t1");
    await stop("child", build.itemId);
    await stop(threadId, "wrong");
    await stop(threadId, build.itemId, "other");
    await expect(backend.stopOwnBackgroundTask(id, id, task.taskId, "wrong")).rejects.toThrow(/stoppable/);
    let answer!: () => void;
    server.handle(list, () => new Promise(resolve => { answer = () => resolve(page(build, dev)); }));
    const pending = server.request("item/tool/call", {
      threadId, turnId: "t2", callId: "cancel", namespace: "nimis", tool: "stop_task",
      arguments: { threadId: id, taskId: task.taskId, toolUseId: build.itemId, confirm: true },
    });
    await waitFor(() => !!answer, "stop validation");
    server.notify("serverRequest/resolved", { threadId, requestId: pending.id });
    answer();
    await pending.answer;
    expect(server.count(terminate)).toBe(0);
    server.handle(list, () => page(build, dev));
    await stop(threadId, build.itemId);
    expect(server.last(terminate)).toEqual({ threadId, processId: build.processId });
    expect(server.count("turn/interrupt")).toBe(0);
    expect(backend.liveTasks()[id].taskIds).toEqual([persistent.taskId]);
    server.handle(list, () => page(dev));
    await backend.stopOwnBackgroundTask(id, id, persistent.taskId, dev.itemId);
    expect(server.last(terminate)).toEqual({ threadId, processId: dev.processId });
  } finally { backend.shutdown(); }
});

it("delays attention until the build ends without a report, leaving the server controllable", async () => {
  const t = await session();
  try {
    await t.finish();
    expect(t.thread(t.id)?.attentionAt).toBeNull();
    const [buildId, devId] = t.backend.liveTasks()[t.id].taskIds;
    await t.backend.stopTask(t.id, buildId);
    await waitFor(() => !!t.thread(t.id)?.attentionAt, "attention");
    expect(t.backend.liveTasks()[t.id]).toEqual({ taskIds: [devId], subagents: 0, otherTasks: 0 });
    expect(t.store.getValue("backgroundTasks")).toEqual({});
    t.server.handle(list, () => page(dev));
    await t.backend.stopTask(t.id, devId);
    expect(t.events.filter(e => e.type === "thread-attention")).toHaveLength(1);
  } finally { t.backend.shutdown(); }
});

it("recovers only unfinished commands after a restart", async () => {
  const t = await session();
  await t.finish();
  t.backend.shutdown();
  const second = await makeBackend(t.dir, { backend: { findAgent: () => "/opt/codex" } });
  try {
    await second.backend.resumeInterrupted();
    const note = second.backend.getEvents(t.id).find(e => e.event.kind === "resumed");
    expect(note?.event).toMatchObject({ turnEnded: true, lostTasks: [{ description: "npm run build" }] });
  } finally { second.backend.shutdown(); }
});

it("holds finished news until natural exit", async () => {
  const t = await session();
  try {
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", provider: "claude", prompt: "watch" });
    await waitFor(() => t.statusOf(id) === "idle", "watcher ready");
    t.backend.watchThread(id, t.id, ["finished"]);
    await t.finish();
    const messages = () => t.backend.getEvents(id).filter(e => e.event.kind === "user");
    expect(messages()).toHaveLength(1);
    t.server.handle(list, () => page(dev));
    await waitFor(() => messages().length === 2, "finished watch news", 6000);
    expect(t.backend.liveTasks()[t.id].otherTasks).toBe(0);
  } finally { t.backend.shutdown(); }
});

it("reconciles survivors of an interrupted turn", async () => {
  const t = await session();
  try {
    await t.backend.interruptThread(t.id);
    await t.finish("interrupted");
    expect(t.backend.liveTasks()[t.id].otherTasks).toBe(1);
    expect(t.eventKinds(t.id)).toContain("interrupted");
  } finally { t.backend.shutdown(); }
});

it("discovers work mid-turn and orders a fresh final snapshot before the next turn", async () => {
  const t = await session();
  try {
    const { server, backend, id } = t;
    const item = { type: "commandExecution", id: build.itemId, command: build.command, processId: build.processId,
      cwd: build.cwd, source: "unifiedExecStartup", status: "inProgress", commandActions: [], aggregatedOutput: null,
      exitCode: null, durationMs: null, pluginId: null, scriptPath: null };
    server.notify("item/started", { threadId, turnId: "t1", item });
    await waitFor(() => !!backend.liveTasks()[id], "mid-turn command");
    let release!: () => void;
    server.handle(list, () => new Promise(resolve => { release = () => resolve(page(build)); }));
    await waitFor(() => !!release, "pending poll");
    server.notify("turn/completed", { threadId, turn: { id: "t1", status: "completed" } });
    server.notify("turn/started", { threadId, turn: { id: "t2" } });
    server.notify("item/started", { threadId, turnId: "t2", item: { type: "userMessage", id: "next", clientId: "second" } });
    server.notify("turn/completed", { threadId, turn: { id: "t2", status: "completed" } });
    expect(t.results(id)).toHaveLength(0);
    server.handle(list, () => page(dev));
    release();
    await waitFor(() => t.results(id).length === 2, "both turns");
    expect(t.results(id).map(e => e.answers)).toEqual([[server.last("turn/start")!.clientUserMessageId], ["second"]]);
    expect(backend.inspectTasks(id, 10, 0)).toMatchObject([{ toolUseId: dev.itemId }]);
    expect(server.count(list)).toBe(4);
  } finally { t.backend.shutdown(); }
});

it("reports uncertainty if discovery fails throughout a quick command turn", async () => {
  const t = await session();
  try {
    t.server.handle(list, () => { throw new Error("Unavailable"); });
    t.server.notify("item/started", { threadId, turnId: "t1", item: { type: "commandExecution", id: "exec", command: "npm test" } });
    t.server.notify("turn/completed", { threadId, turn: { id: "t1", status: "completed" } });
    await waitFor(() => t.statusOf(t.id) === "error", "unverified commands");
    expect(t.thread(t.id)?.error).toMatch(/could not verify/);
    expect(t.server.count(list)).toBe(3);
    t.backend.sendUserMessage(t.id, "/compact");
    await waitFor(() => !!t.server.last("thread/compact/start"), "compact");
    t.server.notify("turn/started", { threadId, turn: { id: "compact" } });
    t.server.notify("thread/compacted", { threadId });
    t.server.notify("turn/completed", { threadId, turn: { id: "compact", status: "completed" } });
    expect(t.results(t.id).at(-1)).toMatchObject({ ok: true, codexTurnId: "compact" });
    expect(t.results(t.id).at(-1)).not.toHaveProperty("commandsUnverified");
    t.server.handle(list, () => page(build));
    await waitFor(() => !!t.backend.liveTasks()[t.id], "recovered discovery");
    expect(t.server.count("turn/start")).toBe(1);
  } finally { t.backend.shutdown(); }
});

it("warns about unverifiable survivors on interruption and recovers without another turn", async () => {
  const t = await session();
  try {
    t.server.handle(list, () => { throw new Error("Unavailable"); });
    t.server.notify("item/started", { threadId, turnId: "t1", item: { type: "commandExecution", id: "exec", command: "npm test" } });
    t.backend.sendMessage(t.id, "wait for verification");
    await t.backend.interruptThread(t.id);
    await t.finish("interrupted");
    expect(t.results(t.id)[0]).toMatchObject({ commandsUnverified: true });
    expect(t.backend.getQueue(t.id)).toMatchObject({ paused: expect.stringMatching(/continues/), items: [{ text: "wait for verification" }] });
    t.server.handle(list, () => page(build));
    await waitFor(() => !!t.backend.liveTasks()[t.id], "survivors");
  } finally { t.backend.shutdown(); }
});


it.each([false, true])("rechecks stop authority after tightening permissions (assistant %s)", async assistant => {
  const { backend, server, id, start, finish } = await session(assistant, "bypassPermissions");
  try {
    await finish();
    const [task, persistent] = backend.inspectTasks(id, 20, 0);
    backend.sendMessage(id, "stop the build");
    await waitFor(() => server.count("turn/start") === 2, "follow-up");
    start();
    for (const mode of ["auto", "plan"] as const) {
      let release!: () => void;
      server.handle(list, () => new Promise(resolve => { release = () => resolve(page(build, dev)); }));
      const attempt = backend.stopOwnBackgroundTask(id, id, task.taskId, build.itemId);
      await waitFor(() => !!release, "permission recheck");
      await backend.setPermissionMode(id, mode);
      release();
      await expect(attempt).rejects.toThrow(/Permission mode changed|unavailable/);
      expect(backend.liveTasks()[id].taskIds).toEqual([task.taskId, persistent.taskId]);
      await expect(backend.setPermissionMode(id, "bypassPermissions")).rejects.toThrow(/increasing permissions/);
    }
    expect(server.count(terminate)).toBe(0);
  } finally { backend.shutdown(); }
});

it.each(["pause", "stop", "failure"])("waits for the targeted deferred turn before releasing messages (%s)", async choice => {
  const t = await session();
  try {
    let release!: () => void;
    t.server.handle(list, () => new Promise(resolve => { release = () => resolve(page()); }));
    t.server.notify("turn/completed", { threadId, turn: { id: "t1", status: "completed" } });
    await waitFor(() => !!release, "final read");
    t.server.notify("turn/started", { threadId, turn: { id: "next" } });
    if (choice !== "pause") t.backend.sendMessage(t.id, "waiting");
    const stop = t.backend.interruptThread(t.id, { pauseQueue: choice === "pause" });
    t.server.handle(list, () => page());
    release();
    await stop;
    expect(t.results(t.id)).toHaveLength(1);
    if (choice === "pause") t.backend.sendMessage(t.id, "waiting");
    expect(t.queued(t.id)).toEqual(["waiting"]);
    const status = choice === "failure" ? "failed" : "interrupted";
    t.server.notify("turn/completed", { threadId, turn: { id: "next", status } });
    await waitFor(() => t.results(t.id).length === 2, "both results");
    if (choice !== "stop") {
      expect(t.queued(t.id)).toEqual(["waiting"]);
      expect(t.backend.getQueue(t.id).paused).toMatch(choice === "failure" ? /continues/ : /stopped/);
      t.backend.resumeQueue(t.id);
    }
    await waitFor(() => t.server.count("turn/start") === 2, "one follow-up");
    expect(t.queued(t.id)).toEqual([]);
  } finally { t.backend.shutdown(); }
});

it("doesn't remind the agent of work stopped as the turn before it ends", async () => {
  const t = await session();
  try {
    t.server.notify("item/started", { threadId, turnId: "t1", item: { type: "commandExecution", id: "step", command: "echo", status: "inProgress" } });
    t.backend.sendMessage(t.id, "waiting");
    await waitFor(() => t.server.count("thread/inject_items") === 1, "the note");
    let release!: () => void;
    t.server.handle(list, () => new Promise(resolve => { release = () => resolve(page()); }));
    t.server.notify("turn/completed", { threadId, turn: { id: "t1", status: "completed" } });
    await waitFor(() => !!release, "final read");
    t.server.notify("turn/started", { threadId, turn: { id: "next" } });
    const stop = t.backend.interruptThread(t.id);
    t.server.handle(list, () => page());
    release();
    await stop;
    t.server.notify("turn/completed", { threadId, turn: { id: "next", status: "interrupted" } });
    await waitFor(() => t.server.count("turn/start") === 2, "the message");
    expect(JSON.stringify(t.server.last("turn/start"))).toContain("waiting");
    expect(JSON.stringify(t.server.last("turn/start"))).not.toContain("go on with the work that turn left");
  } finally { t.backend.shutdown(); }
});

it("attributes a stop to the deferred turn instead of failing it", async () => {
  const t = await session();
  try {
    let release!: () => void;
    t.server.handle(list, () => new Promise(resolve => { release = () => resolve(page()); }));
    t.server.notify("turn/completed", { threadId, turn: { id: "t1", status: "completed" } });
    await waitFor(() => !!release, "final read");
    expect(t.backend.listThreads().find(th => th.id === t.id)?.activeSettings).toBeUndefined();
    t.server.notify("turn/started", { threadId, turn: { id: "next" } });
    const stop = t.backend.interruptThread(t.id);
    expect(t.server.last("turn/interrupt")?.turnId).toBe("next");
    t.server.notify("turn/completed", { threadId, turn: { id: "next", status: "interrupted" } });
    t.server.handle(list, () => page());
    release();
    await stop;
    await waitFor(() => t.results(t.id).length === 2, "both results");
    expect(t.statusOf(t.id)).toBe("idle");
    expect(t.eventKinds(t.id).filter(kind => ["interrupted", "turn-end"].includes(kind)))
      .toEqual(["turn-end", "interrupted", "turn-end"]);
  } finally { t.backend.shutdown(); }
});
