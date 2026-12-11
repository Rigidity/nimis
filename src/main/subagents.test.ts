// Sub-agents through the real backend and the fake agent: what's stored, which tasks are live, the
// controls, and approvals a sub-agent asks for.

import { describe, expect, it } from "vitest";
import { buildTimeline, type Subagent, subagentStatus } from "../renderer/src/timelineItems";
import { makeBackend, makeProject, waitFor } from "../test/helpers";

type T = Awaited<ReturnType<typeof makeProject>>;

// Slower than the default test pace, so the turn reliably ends before the background agent does.
const project = () => makeProject({ fake: { timeScale: 0.05 } });

const start = (t: T, prompt: string, permissionMode: "default" | "bypassPermissions" = "bypassPermissions") =>
  t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode });

const timeline = (t: T, threadId: string) => buildTimeline(t.backend.getEvents(threadId));
const agent = (t: T, threadId: string, description: string): Subagent | undefined =>
  [...timeline(t, threadId).agents.values()].find((a) => a.description === description);
const live = (t: T, threadId: string) => new Set(t.backend.liveTasks()[threadId] ?? []);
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
    expect(t.backend.liveTasks()[thread.id]).toEqual([tests.taskId]);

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
    const thread = await start(t, "run an agent", "default");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(thread.id).length === 1, "the background agent's approval");
    const [request] = t.backend.pendingApprovals();
    expect(request).toMatchObject({ toolName: "Bash", agentId: agent(t, thread.id, "Check the test setup")!.taskId });
    // The turn is over, but the thread still needs the user, whichever came first.
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");

    t.backend.resolveApproval(request.id, false, "not now");
    // Nothing of the user's is running, so answering doesn't make the thread look busy.
    expect(t.statusOf(thread.id)).toBe("idle");
    await waitFor(() => t.results(thread.id).length === 2, "the background agent's turn");
    expect(t.statuses(thread.id).at(-1)).toBe("idle");
    expect(agent(t, thread.id, "Check the test setup")!.report).toMatch(/denied/);
  });

  it("keeps a failed turn's error once a background agent's approval is answered", async () => {
    const t = await project();
    const thread = await start(t, "run an agent and fail", "default");
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.results(thread.id).length === 1, "the failed turn and the approval");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(t.statusOf(thread.id)).toBe("error");
  });

  it("stops one sub-agent and the turn goes on", async () => {
    const t = await project();
    const thread = await start(t, "run a slow agent");
    await waitFor(() => !!agent(t, thread.id, "Survey the repo")?.taskId && live(t, thread.id).size === 2, "both agents to start");
    await t.backend.stopTask(thread.id, agent(t, thread.id, "Survey the repo")!.taskId!);

    await waitFor(() => t.results(thread.id).length === 1, "the turn's result");
    expect(t.results(thread.id)[0]).toMatchObject({ subtype: "success", is_error: false });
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
    expect(subagentStatus(tests, new Set(second.backend.liveTasks()[thread.id] ?? []), false)).toBe("interrupted");
    expect(tests.items.length).toBeGreaterThan(0);
  });
});
