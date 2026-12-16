import { expect, it, vi } from "vitest";
import type { TaskEvent } from "@shared/types";
import { FakeRunner } from "../../sandbox/fakeRunner";
import { makeBackend, makeProject, waitFor } from "../../test/helpers";
import { FakeCodexServer } from "./fakeServer";
import { CodexConnection } from "./rpc";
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
    await vi.advanceTimersByTimeAsync(2000);
    expect(events[2]).toMatchObject({ taskId: events[0].taskId, change: "ended", reason: "terminal_closed" });
    tasks.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(3);
  } finally {
    tasks.close();
    vi.useRealTimers();
  }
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

it("bounds unresponsive reads, ignores late replies, and tolerates unsupported servers", async () => {
  vi.useFakeTimers();
  const { server, tasks, events } = setup();
  try {
    let answer!: () => void;
    server.handle(list, () => new Promise(resolve => { answer = () => resolve(page(build)); }));
    const read = tasks.refresh();
    await vi.advanceTimersByTimeAsync(3001);
    await read;
    answer();
    server.handle(list, () => { throw new Error("Unknown method"); });
    await tasks.refresh(true);
    expect(events).toEqual([]);
  } finally {
    tasks.close();
    vi.useRealTimers();
  }
});

async function session(assistant = false) {
  const server = new FakeCodexServer({ [list]: () => page(build, dev), [terminate]: () => ({ terminated: true }) });
  const t = await makeProject({ runner: (th, hooks) => th.provider === "codex"
    ? new CodexRunner(th, hooks, () => server, async () => []) : new FakeRunner(th, hooks, { timeScale: 0.02 }),
    backend: { findAgent: () => "/opt/codex", watchBatchMs: 5 } });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const options = { provider: "codex", permissionMode: "auto" } as const;
  const { id } = assistant ? await t.backend.createAssistant(options)
    : await t.backend.createThread({ ...options, projectId: t.project.id, prompt: "hello", workspace: "local" });
  if (assistant) t.backend.sendMessage(id, "hello");
  await waitFor(() => !!server.last("turn/start"), "first turn");
  const start = () => {
    server.notify("turn/started", { threadId, turn: { id: "t" } });
    server.notify("item/started", { threadId, turnId: "t", item: { type: "userMessage", id: "u", clientId: server.last("turn/start")!.clientUserMessageId } });
  };
  start();
  const finish = async (status = "completed") => {
    server.notify("turn/completed", { threadId, turn: { id: "t", status } });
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
    const stop = (owner: string, toolUseId: string, target = id) => server.request("item/tool/call", {
      threadId: owner, turnId: "t", callId: "stop", namespace: "nimis", tool: "stop_task",
      arguments: { threadId: target, taskId: task.taskId, toolUseId, confirm: true },
    }).answer;
    await stop("child", build.itemId);
    await stop(threadId, "wrong");
    await stop(threadId, build.itemId, "other");
    expect(server.count(terminate)).toBe(0);
    await stop(threadId, build.itemId);
    expect(server.last(terminate)).toEqual({ threadId, processId: build.processId });
    expect(server.count("turn/interrupt")).toBe(0);
    expect(backend.liveTasks()[id].taskIds).toEqual([persistent.taskId]);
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

it("holds finished news until natural exit and reports running work in a briefing", async () => {
  const t = await session();
  try {
    const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", provider: "claude", prompt: "watch" });
    await waitFor(() => t.statusOf(id) === "idle", "watcher ready");
    t.backend.watchThread(id, t.id, ["finished"]);
    await t.finish();
    const schedule = t.backend.createSchedule({
      projectId: t.project.id, name: "Briefing", prompt: "Brief me.", when: { kind: "cron", cron: "0 9 * * *" },
      threadId: null, workspace: "local", model: "claude-haiku-5-5", permissionMode: "acceptEdits", effort: "low", briefing: true,
    });
    const briefing = await t.backend.runScheduleNow(schedule.id);
    expect(JSON.stringify(t.backend.getEvents(briefing.id))).toContain(`(thread ${t.id}): running`);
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
