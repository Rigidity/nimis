import { describe, expect, it } from "vitest";
import { makeBackend, makeClone, tempDir, waitFor } from "../test/helpers";
import type { RunnerHooks } from "./runner";

async function fixture() {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  const workers = new Map<string, { hooks: RunnerHooks; uuid: string; prompt: string }>();
  const boot = () => makeBackend(dir, { runner: (t, hooks) => ({
    send: (input, uuid) => { workers.set(t.id, { hooks, uuid, prompt: input.text }); },
    interrupt: async () => hooks.onExit(null),
    stop: async () => hooks.onExit(null),
    setModel: async () => {}, setPermissionMode: async () => {}, setEffort: async () => {},
    stopTask: async () => {}, backgroundTask: async () => false,
  }) });
  const t = await boot();
  const project = await t.backend.addProject(clone);
  const owner = await t.backend.createAssistant({ permissionMode: "default" });
  const input = { projectId: project.id, scope: "Simple layout fixes only", issues: [1, 2, 3, 3, 4, 5, 6, 7], exclude: [2], slots: 3, limit: 5, native: false };
  const finish = (id: string, text: string) => {
    const { hooks, uuid } = workers.get(id)!;
    hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text }] } });
    hooks.onEvent({ type: "record", event: { kind: "turn-end", ok: true, answers: [uuid], durationMs: 42, turns: 1, sessionCostUsd: null } });
  };
  return { ...t, dir, boot, owner, input, workers, finish, goals: t.backend.goals };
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
});
