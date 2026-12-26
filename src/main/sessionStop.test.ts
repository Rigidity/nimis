// How the backend stops its sessions' processes as nimis quits, and what an earlier nimis left running
// as it starts (see sessionProcesses.ts), through the real backend with the fake agent and a fake
// process table.

import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_OUTLIVED_QUIT } from "@shared/types";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { LEFTOVER_NOTE, RESUME_NUDGE } from "./resume";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import type { SessionRecord } from "./sessionProcesses";

const T0 = "Mon Dec 14 23:00:00 2026";

/** nimis's backend (10), and a Claude Code session (100) running a shell (101, its own group) that runs a dev server (102); the user's own Claude Code (200). */
const machine = () => [
  processRow(1, 0, 1, T0),
  processRow(5, 1, 5, T0, "nimis"),
  processRow(10, 5, 5, T0, "nimis helper"),
  processRow(100, 10, 100, T0, "claude"),
  processRow(101, 100, 101, T0, "zsh"),
  processRow(102, 101, 101, T0, "vite"),
  processRow(200, 1, 200, T0, "claude"),
];

/** A child process as the runner would hand it to `track`. */
const child = (pid: number) => ({ pid, once: () => {} });

type T = Awaited<ReturnType<typeof makeProject>>;

const records = (t: { store: T["store"] }) => t.store.getValue<SessionRecord[]>("sessionProcesses") ?? [];
const resumedEvents = (t: { backend: T["backend"] }, threadId: string) => t.backend.getEvents(threadId).flatMap((e) => (e.event.kind === "resumed" ? [e.event] : []));

/**
 * A thread busy in a slow turn whose session's process (100) is recorded. The fake agent runs at its
 * normal speed, so the turn is still going when the next backend starts: nimis "crashed" during it.
 */
async function busyThread(system = new FakeProcesses(machine())) {
  const first = await makeProject({ backend: { processSystem: system }, fake: { timeScale: 1 } });
  const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "slow", workspace: "local" });
  await waitFor(() => first.statusOf(thread.id) === "running" && first.runners.length === 1, "the turn");
  (first.runners[0] as unknown as { hooks: RunnerHooks }).hooks.track!(child(100));
  await waitFor(() => records(first).length === 1, "the session's process to be recorded");
  return { first, thread };
}

/** The backend that starts after `first` crashed, with signals and sessions logged in order. */
async function restart(first: T, system: FakeProcesses, backend: BackendOptions = {}) {
  // The crashed nimis's backend (10) is gone; this one is 11.
  system.rows.delete(10);
  system.rows.set(11, processRow(11, 5, 5, T0, "nimis helper"));
  system.self = 11;
  const order: string[] = [];
  const signal = system.signal.bind(system);
  system.signal = (pid, s) => {
    if (s === "SIGTERM") order.push(`SIGTERM ${pid}`);
    signal(pid, s);
  };
  const second = await makeBackend(first.dir, {
    backend: { processSystem: system, ...backend },
    runner: (t, hooks) => {
      order.push("session");
      return new FakeRunner(t, hooks, { timeScale: 0.02 });
    },
  });
  return { second, order };
}

const finished: T[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  // The "crashed" backends, whose slow turns are still going.
  for (const t of finished.splice(0)) await t.backend.shutdown();
});

describe("stopping sessions' processes", () => {
  it("stops a session's processes, and what they started, before a quit finishes", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const { first } = await busyThread(system);
    // Stopping the session ends its process, which hands its shell to launchd: only a snapshot taken
    // before can trace the shell and its dev server to the session.
    const stop = FakeRunner.prototype.stop;
    vi.spyOn(FakeRunner.prototype, "stop").mockImplementation(function (this: FakeRunner) {
      system.rows.delete(100);
      system.rows.set(101, { ...system.rows.get(101)!, ppid: 1 });
      return stop.call(this);
    });
    await first.backend.shutdown();
    expect(system.signalled("SIGTERM")).toEqual([101, 102]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect([...system.rows.keys()]).toEqual([1, 5, 10, 200]);
    expect(records(first)).toEqual([]);
  });

  it("lets sessions stop by themselves for a moment before signalling what's left", async () => {
    const system = new FakeProcesses(machine());
    const { first } = await busyThread(system);
    const order: string[] = [];
    const signal = system.signal.bind(system);
    system.signal = (pid, s) => {
      order.push(`${s} ${pid}`);
      signal(pid, s);
    };
    const stop = FakeRunner.prototype.stop;
    vi.spyOn(FakeRunner.prototype, "stop").mockImplementation(async function (this: FakeRunner) {
      await new Promise((r) => setTimeout(r, 100));
      order.push("stopped");
      return stop.call(this);
    });
    await first.backend.shutdown();
    expect(order[0]).toBe("stopped");
    expect(order).toContain("SIGTERM 100");
  });

  it("signals what a session runs even when the session never finishes stopping", async () => {
    const system = new FakeProcesses(machine());
    const { first } = await busyThread(system);
    vi.spyOn(FakeRunner.prototype, "stop").mockReturnValue(new Promise(() => {}));
    await first.backend.shutdown();
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102]);
  });

  it("stops what an earlier nimis left running before resuming its thread, and tells the session and the user", async () => {
    const { first, thread } = await busyThread();
    finished.push(first);
    // nimis crashes: nothing stops the session, which keeps working.
    const system = new FakeProcesses(machine());
    const open = system.hold();
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const { second, order } = await restart(first, system);
    const resumed = second.backend.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 50));
    // Nothing is resumed while the process table is still being read.
    expect(order).toEqual([]);
    open();
    await resumed;
    expect(order).toEqual(["SIGTERM 100", "SIGTERM 101", "SIGTERM 102", "session"]);
    expect(system.rows.has(200)).toBe(true);
    expect(resumedEvents(second, thread.id)).toMatchObject([{ leftover: true }]);
    const note = sent.mock.calls[0][0].text;
    expect(note.startsWith(RESUME_NUDGE)).toBe(true);
    expect(note).toContain(LEFTOVER_NOTE);
    expect(records(second)).toEqual([]);
    await second.backend.shutdown();
  });

  it("resumes a thread without the note when its earlier session had already exited", async () => {
    const { first, thread } = await busyThread();
    finished.push(first);
    // The session's process exited with nimis; only the user's own session runs.
    const system = new FakeProcesses(machine().filter((r) => r.pid < 100 || r.pid === 200));
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const { second } = await restart(first, system);
    await second.backend.resumeInterrupted();
    expect(system.signals).toEqual([]);
    expect(resumedEvents(second, thread.id)[0]).not.toHaveProperty("leftover");
    expect(sent.mock.calls[0][0].text).not.toContain(LEFTOVER_NOTE);
    await second.backend.shutdown();
  });

  it("doesn't resume a thread whose earlier session it can't make sure has stopped", async () => {
    const { first, thread } = await busyThread();
    finished.push(first);
    const system = new FakeProcesses(machine());
    system.list = () => Promise.reject(new Error("ps failed"));
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const { second } = await restart(first, system);
    await second.backend.resumeInterrupted();
    expect(resumedEvents(second, thread.id)).toHaveLength(0);
    expect(sent).not.toHaveBeenCalled();
    const errors = second.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "error" ? [e.event.text] : []));
    expect(errors.at(-1)).toContain("couldn't make sure its earlier session had stopped");
    // Kept for the next start to try again.
    expect(records(second)).toHaveLength(1);
    await second.backend.shutdown();
  });

  it("says the session kept running when the thread isn't resumed after all", async () => {
    const { first, thread } = await busyThread();
    finished.push(first);
    // Nimis can't tell where the session stopped, so it leaves the thread for the user.
    const { second } = await restart(first, new FakeProcesses(machine()), { readTranscript: async () => ({ received: new Set(), compactedAt: null }) });
    await second.backend.resumeInterrupted();
    const errors = second.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "error" ? [e.event.text] : []));
    expect(errors.at(-1)).toContain(SESSION_OUTLIVED_QUIT);
    await second.backend.shutdown();
  });

  it.each([
    { stopped: false, clear: false }, { stopped: false, clear: true },
    { stopped: true, clear: false }, { stopped: true, clear: true },
  ])("holds direct input during the sweep (pending Stop $stopped, cleared $clear)", async ({ stopped, clear }) => {
    const { first, thread } = await busyThread();
    finished.push(first);
    const system = new FakeProcesses(machine());
    const open = system.hold();
    if (!clear) vi.spyOn(system, "list").mockImplementationOnce(async () => {
      await system.gate;
      throw new Error("ps failed");
    });
    // Neither path resumes the old turn. New input must still wait for the sweep.
    if (stopped) first.store.setSetting("queuePauses", { reasons: {}, stopping: [thread.id], failuresLift: true });
    else await first.backend.updateSettings({ resumeOnLaunch: false });
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const { second, order } = await restart(first, system);
    const recovery = second.backend.resumeInterrupted();
    const delivery = second.backend.desktopDelivery(second.thread(thread.id)!, second.backend.getQueue(thread.id));
    second.backend.sendUserMessage(thread.id, "carry on", undefined, false, [1]);
    const queued = second.backend.sendAgentMessage(thread.id, "follow up", "peer");
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]);
    open();
    await recovery;
    expect(delivery).toBe("queue");
    if (!clear) {
      expect(order).toEqual([]);
      expect(sent).not.toHaveBeenCalled();
      expect(second.backend.getQueue(thread.id)).toMatchObject({
        paused: expect.stringContaining("earlier session"),
        items: [{ text: "carry on", fromUser: true, origin: { plainNames: [1] } }, { text: "follow up", id: queued?.messageId }],
      });
      expect(() => second.backend.resumeAgentQueue("peer", thread.id, second.backend.inspectQueue(thread.id, 10, 0).revision!, false, "bypassPermissions")).toThrow(/control was revoked/);
      second.backend.resumeQueue(thread.id);
    }
    await waitFor(() => order.includes("session"), "the session");
    expect(order).toEqual(clear ? ["SIGTERM 100", "SIGTERM 101", "SIGTERM 102", "session"] : ["session"]);
    await waitFor(() => second.statusOf(thread.id) === "idle" && !second.queued(thread.id).length, "both inputs");
    const inputs = second.backend.getEvents(thread.id).flatMap(({ event }) => event.kind === "user" ? [event] : []);
    expect(inputs).toMatchObject([
      { text: "slow" }, { text: "carry on", fromUser: true, plainNames: [1] },
      { text: "follow up", delegatedBy: "peer", uuid: queued?.messageId },
    ]);
    expect(inputs[2].fromUser).toBeFalsy();
    expect(sent.mock.calls.map(([, uuid]) => uuid)).toEqual(inputs.slice(1).map(m => m.uuid));
    expect(sent.mock.calls[0][0].fromUser).toBe(true);
    expect(sent.mock.calls[1][0].fromUser).toBeUndefined();
    expect(sent.mock.calls[1][0].origin).toContain("Queued message from thread peer.");
    expect(resumedEvents(second, thread.id)).toHaveLength(0);
    await second.backend.shutdown();
  });

  it("keeps an existing Stop and pause when a direct message arrives during a clean sweep", async () => {
    const { first, thread } = await busyThread();
    finished.push(first);
    first.store.enqueue({ id: "waiting", threadId: thread.id, text: "earlier", attachments: [], createdAt: 1 });
    first.store.setSetting("queuePauses", { reasons: { [thread.id]: "The turn was stopped." }, stopping: [thread.id], failuresLift: true });
    const system = new FakeProcesses(machine());
    const open = system.hold();
    const { second, order } = await restart(first, system);
    second.backend.sendMessage(thread.id, "carry on");
    open();
    await second.backend.resumeInterrupted();
    expect(order).not.toContain("session");
    expect(second.backend.getQueue(thread.id).paused).toBe("The turn was stopped.");
    expect(second.queued(thread.id)).toEqual(["earlier", "carry on"]);
    second.backend.resumeQueue(thread.id);
    await waitFor(() => second.statusOf(thread.id) === "idle" && !second.queued(thread.id).length, "both messages");
    expect(order.filter(event => event === "session")).toHaveLength(1);
    await second.backend.shutdown();
  });
});
