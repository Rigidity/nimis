import { describe, expect, it, vi } from "vitest";
import { makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import type { RunnerHooks } from "./runner";

async function fixture() {
  const dir = tempDir();
  let now = Date.now();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/demo");
  const sends: string[] = [];
  const workers = new Map<string, { hooks: RunnerHooks; uuid: string; prompt: string }>();
  const boot = () => makeBackend(dir, { backend: { now: () => now }, runner: (t, hooks) => ({
    send: (input, uuid) => { sends.push(t.id); workers.set(t.id, { hooks, uuid, prompt: input.text }); },
    interrupt: async () => hooks.onExit(null),
    stop: async () => hooks.onExit(null),
    setModel: async () => {}, setPermissionMode: async () => {}, setEffort: async () => {},
    stopTask: async () => {}, backgroundTask: async () => false,
  }) });
  const t = await boot();
  const project = await t.backend.addProject(clone);
  const owner = await t.backend.createAssistant({ permissionMode: "default" });
  const input = { projectId: project.id, repo: "acme/demo", scope: "Simple layout fixes only", issues: [1, 2, 3, 3, 4, 5, 6, 7], exclude: [2], slots: 3, limit: 5, minutes: 30, native: false };
  const finish = (id: string, text: string) => {
    const { hooks, uuid } = workers.get(id)!;
    hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text }] } });
    hooks.onEvent({ type: "record", event: { kind: "turn-end", ok: true, answers: [uuid], durationMs: 42, turns: 1, sessionCostUsd: null } });
  };
  return { ...t, dir, advance: () => { now += 31 * 60000; }, sends, boot, owner, input, workers, finish, goals: t.backend.goals };
}

describe("assistant goals", () => {
  it("keeps three slots filled, separates decisions from verification and stops at the budget", async () => {
    const { goals, workers, input, finish, backend, store, owner } = await fixture();
    goals.start(input);
    const g = goals.current!;
    await waitFor(() => workers.size === 3, "three assignments");
    expect(g.jobs.filter(j => j.threadId).map(j => j.issue)).toEqual([1, 3, 4]);
    expect(g.jobs[1].state).toBe("excluded");
    const id = g.jobs[0].threadId!;
    expect(workers.get(id)!.prompt).toContain("No shipping permission");
    expect(workers.get(id)!.hooks.nimis.server().tools.every(t => t.readOnly)).toBe(true);
    store.updateThread(owner.id, { sessionId: "rotated" });
    finish(id, "DECISION: Which layout?");
    for (let i = 0; i < 5; i++) goals.wake();
    await waitFor(() => workers.size === 4, "one replacement");
    expect(g.jobs[0].state).toBe("decision");
    finish(g.jobs[2].threadId!, "REVIEW: Tests passed.");
    await waitFor(() => workers.size === 5, "last slot");
    expect(g.jobs[2].state).toBe("review");
    await goals.control(g.id, "verify", 3);
    for (const job of g.jobs.filter(j => j.state === "working")) finish(job.threadId!, "REVIEW: ok");
    await waitFor(() => g.state === "exhausted", "budget");
    expect(g.jobs[2].state).toBe("verified");
    expect(g.jobs.at(-1)?.state).toBe("waiting");
    expect(workers.size).toBe(5);
    backend.shutdown();
  });

  it("reconciles a missed completion on restart once and preserves pause and cancellation", async () => {
    const { goals, workers, input, finish, backend, boot } = await fixture();
    goals.start({ ...input, slots: 1 });
    await waitFor(() => workers.size === 1, "worker");
    const g = goals.current!;
    finish(g.jobs[0].threadId!, "REVIEW: test evidence");
    backend.shutdown();
    const second = (await boot()).backend;
    await waitFor(() => workers.size === 2, "recovery");
    expect(second.goals.current!.jobs[0].state).toBe("review");
    await second.goals.control(g.id, "pause");
    second.shutdown();
    const third = (await boot()).backend;
    expect(third.goals.current!.state).toBe("paused");
    await third.goals.control(g.id, "resume");
    await waitFor(() => workers.size === 3, "resume untouched issues");
    await third.goals.control(g.id, "cancel");
    await expect(third.goals.control(g.id, "resume")).rejects.toThrow();
    third.shutdown();
    const fourth = (await boot()).backend;
    expect(fourth.goals.current!.state).toBe("cancelled");
    expect(workers.size).toBe(3);
    fourth.shutdown();
  });

  it("pauses on an explicit stop and refuses automatic replay or hidden scope fields", async () => {
    const { goals, input, workers, backend } = await fixture();
    expect(() => goals.start({ ...input, slots: 100 })).toThrow();
    expect(() => goals.start(Object.assign({ ship: true }, input))).toThrow();
    goals.start({ ...input, slots: 1 });
    await waitFor(() => workers.size === 1, "first job");
    await backend.interruptThread(goals.current!.jobs[0].threadId!);
    expect(goals.current!.state).toBe("paused");
    expect(workers.size).toBe(1);
    backend.shutdown();
  });

  it("checks live approvals after lookup and allows only one replacement after the user answers", async () => {
    const { goals, input, workers, finish, backend, sends } = await fixture();
    goals.start({ ...input, slots: 2 });
    await waitFor(() => sends.length === 2, "two running workers");
    const [a, b] = sends;
    const original = backend.createThread.bind(backend);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const launch = vi.spyOn(backend, "createThread").mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    finish(a, "REVIEW: OK");
    await waitFor(() => launch.mock.calls.length > 0, "lookup");
    const approval = workers.get(b)!.hooks.requestApproval("Bash", {}, "test", undefined, new AbortController().signal);
    release();
    await waitFor(() => goals.current!.jobs.find(j => j.threadId === b)?.detail === "Waiting for approval", "held slot");
    expect(backend.listThreads(input.projectId)).toHaveLength(2);
    backend.resolveApproval(backend.pendingApprovals()[0].id, true);
    await approval;
    await waitFor(() => sends.length === 3, "replacement");
    await goals.control(goals.current!.id, "cancel");
    backend.shutdown();
  });

  it("never replays an approval or a busy assignment after restart", async () => {
    const { goals, input, workers, backend, boot, sends } = await fixture();
    goals.start({ ...input, slots: 2 });
    await waitFor(() => sends.length === 2, "both running");
    const a = sends[0];
    void workers.get(a)!.hooks.requestApproval("Bash", {}, "test", undefined, new AbortController().signal);
    expect(backend.pendingApprovals()).toHaveLength(1);
    backend.shutdown();
    const next = (await boot()).backend;
    await next.resumeInterrupted();
    expect(next.goals.current!.state).toBe("paused");
    expect(next.pendingApprovals()).toHaveLength(0);
    expect(sends).toHaveLength(2);
    next.shutdown();
  });

  it("honors disabled startup recovery and ignores unrelated repositories when deduplicating", async () => {
    const { goals, input, backend, boot, sends, store, finish } = await fixture();
    goals.start({ ...input, slots: 1 });
    await waitFor(() => sends.length === 1, "worker");
    const first = sends[0];
    expect(store.hasImplementation("ACME/demo#1")).toBe(true);
    await backend.addLink(first, "https://github.com/other/demo/issues/3", "implementing");
    await backend.updateSettings({ resumeOnLaunch: false });
    finish(first, "REVIEW: done");
    backend.shutdown();
    const next = (await boot()).backend;
    await next.resumeInterrupted();
    expect(next.goals.current!.state).toBe("paused");
    expect(sends).toHaveLength(1);
    await next.goals.control(next.goals.current!.id, "cancel");
    next.goals.start({ ...input, slots: 1 });
    await waitFor(() => sends.length === 2, "next issue");
    expect(next.goals.current!.jobs[0].state).toBe("blocked");
    expect(next.goals.current!.jobs[2].threadId).toBe(sends[1]);
    next.shutdown();
  });

  it("rechecks permissions after worktree setup", async () => {
    const { goals, input, backend, owner, sends } = await fixture();
    const create = backend.createThread.bind(backend);
    vi.spyOn(backend, "createThread").mockImplementationOnce(async (...args) => {
      const t = await create(...args);
      await backend.setPermissionMode(owner.id, "plan");
      return t;
    });
    goals.start({ ...input, slots: 1 });
    await waitFor(() => goals.current!.jobs[0].state === "blocked", "setup stopped");
    expect(goals.current!.state).toBe("paused");
    expect(sends).toHaveLength(0);
    backend.shutdown();
  });

  it("stops an overlong worker without spending another slot", async () => {
    const { goals, input, backend, sends, advance } = await fixture();
    goals.start({ ...input, slots: 1 });
    await waitFor(() => sends.length === 1, "running");
    advance();
    goals.wake();
    await waitFor(() => goals.current!.jobs[0].state === "blocked", "timeout");
    expect(goals.current!.state).toBe("paused");
    expect(sends).toHaveLength(1);
    backend.shutdown();
  });

  it.each(["timeout", "failure"])("aborts a pending assignment on %s while a lookup is stalled", async cause => {
    const { goals, input, backend, sends, workers, advance, finish } = await fixture();
    goals.start({ ...input, slots: 2 });
    await waitFor(() => sends.length === 2, "running");
    const create = backend.createThread.bind(backend);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const launch = vi.spyOn(backend, "createThread").mockImplementationOnce(async (...args) => {
      await gate;
      return create(...args);
    });
    finish(sends[0], "REVIEW: OK");
    await waitFor(() => launch.mock.calls.length === 1, "lookup");
    if (cause === "timeout") {
      advance();
      goals.wake();
      await waitFor(() => backend.getThread(sends[1])?.status === "idle", "independent deadline");
    } else workers.get(sends[1])!.hooks.onExit(new Error("worker crashed"));
    release();
    await waitFor(() => goals.current!.state === "paused" && !goals.current!.jobs.some(j => j.state === "claimed"), "assignment withheld");
    expect(backend.listThreads(input.projectId)).toHaveLength(2);
    backend.shutdown();
  });

  it("revoking owner permissions stops peers even after automatic pause", async () => {
    const { goals, input, backend, sends, workers, owner } = await fixture();
    goals.start({ ...input, slots: 2 });
    await waitFor(() => sends.length === 2, "both running");
    workers.get(sends[0])!.hooks.onExit(new Error("worker crashed"));
    await waitFor(() => goals.current!.state === "paused", "automatic pause");
    await backend.setPermissionMode(owner.id, "plan");
    expect(backend.getThread(sends[1])?.status).toBe("idle");
    backend.shutdown();
  });
});
