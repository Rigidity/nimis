// Sub-agents through the real backend and the fake agent: what's stored, which tasks are live, the
// controls, and approvals a sub-agent asks for.

import type { StoredEvent } from "@shared/types";
import { CodexEvents } from "./codex/events";
import { describe, expect, it } from "vitest";
import { buildItems, buildTimeline, type Subagent, subagentStatus } from "../renderer/src/timelineItems";
import type { RunnerHooks } from "./runner";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { claudeEvents } from "./claude/events";

type T = Awaited<ReturnType<typeof makeProject>>;

const project = () => makeProject();

const start = (t: T, prompt: string, permissionMode: "auto" | "bypassPermissions" = "bypassPermissions") =>
  t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode });

const timeline = (t: T, threadId: string) => buildTimeline(t.backend.getEvents(threadId));
const agent = (t: T, threadId: string, description: string): Subagent | undefined =>
  [...timeline(t, threadId).agents.values()].find((a) => a.description === description);
const live = (t: T, threadId: string) => new Set(t.backend.liveTasks()[threadId]?.taskIds ?? []);
const statusOf = (t: T, threadId: string, description: string) => {
  const a = agent(t, threadId, description);
  return a && subagentStatus(a, live(t, threadId), false);
};

describe("sub-agents", () => {
  it("stores each sub-agent's whole chat, and a background one runs until its task ends", async () => {
    const t = await project();
    const thread = await start(t, "run an agent");

    // The turn ends with the background agent still at work, its call already answered "launched".
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    const tests = agent(t, thread.id, "Check the test setup")!;
    expect(tests.background).toBe(true);
    const testsCall = timeline(t, thread.id).items.flatMap((i) => (i.kind === "tools" ? i.tools : [])).find((c) => c.id === tests.toolUseId);
    expect(testsCall?.result?.text).toMatch(/Async agent launched/);
    expect(statusOf(t, thread.id, "Check the test setup")).toBe("running");
    expect(t.backend.liveTasks()[thread.id]?.taskIds).toEqual([tests.taskId]);

    // When it finishes, the session takes a turn of its own to report it.
    await waitFor(() => t.results(thread.id).length === 2, "the background agent's turn");
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(t.statusOf(thread.id)).toBe("idle");

    const { items, agents } = timeline(t, thread.id);
    expect([...agents.values()].map((a) => [a.description, a.parentToolUseId === null, statusOf(t, thread.id, a.description)])).toEqual([
      ["Survey the repo", true, "completed"],
      ["Check the test setup", true, "completed"],
      ["Find the entry point", false, "completed"],
    ]);
    // The thread's own rows hold only its two Agent calls; the rest is in each sub-agent's chat.
    expect(items.flatMap((i) => (i.kind === "tools" ? i.tools.map((c) => c.name) : []))).toEqual(["Agent", "Agent"]);
    const survey = agent(t, thread.id, "Survey the repo")!;
    expect(survey.items.map((i) => (i.kind === "tools" ? i.tools.map((c) => c.name).join("+") : i.kind))).toEqual(["assistant-text", "Glob", "assistant-text", "Agent+Read", "assistant-text"]);
    expect(survey.prompt).toMatch(/List the top-level files/);
    expect(survey.report).toMatch(/tiny demo/);
    expect(agent(t, thread.id, "Find the entry point")!.parentToolUseId).toBe(survey.toolUseId);
    expect(agent(t, thread.id, "Check the test setup")!.tokens).toBeGreaterThan(0);
    // Every change to the live set was pushed to the UI.
    expect(t.events.flatMap((e) => (e.type === "tasks-changed" && e.threadId === thread.id ? [e.taskIds.length] : []))).toContain(0);
  });

  it("asks for a sub-agent's tool call with its task id, and an approval after the turn leaves the thread idle", async () => {
    const t = await project();
    const thread = await start(t, "run an agent", "auto");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(thread.id).length === 1, "the background agent's approval");
    const [request] = t.backend.pendingApprovals();
    expect(request).toMatchObject({ toolName: "Bash", agentId: agent(t, thread.id, "Check the test setup")!.taskId });
    // The turn is over, but the thread still needs the user, whichever came first.
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");

    const requested = t.thread(thread.id)!.activityAt!;
    await waitFor(() => Date.now() > requested, "the next clock tick");
    t.backend.resolveApproval(request.id, false, "not now");
    expect(t.thread(thread.id)?.activityAt).toBe(requested);
    // Nothing of the user's is running, so answering doesn't make the thread look busy.
    expect(t.statusOf(thread.id)).toBe("idle");
    await waitFor(() => t.results(thread.id).length === 2, "the background agent's turn");
    expect(t.statuses(thread.id).at(-1)).toBe("idle");
    expect(agent(t, thread.id, "Check the test setup")!.report).toMatch(/denied/);
  });

  it("keeps a failed turn's error once a background agent's approval is answered", async () => {
    const t = await project();
    const thread = await start(t, "run an agent and fail", "auto");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(thread.id).length === 1, "the failed turn and the approval");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    const requested = t.thread(thread.id)!.activityAt!;
    await waitFor(() => Date.now() > requested, "the next clock tick");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(t.statusOf(thread.id)).toBe("error");
    expect(t.thread(thread.id)?.activityAt).toBe(requested);
  });

  it("Stop while only a background agent's approval is open ends it, and leaves no mark on the next turn", async () => {
    const t = await project();
    const thread = await start(t, "run an agent", "auto");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(thread.id).length === 1, "the background agent's approval");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");

    await t.backend.interruptThread(thread.id);
    await waitFor(() => t.backend.pendingApprovals().length === 0, "the approval to be cleared");
    expect(t.statusOf(thread.id)).toBe("idle");
    await waitFor(() => statusOf(t, thread.id, "Check the test setup") === "stopped", "the agent to stop");
    expect(t.eventKinds(thread.id)).not.toContain("interrupted");
    expect(t.eventKinds(thread.id)).not.toContain("denied");

    // A stale Stop mark would label the next failure "Stopped" and hide the error.
    t.backend.sendMessage(thread.id, "this one will fail");
    await waitFor(() => t.results(thread.id).length === 2, "the next turn");
    expect(t.statusOf(thread.id)).toBe("error");
    expect(buildItems(t.backend.getEvents(thread.id)).filter((i) => i.kind === "result").map((i) => i.kind === "result" && i.label)).toEqual(["Done", "Failed (error during execution)"]);
  });

  it.each([true, false])("honors a concurrent send while cancelling a background approval (pause %s)", async pauseQueue => {
    const t = await project();
    const { id } = await start(t, "run an agent", "auto");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(id).length === 1, "background approval");
    const runner = t.runners[0];
    const interrupt = runner.interrupt.bind(runner);
    let release!: () => void;
    runner.interrupt = async () => {
      await new Promise<void>(resolve => { release = resolve; });
      await interrupt();
    };
    const stop = t.backend.interruptThread(id, { pauseQueue });
    t.backend.sendMessage(id, "this one will fail");
    release();
    await stop;
    await waitFor(() => !t.backend.pendingApprovals().length, "approval cleared");
    if (pauseQueue) {
      expect(t.backend.getQueue(id)).toMatchObject({ paused: expect.any(String), items: [{ text: "this one will fail" }] });
      t.backend.resumeQueue(id);
    }
    await waitFor(() => t.results(id).length === 2, "next turn");
    expect(t.statusOf(id)).toBe("error");
    expect(t.eventKinds(id)).not.toContain("interrupted");
    expect(t.queued(id)).toEqual([]);
  });

  it("Send now while only a background agent's approval is open sends the message, and leaves no mark on its turn", async () => {
    const t = await project();
    const { id } = await start(t, "run an agent", "auto");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(id).length === 1, "the background agent's approval");
    t.backend.sendMessage(id, "this one will fail");
    t.backend.sendMessage(id, "later");
    await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "now");
    await waitFor(() => t.results(id).length === 2, "the sent message's turn");
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.queued(id)).toEqual(["later"]);
    expect(t.statusOf(id)).toBe("error");
    expect(t.eventKinds(id)).not.toContain("interrupted");
    expect(t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : []))).toEqual(["run an agent", "this one will fail"]);
    // Nothing is left half-sent: the queue moves on when resumed.
    t.backend.resumeQueue(id);
    await waitFor(() => t.results(id).length === 3, "the next message's turn");
    expect(t.queued(id)).toEqual([]);
  });

  it("a task that ends with a terminal task_updated is no longer live", async () => {
    const t = await project();
    const thread = await start(t, "hello");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    const send = (m: Record<string, unknown>) => {
      for (const event of claudeEvents({ uuid: "u", session_id: "s", type: "system", ...m })) hooks.onEvent(event);
    };
    send({ subtype: "task_started", task_id: "k", tool_use_id: "toolu_k", description: "d" });
    send({ subtype: "task_started", task_id: "f", tool_use_id: "toolu_f", description: "d" });
    expect(t.backend.liveTasks()[thread.id]?.taskIds.sort()).toEqual(["f", "k"]);
    send({ subtype: "task_updated", task_id: "k", patch: { status: "killed" } });
    send({ subtype: "task_updated", task_id: "f", patch: { status: "failed", error: "boom" } });
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(t.events.flatMap((e) => (e.type === "tasks-changed" ? [e.taskIds] : [])).slice(-2)).toEqual([["f"], []]);
  });

  it("shows a background agent that fails as failed, with its error", async () => {
    const t = await project();
    const thread = await start(t, "run a broken agent");
    await waitFor(() => t.results(thread.id).length === 2, "the background agent's turn");
    expect(statusOf(t, thread.id, "Check the test setup")).toBe("failed");
    expect(agent(t, thread.id, "Check the test setup")!.error).toMatch(/test runner crashed/);
  });

  it("stops one sub-agent and the turn goes on", async () => {
    const t = await project();
    const thread = await start(t, "run a slow agent");
    await waitFor(() => !!agent(t, thread.id, "Survey the repo")?.taskId && live(t, thread.id).size === 2, "both agents to start");
    await t.backend.stopTask(thread.id, agent(t, thread.id, "Survey the repo")!.taskId!);

    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    expect(t.results(thread.id)[0]).toMatchObject({ kind: "turn-end", ok: true });
    expect(statusOf(t, thread.id, "Survey the repo")).toBe("stopped");
    // The agent it had started is stopped with it; the background one carries on.
    await waitFor(() => statusOf(t, thread.id, "Check the test setup") === "completed", "the background agent");
    expect(statusOf(t, thread.id, "Find the entry point") ?? "stopped").toBe("stopped");
    await expect(t.backend.stopTask(thread.id, "no-such-task")).rejects.toThrow(/isn't running/);
  });

  it("moves a foreground sub-agent to the background", async () => {
    const t = await project();
    const thread = await start(t, "run a slow agent");
    await waitFor(() => !!agent(t, thread.id, "Survey the repo")?.taskId, "the survey to start");
    expect(await t.backend.backgroundTask(thread.id, agent(t, thread.id, "Survey the repo")!.toolUseId)).toBe(true);

    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    expect(agent(t, thread.id, "Survey the repo")).toMatchObject({ background: true, ended: null });
    // Moved to the background, it outlives the turn: still running, and still counted with the other one.
    expect(statusOf(t, thread.id, "Survey the repo")).toBe("running");
    expect(t.backend.liveTasks()[thread.id]?.subagents).toBe(2);
    // Each background agent reports in a turn of its own.
    await waitFor(() => t.results(thread.id).length === 3, "both agents' turns");
    expect(statusOf(t, thread.id, "Survey the repo")).toBe("completed");
  });

  it("shows sub-agents cut off by the session ending as interrupted, also after a restart", async () => {
    const t = await project();
    const thread = await start(t, "run a slow agent");
    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    expect(statusOf(t, thread.id, "Check the test setup")).toBe("running");

    await t.backend.settleThread(thread.id);
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(statusOf(t, thread.id, "Check the test setup")).toBe("interrupted");

    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    const tests = [...buildTimeline(second.backend.getEvents(thread.id)).agents.values()].find((a) => a.description === "Check the test setup")!;
    expect(subagentStatus(tests, new Set(second.backend.liveTasks()[thread.id]?.taskIds ?? []), false)).toBe("interrupted");
    expect(tests.items.length).toBeGreaterThan(0);
  });
});

it("keeps native Codex reviewers in one thread, live and in stored history", async () => {
  const t = await project();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "agent slow broken", provider: "codex", workspace: "local" });
  await waitFor(() => statusOf(t, thread.id, "Review the changes") === "running", "Codex reviewers");
  expect(live(t, thread.id).size).toBe(2);
  await waitFor(() => t.results(thread.id).length === 1, "Codex turn");
  expect(live(t, thread.id).size).toBe(0);
  expect(agent(t, thread.id, "Review the changes")).toMatchObject({ codex: true, toolCalls: 1, ended: "completed", report: "The documentation looks good." });
  expect(agent(t, thread.id, "/root/tests")).toMatchObject({ ended: "failed", error: "Tests failed." });
  expect(timeline(t, thread.id).agents.size).toBe(2);
  expect(t.backend.listThreads().filter((x) => x.projectId === t.project.id)).toHaveLength(1);
});

it("rebuilds one Codex card through a late report, follow-ups and interruption", () => {
  const events = new CodexEvents("root");
  const history: StoredEvent[] = [];
  const send = (threadId: string, method: string, params: object) => {
    for (const e of events.notification(method, { threadId, ...params })) {
      if (e.type === "record") history.push({ threadId: "t", at: history.length, seq: history.length + 1, event: e.event });
    }
  };
  const card = () => {
    const { agents } = buildTimeline(history);
    expect(agents.size).toBe(1);
    return [...agents.values()][0];
  };
  const turn = (id: string, status?: string) => send("a", status ? "turn/completed" : "turn/started", { turn: { id, status } });
  const wait = (id: string, status: string, message: string) => send("root", "item/completed", { item: {
    type: "collabAgentToolCall", tool: "wait", id, agentsStates: { a: { status, message } },
  } });
  send("root", "item/completed", { item: { type: "subAgentActivity", kind: "started", agentThreadId: "a", id: "s" } });
  turn("one");
  send("a", "item/completed", { item: { type: "commandExecution", command: "ls", id: "tool" } });
  send("a", "item/completed", { item: { type: "agentMessage", phase: "commentary", text: "Checking", id: "note" } });
  turn("one", "completed");
  expect(card().report).toBeNull();
  wait("w", "completed", "First result");
  wait("w", "completed", "First result");
  expect(card().report).toBe("First result");
  expect(card().items).toHaveLength(3);
  turn("two");
  expect(card()).toMatchObject({ report: null, lastTool: null, ended: null });
  expect(subagentStatus(card(), new Set([card().taskId!]), false)).toBe("running");
  expect(subagentStatus(card(), new Set(), false)).toBe("interrupted");
  turn("two", "completed");
  expect(card().report).toBeNull();
  turn("three");
  send("a", "item/started", { item: { type: "commandExecution", command: "ls", id: "unfinished" } });
  turn("three", "interrupted");
  expect(card().ended).toBe("stopped");
  turn("four");
  send("a", "item/started", { item: { type: "commandExecution", command: "pwd", id: "new" } });
  expect(card().items.slice(-2).map(i => i.kind)).toEqual(["tools", "tools"]);
  expect(card().liveAfter).toBe(card().items.length - 2);
  turn("four", "failed");
  wait("error", "errored", "Review failed");
  expect(card()).toMatchObject({ ended: "failed", error: "Review failed" });
  send("root", "item/completed", { item: {
    type: "collabAgentToolCall", tool: "followupTask", status: "completed", id: "again", receiverThreadIds: ["a"],
    prompt: "Review again", agentsStates: { a: { status: "running" } },
  } });
  expect(card().items.slice(-2)).toMatchObject([{ kind: "error", text: "Review failed" }, { kind: "user", text: "Review again" }]);
  expect(card()).toMatchObject({ ended: null, error: null });
  send("a", "item/completed", { turnId: "four", item: { type: "agentMessage", id: "late", text: "stale" } });
  expect(JSON.stringify(history)).not.toContain("stale");
  wait("done", "completed", "Recovered");
  expect(card()).toMatchObject({ ended: "completed", report: "Recovered" });
  expect(card().idleMs).toBeGreaterThan(0);
  const next = { type: "collabAgentToolCall", tool: "followupTask", id: "fast", receiverThreadIds: ["a"] };
  send("root", "item/started", { item: { ...next, prompt: "Quick check" } });
  turn("fast");
  send("a", "item/completed", { turnId: "fast", item: { type: "agentMessage", id: "fast-result", text: "OK" } });
  turn("fast", "completed");
  send("root", "item/completed", { item: { ...next, status: "completed", agentsStates: { a: { status: "running" } } } });
  expect(card()).toMatchObject({ ended: "completed", report: "OK" });
  expect(card().items.slice(-2)).toMatchObject([{ kind: "user", text: "Quick check" }, { kind: "assistant-text", text: "OK" }]);
  wait("stale", "running", "");
  expect(card().ended).toBe("completed");
  const retry = { ...next, id: "retry" };
  send("root", "item/started", { item: { ...retry, prompt: "Retry" } });
  const activity = { type: "subAgentActivity", agentThreadId: "a", id: "reuse" };
  send("root", "item/completed", { item: { ...activity, kind: "started" } });
  expect(card().ended).toBeNull();
  send("a", "item/completed", { item: { type: "agentMessage", id: "progress", phase: "commentary", text: "Checked" } });
  send("root", "item/completed", { item: { ...activity, kind: "completed" } });
  send("root", "item/completed", { item: { ...retry, status: "completed", agentsStates: { a: { status: "running" } } } });
  expect(card().ended).toBe("completed");
  expect(card().items.at(-2)).toMatchObject({ kind: "user", text: "Retry" });
  wait("confirmed", "completed", "Checked");
  expect(card().report).toBe("Checked");
});

it("keeps a reviewer live after the parent turn, including repeated assignments", async () => {
  const t = await project();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", provider: "codex", workspace: "local" });
  await waitFor(() => !!t.runners.length, "Codex runner");
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const events = new CodexEvents("root");
  const emit = (item: object, method = "item/completed") => {
    for (const event of events.notification(method, { threadId: "root", item })) hooks.onEvent(event);
  };
  const call = { type: "collabAgentToolCall", receiverThreadIds: ["child"], status: "completed" };
  emit({ ...call, tool: "spawnAgent", id: "launch", prompt: "Check tests" });
  await waitFor(() => t.results(thread.id).length === 1, "parent done");
  expect(statusOf(t, thread.id, "Check tests")).toBe("running");
  emit({ ...call, id: "wait", tool: "wait", agentsStates: { child: { status: "completed", message: "Done" } } });
  expect(agent(t, thread.id, "Check tests")?.report).toBe("Done");
  const again = { ...call, id: "again", tool: "followupTask" };
  emit({ ...again, status: "inProgress", prompt: "Check tests" }, "item/started");
  emit({ ...again, agentsStates: { child: { status: "running" } } });
  expect(agent(t, thread.id, "Check tests")?.items.at(-1)).toMatchObject({ kind: "user", text: "Check tests" });
  emit({ ...call, id: "end", tool: "wait", agentsStates: { child: { status: "completed", message: "Done again" } } });
  expect(agent(t, thread.id, "Check tests")?.report).toBe("Done again");
  expect(t.results(thread.id)).toHaveLength(1);
});

it("merges a late assignment and tool output and accepts a direct terminal follow-up", () => {
  const events = new CodexEvents("root");
  const history: StoredEvent[] = [];
  const send = (threadId: string, item: object, method = "item/completed") => {
    for (const e of events.notification(method, { threadId, item })) {
      if (e.type === "record") history.push({ threadId: "t", at: history.length, seq: history.length + 1, event: e.event });
    }
  };
  const card = () => {
    const { agents } = buildTimeline(history);
    expect(agents.size).toBe(1);
    return [...agents.values()][0];
  };
  const activity = { type: "subAgentActivity", id: "spawn", kind: "started", agentPath: "/root/test", agentThreadId: "a" };
  const call = { type: "collabAgentToolCall", receiverThreadIds: ["a"], status: "completed" };
  send("root", activity);
  send("root", { ...call, tool: "spawnAgent", id: "spawn", prompt: "Review this" });
  expect(card().prompt).toBe("Review this");
  const cmd = { type: "commandExecution", id: "ls", command: "ls" };
  send("a", cmd, "item/started");
  events.setThread("root", history.map(row => row.event));
  const request = events.storeRequest({ type: "tool", id: events.toolId("a", "ls"), name: "Bash", input: { command: "ls" } }, "a");
  expect(request).toMatchObject([{ type: "record", event: { kind: "task", change: "started", codex: { resumed: true } } }]);
  events.setThread("root", history.map(row => row.event));
  send("root", { ...call, id: "resume", tool: "wait", agentsStates: { a: { status: "running" } } });
  expect(card()).toMatchObject({ liveAfter: -1, lastTool: { name: "Bash" }, ended: null });
  send("root", { ...call, id: "end", tool: "wait", agentsStates: { a: { status: "errored", message: "Failed" } } });
  send("a", { ...cmd, exitCode: 0, aggregatedOutput: "README" });
  send("a", { ...cmd, id: "unseen", aggregatedOutput: "private" });
  expect(card().lastTool?.result?.text).toBe("README");
  expect(card().ended).toBe("failed");
  expect(JSON.stringify(history)).not.toContain("private");
  const again = { ...call, id: "retry", tool: "followupTask", prompt: "Retry", agentsStates: { a: { status: "completed", message: "Passed" } } };
  send("root", again);
  send("root", again);
  expect(card()).toMatchObject({ ended: "completed", error: null, report: "Passed" });
  expect(card().items.filter(i => i.kind === "user")).toHaveLength(1);
});
