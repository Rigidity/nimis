// How the backend stops its sessions' processes as nimis quits, and what an earlier nimis left running
// as it starts (see sessionProcesses.ts), through the real backend with the fake agent and a fake
// process table.

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { LEFTOVER_NOTE, RESUME_NUDGE } from "./resume";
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

/** A thread busy in a slow turn whose session's process (100) is recorded. */
async function busyThread(system: FakeProcesses) {
  const first = await makeProject({ backend: { processSystem: system } });
  const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "slow", workspace: "local" });
  await waitFor(() => first.statusOf(thread.id) === "running" && first.runners.length === 1, "the turn");
  (first.runners[0] as unknown as { hooks: RunnerHooks }).hooks.track!(child(100));
  await waitFor(() => records(first).length === 1, "the session's process to be recorded");
  return { first, thread };
}

afterEach(() => vi.restoreAllMocks());

describe("stopping sessions' processes", () => {
  it("stops a session's processes, and what they started, before a quit finishes", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const { first } = await busyThread(system);
    let finished = false;
    const quit = first.backend.shutdown().then(() => (finished = true));
    expect(finished).toBe(false);
    await quit;
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect([...system.rows.keys()]).toEqual([1, 5, 10, 200]);
    expect(records(first)).toEqual([]);
  });

  it("stops what an earlier nimis left running before resuming its thread, and tells the session and the user", async () => {
    const { first, thread } = await busyThread(new FakeProcesses(machine()));
    // nimis crashes: nothing stops the session, which keeps working.
    const system = new FakeProcesses(machine());
    const order: string[] = [];
    const signal = system.signal.bind(system);
    system.signal = (pid, s) => {
      order.push(`${s} ${pid}`);
      signal(pid, s);
    };
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const second = await makeBackend(first.dir, {
      backend: { processSystem: system },
      runner: (t, hooks) => {
        order.push("session");
        return new FakeRunner(t, hooks, { timeScale: 0.02 });
      },
    });
    await second.backend.resumeInterrupted();
    expect(order).toEqual(["SIGTERM 100", "SIGCONT 100", "SIGTERM 101", "SIGCONT 101", "SIGTERM 102", "SIGCONT 102", "session"]);
    expect(system.rows.has(200)).toBe(true);
    const resumed = second.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "resumed" ? [e.event] : []));
    expect(resumed).toMatchObject([{ leftover: true }]);
    const note = sent.mock.calls[0][0].text;
    expect(note.startsWith(RESUME_NUDGE)).toBe(true);
    expect(note).toContain(LEFTOVER_NOTE);
    expect(records(second)).toEqual([]);
    await second.backend.shutdown();
  });

  it("resumes a thread without the note when its earlier session had already exited", async () => {
    const { first, thread } = await busyThread(new FakeProcesses(machine()));
    // The session's process exited with nimis; only the user's own session runs.
    const system = new FakeProcesses(machine().filter((r) => r.pid < 100 || r.pid === 200));
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    const second = await makeBackend(first.dir, { backend: { processSystem: system } });
    await second.backend.resumeInterrupted();
    expect(system.signals).toEqual([]);
    const resumed = second.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "resumed" ? [e.event] : []));
    expect(resumed[0]).not.toHaveProperty("leftover");
    expect(sent.mock.calls[0][0].text).not.toContain(LEFTOVER_NOTE);
    await second.backend.shutdown();
  });
});
