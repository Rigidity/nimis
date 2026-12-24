// Finding the ports a thread's commands listen on (see devServers.ts): lsof's output, the watch, and
// the backend showing them on the thread, with a fake process table and port lister.

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Thread, NimisApi } from "@shared/types";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeProject, waitFor } from "../test/helpers";
import { ACTIVE_FOR_MS, DEV_SERVER_POLL_MS, DevServerWatch, IDLE_POLL_MS, lsofPorts, parseLsof } from "./devServers";
import { createHandlers } from "./api";
import type { RunnerHooks } from "./runner";
import { SessionProcesses } from "./sessionProcesses";

const T0 = "Mon Dec 14 23:00:00 2026";

describe("parseLsof", () => {
  it("reads each process's listening ports, once each, from loopback and wildcard addresses", () => {
    const output = ["p101", "f20", "n*:5173", "f21", "n[::1]:5173", "p102", "f9", "n127.0.0.1:6006", "f10", "n192.168.1.4:7000", "n[::]:8080", ""].join("\n");
    expect(parseLsof(output)).toEqual(new Map([[101, [5173]], [102, [6006, 8080]]]));
  });

  it("ignores empty and malformed output", () => {
    expect(parseLsof("")).toEqual(new Map());
    expect(parseLsof("n*:80\npabc\nn*:81\np5\nn*:0\nn*:99999\nnnonsense")).toEqual(new Map());
  });
});

describe("SessionProcesses.threadProcesses", () => {
  it("finds what each thread's session runs, without the agent process itself", async () => {
    const system = new FakeProcesses([
      processRow(10, 1, 10, T0, "nimis"),
      processRow(100, 10, 100, T0, "claude"),
      processRow(101, 100, 101, T0, "zsh"),
      processRow(102, 101, 101, T0, "vite"),
      processRow(200, 10, 200, T0, "codex"),
      processRow(300, 1, 300, T0, "unrelated"),
    ]);
    const processes = new SessionProcesses({ load: () => [], save: () => {} }, system);
    expect(await processes.threadProcesses()).toEqual(new Map());
    // Nothing recorded: the process table isn't even read.
    expect(system.listCalls).toBe(0);
    await processes.track({ pid: 100, once: () => {} }, "a", "claude");
    await processes.track({ pid: 200, once: () => {} }, "b", "codex");
    const found = await processes.threadProcesses();
    expect(found.get("a")?.sort()).toEqual([101, 102]);
    expect(found.has("b")).toBe(false);
    // Clearing build output needs only one thread's, the agent process included.
    const pids = async (id: string) => (await processes.snapshot(id)).map((row) => row.pid).sort();
    expect(await pids("a")).toEqual([100, 101, 102]);
    expect(await pids("b")).toEqual([200]);
    expect(await pids("none")).toEqual([]);
  });
});

describe("DevServerWatch", () => {
  it("reports threads whose ports change, and clears them when the process or session stops", async () => {
    const source = { threads: new Map([["a", [101, 102]], ["b", [201]]]), async threadProcesses() { return this.threads; } };
    let listening = new Map([[102, [5173, 3000]], [201, [6006]]]);
    const asked: number[][] = [];
    const changed: string[] = [];
    const watch = new DevServerWatch(source, async (pids) => (asked.push(pids), listening), (id) => changed.push(id));
    await watch.poll();
    expect(asked).toEqual([[101, 102, 201]]);
    expect(watch.get("a")).toEqual([3000, 5173]);
    expect(watch.get("b")).toEqual([6006]);
    expect(changed).toEqual(["a", "b"]);
    // Nothing changed: nothing to tell.
    await watch.poll();
    expect(changed).toEqual(["a", "b"]);
    // a's dev server stops.
    listening = new Map([[201, [6006]]]);
    await watch.poll();
    expect(watch.get("a")).toBeUndefined();
    expect(changed).toEqual(["a", "b", "a"]);
    // Every session ends: no lsof needed to clear b.
    source.threads = new Map();
    await watch.poll();
    expect(watch.get("b")).toBeUndefined();
    expect(changed).toEqual(["a", "b", "a", "b"]);
    expect(asked).toHaveLength(3);
  });

  it("keeps the last ports when a look fails", async () => {
    let fail = false;
    const source = { threadProcesses: async () => new Map([["a", [101]]]) };
    const changed: string[] = [];
    const watch = new DevServerWatch(source, async () => {
      if (fail) throw new Error("lsof failed");
      return new Map([[101, [5173]]]);
    }, (id) => changed.push(id));
    await watch.poll();
    fail = true;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await watch.poll();
    } finally {
      console.warn = warn;
    }
    expect(watch.get("a")).toEqual([5173]);
    expect(changed).toEqual(["a"]);
  });
});

describe("DevServerWatch stopping", () => {
  it("reports nothing from a look still in progress when it stops, and survives a report that throws", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const source = { threadProcesses: async () => (await gate, new Map([["a", [101]]])) };
    const changed: string[] = [];
    const watch = new DevServerWatch(source, async () => new Map([[101, [5173]]]), (id) => changed.push(id));
    const look = watch.poll();
    watch.stop();
    release();
    await look;
    expect(changed).toEqual([]);

    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => void warnings.push(m);
    try {
      const throwing = new DevServerWatch({ threadProcesses: async () => new Map([["a", [101]], ["b", [102]]]) }, async () => new Map([[101, [1]], [102, [2]]]), (id) => {
        changed.push(id);
        if (id === "a") throw new Error("store closed");
      });
      await throwing.poll();
    } finally {
      console.warn = warn;
    }
    expect(changed).toEqual(["a", "b"]);
    expect(warnings).toHaveLength(1);
  });

  it("looks less often while every session is idle, and at the usual pace again once one works or it's woken", async () => {
    vi.useFakeTimers({ now: Date.now() });
    let looks = 0;
    let working = true;
    const watch = new DevServerWatch({ threadProcesses: async () => (looks++, new Map()) }, async () => new Map(), () => {}, undefined, () => working);
    /** How many times it looks in `ms`. */
    const during = async (ms: number) => {
      const before = looks;
      await vi.advanceTimersByTimeAsync(ms);
      return looks - before;
    };
    const usual = 60_000 / DEV_SERVER_POLL_MS;
    try {
      watch.wake(); // Not started yet.
      expect(looks).toBe(0);
      watch.start();
      expect(await during(60_000)).toBe(usual);
      working = false;
      // A server started as the turn ended is still noticed as soon as before.
      expect(await during(ACTIVE_FOR_MS - DEV_SERVER_POLL_MS)).toBe(usual - 1);
      expect(await during(10 * IDLE_POLL_MS)).toBe(10);
      working = true;
      expect(await during(DEV_SERVER_POLL_MS)).toBe(1);
      expect(await during(60_000)).toBe(usual);
      working = false;
      await during(ACTIVE_FOR_MS + IDLE_POLL_MS);
      const before = looks;
      watch.wake();
      expect(looks).toBe(before + 1);
      // Woken again and again, as by a run of tool calls, it looks no more often than usual.
      for (let i = 0; i < 300; i++) {
        await vi.advanceTimersByTimeAsync(100);
        watch.wake();
      }
      expect(looks - before).toBeLessThanOrEqual(1 + 30_000 / DEV_SERVER_POLL_MS);
      expect(await during(30_000)).toBe(30_000 / DEV_SERVER_POLL_MS);
      watch.stop();
      await vi.advanceTimersByTimeAsync(DEV_SERVER_POLL_MS);
      watch.wake();
      expect(await during(60_000)).toBe(0);
    } finally {
      watch.stop();
      vi.useRealTimers();
    }
  });

  it("doesn't poll by itself with an interval of 0", () => {
    const watch = new DevServerWatch({ threadProcesses: async () => { throw new Error("polled"); } }, async () => new Map(), () => {}, 0);
    watch.start();
    expect((watch as unknown as { timer: unknown }).timer).toBeNull();
  });
});

describe("a thread's listening ports", () => {
  let shutdown: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
  });

  it("show on the thread while its session's dev server runs, and go when it stops", async () => {
    const system = new FakeProcesses([
      processRow(1, 0, 1, T0),
      processRow(10, 1, 10, T0, "nimis"),
      processRow(100, 10, 100, T0, "claude"),
      processRow(101, 100, 101, T0, "zsh"),
      processRow(102, 101, 101, T0, "vite"),
    ]);
    const listening = new Map([[102, [5173]]]);
    const updates: Thread[] = [];
    const t = await makeProject({
      backend: { processSystem: system, listPorts: async (pids) => new Map([...listening].filter(([pid]) => pids.includes(pid))), devServerPollMs: 20 },
      fake: { timeScale: 1 },
      onEvent: (e) => void (e.type === "thread-updated" && updates.push(e.thread)),
    });
    shutdown = async () => {
      await t.backend.shutdown();
      // Shutting down doesn't wait for git to finish recording the turn in the test's repository.
      await t.backend.turnsRecorded();
    };
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
    await waitFor(() => t.runners.length === 1, "the session");
    await (t.runners[0] as unknown as { hooks: RunnerHooks }).hooks.track!({ pid: 100, once: () => {} });
    await waitFor(() => t.backend.getThread(thread.id)?.listeningPorts?.[0] === 5173, "the port to show");
    expect(t.backend.listThreads().find((x) => x.id === thread.id)?.listeningPorts).toEqual([5173]);
    expect(updates.some((u) => u.id === thread.id && u.listeningPorts?.[0] === 5173)).toBe(true);
    // Never written to the database.
    expect(t.store.getThread(thread.id)?.listeningPorts).toBeUndefined();
    // The dev server stops.
    system.rows.delete(102);
    listening.clear();
    await waitFor(() => t.backend.getThread(thread.id)?.listeningPorts === undefined, "the port to go");
    expect(updates.at(-1)?.listeningPorts).toBeUndefined();
  });
});

it("looks at the usual pace for turns, background work and sub-agents, and when a server may have changed or its ports are about to be seen", async () => {
  const t = await makeProject({ fake: { timeScale: 0.1 } });
  onTestFinished(async () => {
    await t.backend.shutdown();
    await t.backend.turnsRecorded();
  });
  const watch = t.backend["devServers"];
  const working = () => (watch as unknown as { working: () => boolean }).working();
  const wake = vi.spyOn(watch, "wake");
  /** How often `act` wakes the watch. */
  const wakes = async (act: () => unknown) => {
    wake.mockClear();
    await act();
    return wake.mock.calls.length;
  };
  expect(working()).toBe(false);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "background", workspace: "local", permissionMode: "bypassPermissions" });
  await waitFor(working, "the turn");
  // The turn ends while its command still runs.
  await waitFor(() => !t.backend["inTurn"](id) && t.backend["hasActiveTasks"](id), "the background command");
  // It could be a dev server, which can run for days.
  expect(working()).toBe(false);
  // Its report starts a turn of its own.
  await waitFor(working, "the report's turn");
  await waitFor(() => !working() && !t.backend["hasActiveTasks"](id), "everything to end");

  const event = (event: object) => t.backend["onAgentEvent"](id, { type: "record", event } as never);
  const task = (type: string, change: object) => event({ kind: "task", taskId: type, type, ambient: true, ...change });
  // A sub-agent Codex left working after the turn doesn't count as activity, but it can start a server.
  expect(await wakes(() => task("agent", { change: "started" }))).toBe(1);
  expect(working()).toBe(true);
  expect(await wakes(() => task("agent", { change: "ended", status: "completed" }))).toBe(1);
  // Stopping a server left running takes its port away.
  task("command", { change: "started" });
  expect(working()).toBe(false);
  expect(await wakes(() => task("command", { change: "ended", status: "stopped" }))).toBe(1);

  // A turn can be over before the next look, and a tool call can start a server.
  expect(await wakes(() => event({ kind: "tool-results", results: [] }))).toBe(1);
  expect(await wakes(() => event({ kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: 0, turnCostUsd: 0, answers: [] }))).toBeGreaterThan(0);
  const handlers = createHandlers(t.backend, {} as never);
  expect(await wakes(() => handlers.getEvents(id))).toBe(1);
  expect(await wakes(() => (handlers as unknown as NimisApi).getEvents(id, { version: null, seq: 0, count: 0 }))).toBe(1);
  expect(await wakes(() => handlers.previewProviderSwitch(id, "codex"))).toBe(1);
  expect(await wakes(() => handlers.previewRollback(id, 1))).toBe(1);
  expect(await wakes(() => handlers.getBuildOutput())).toBe(1);
  expect(await wakes(() => t.backend["stopRunner"](id))).toBeGreaterThan(0);
});

describe("lsofPorts", () => {
  it.skipIf(process.platform === "win32")("finds a real server's port, even alongside processes that listen on nothing", async () => {
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const found = await lsofPorts([process.pid, 1]);
      expect(found.get(process.pid)).toContain(port);
    } finally {
      server.close();
    }
  });
});
