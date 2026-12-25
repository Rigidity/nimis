import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import type { FakeRunnerOptions } from "../sandbox/fakeRunner";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { isAlive, makeProject, tempDir, waitFor } from "../test/helpers";
import { CALM_MS, CommandMemory, defaultLimits, IDLE_LOOK_MS, LOOK_MS, memoryNote, type MemoryNotice, NEAR_LOOK_MS, PAUSE_GAP_MS, RESUME_GAP_MS, STEADY_MS } from "./commandMemory";
import type { MemoryPressure, MemorySystem } from "./machine";
import { realMemorySystem } from "./machine";
import { ProcessIndex, type ProcessRow, realProcessSystem, SessionProcesses, type SessionRecord } from "./sessionProcesses";

const GB = 1024 ** 3;
const T0 = "Thu Dec 24 22:00:00 2026";
const LIMITS = { soft: 9 * GB, hard: 14 * GB };
const row = (pid: number, ppid: number, pgid: number, command: string, started = T0) => processRow(pid, ppid, pgid, started, command);

/**
 * nimis (10) runs a Claude Code session (100) for thread t1 with an MCP server in its group (103), a build
 * (200, running 201 and 202) and a dev server (300, running 301), and one for t2 (500) with a build (600, 601).
 */
const machine = () => [
  row(1, 0, 1, "/sbin/launchd"),
  row(10, 1, 10, "nimis"),
  row(100, 10, 100, "/Applications/Nimis.app/claude"),
  row(103, 100, 100, "mcp-server"),
  row(200, 100, 200, "/bin/zsh"),
  row(201, 200, 200, "cargo"),
  row(202, 201, 200, "/repo/target/debug/deps/sage_wallet-6533"),
  row(300, 100, 300, "/bin/zsh"),
  row(301, 300, 300, "node"),
  row(500, 10, 500, "codex"),
  row(600, 500, 600, "/bin/zsh"),
  row(601, 600, 600, "rustc"),
  row(900, 1, 900, "Google Chrome"),
];

const child = (pid: number) => {
  const listeners: (() => void)[] = [];
  return { pid, once: (_: "exit", listener: () => void) => listeners.push(listener), exit: () => listeners.forEach((l) => l()) };
};

/** Sizes in GB by pid, and what the fake processes have suspended. */
class FakeMemory implements MemorySystem {
  level: MemoryPressure | null = "normal";
  sizes: Record<number, number> = {};
  /** Where resident sizes differ. */
  residents: Record<number, number> = {};
  footprints = 0;
  free = 20;
  constructor(private system: FakeProcesses) {}
  async pressure() {
    if (!this.level) throw new Error("no sysctl");
    return this.level;
  }
  async available() {
    return this.free * GB;
  }
  private read(sizes: Record<number, number>) {
    return new Map([...this.system.rows.keys()].map((pid) => [pid, { bytes: (sizes[pid] ?? 0) * GB, stopped: this.system.suspended.has(pid) }]));
  }
  async resident() {
    return this.read({ ...this.sizes, ...this.residents });
  }
  async footprint() {
    this.footprints++;
    return this.read(this.sizes);
  }
}

async function setup(rows: ProcessRow[] = machine()) {
  const system = new FakeProcesses(rows);
  system.clock = Date.parse(`${T0} UTC`) + 60_000;
  const memory = new FakeMemory(system);
  const storage = { records: [] as SessionRecord[], load() { return this.records; }, save(r: SessionRecord[]) { this.records = structuredClone(r); } };
  const sessions = new SessionProcesses(storage, system, "now");
  const claude = child(100);
  await sessions.track(claude, "t1", "claude");
  await sessions.track(child(500), "t2", "codex");
  const told: MemoryNotice[] = [];
  let busy = true;
  const watch = new CommandMemory(sessions, system, memory, (notice) => told.push(notice), () => busy, LIMITS, () => system.clock);
  /** Looks `ms` after the last look. */
  const lookAfter = async (ms = 1_000) => {
    system.clock += ms;
    await watch.look();
  };
  const paused = () => [...system.suspended].sort((a, b) => a - b);
  return { system, memory, storage, sessions, claude, told, watch, lookAfter, paused, idle: () => (busy = false) };
}

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("a command's processes", () => {
  it("are everything started from one process the agent started, without the agent's own", async () => {
    const { sessions } = await setup();
    const commands = (await sessions.commands()).map((c) => [c.threadId, c.rows.map((r) => r.pid).sort((a, b) => a - b)]);
    expect(commands).toEqual([["t1", [103]], ["t1", [200, 201, 202]], ["t1", [300, 301]], ["t2", [600, 601]]]);
  });

  it("include what the shell handed to launchd, but nothing the agent runs its commands through", async () => {
    const { sessions } = await setup([
      ...machine(),
      row(203, 1, 200, "node"),
      row(104, 1, 100, "helper"),
      // A helper of Claude Code's own, and a Nimis one of its commands started, which looks after its own.
      row(105, 100, 105, "/Applications/Nimis.app/claude"),
      row(106, 105, 106, "/bin/zsh"),
      row(510, 500, 510, "/opt/codex-exec-server"),
      row(511, 510, 511, "/bin/zsh"),
      row(512, 510, 512, "/bin/zsh"),
    ]);
    const commands = (await sessions.commands()).map((c) => c.rows.map((r) => r.pid).sort((a, b) => a - b));
    expect(commands).toEqual([[103], [200, 201, 202, 203], [300, 301], [104], [106], [600, 601], [511], [512]]);
  });

  it("never include this Nimis or what it started, even in the agent's group or recorded as a session", async () => {
    // A session's shell started this Nimis (10), which started 11.
    const table = [row(1, 0, 1, "launchd"), row(100, 1, 100, "claude"), row(200, 100, 100, "zsh"), row(10, 200, 100, "nimis"), row(11, 10, 100, "node"), row(12, 1, 100, "helper")];
    const index = new ProcessIndex(table, 10);
    const record = (pid: number): SessionRecord => ({ launch: "now", pid, started: T0, threadId: "t1", provider: "claude" });
    // Its ancestors aren't touched either.
    expect(index.commandsOf(record(100))).toEqual([]);
    expect(index.commandsOf(record(10))).toEqual([]);
    const beside = new ProcessIndex([row(1, 0, 1, "launchd"), row(10, 1, 10, "nimis"), row(100, 10, 100, "claude"), row(11, 10, 100, "node"), row(12, 1, 100, "helper")], 10);
    expect(beside.commandsOf(record(100)).map((rows) => rows.map((r) => r.pid))).toEqual([[12]]);
  });

  it("leave out a server every thread shares, but not its client or one of their own", async () => {
    const { sessions } = await setup([...machine(), row(204, 201, 200, "sccache"), row(205, 204, 200, "rustc"), row(207, 206, 206, "/opt/homebrew/bin/sccache"), row(206, 204, 206, "/opt/homebrew/bin/sccache"), row(208, 207, 206, "rustc"), row(209, 201, 209, "mongod")]);
    expect((await sessions.commands())[1].rows.map((r) => r.pid).sort()).toEqual([200, 201, 202, 204, 205, 209]);
  });
});

describe("a command over the hard limit", () => {
  it("is ended with everything it started, and nothing else is touched", async () => {
    const t = await setup();
    Object.assign(t.memory.sizes, { 202: 13.5, 201: 0.6, 301: 6, 601: 8, 900: 30, 100: 20 });
    await t.lookAfter();
    expect(t.system.signalled("SIGTERM")).toEqual([200, 201, 202]);
    expect([...t.system.rows.keys()]).toEqual([1, 10, 100, 103, 300, 301, 500, 600, 601, 900]);
    await t.lookAfter();
    expect(t.told).toEqual([{ threadId: "t1", action: "ended", bytes: 14.1 * GB, limit: LIMITS.hard, largest: { name: "sage_wallet-6533", pid: 202, bytes: 13.5 * GB } }]);
    expect(t.storage.records.some((r) => r.held)).toBe(false);
  });

  it("is told of before it's signalled, so its agent knows why by the time it fails", async () => {
    const t = await setup();
    t.memory.sizes[202] = 20;
    const toldBy: number[] = [];
    const signal = t.system.signal.bind(t.system);
    t.system.signal = (pid, s) => {
      toldBy.push(t.told.length);
      signal(pid, s);
    };
    await t.lookAfter();
    expect(new Set(toldBy)).toEqual(new Set([1]));
  });

  it("is ended even while memory is free, or can't be read", async () => {
    for (const level of ["normal", null] as const) {
      const t = await setup();
      t.memory.level = level;
      t.memory.sizes[202] = 14;
      await t.lookAfter();
      expect(t.system.rows.has(202)).toBe(false);
    }
  });

  it("is killed when it ignores SIGTERM, and what it started meanwhile goes too", async () => {
    const t = await setup();
    t.system.rows.get(202)!.ignoresTerm = true;
    t.memory.sizes[202] = 20;
    const signal = t.system.signal.bind(t.system);
    t.system.signal = (pid, s) => {
      // cargo moves on to its next test as this one ends.
      if (pid === 202 && s === "SIGKILL") t.system.rows.set(210, row(210, 1, 200, "sage_api-1"));
      signal(pid, s);
    };
    await t.lookAfter();
    expect(t.system.signalled("SIGKILL")).toEqual([202]);
    expect([200, 201, 202, 210].filter((pid) => t.system.rows.has(pid))).toEqual([]);
    expect(t.system.rows.has(301)).toBe(true);
  });

  it("goes on being ended until it has gone, whatever it uses by then, and is told of once", async () => {
    const t = await setup();
    for (const pid of [200, 201, 202]) t.system.rows.get(pid)!.unkillable = true;
    t.memory.sizes[202] = 20;
    await t.lookAfter();
    // It has given its memory back, but not exited.
    t.memory.sizes[202] = 0;
    await t.lookAfter();
    for (const pid of [200, 201, 202]) t.system.rows.get(pid)!.unkillable = false;
    await t.lookAfter();
    expect([200, 201, 202].filter((pid) => t.system.rows.has(pid))).toEqual([]);
    expect(t.told).toHaveLength(1);
    const note = () => t.watch.takeNote("t1", "sub", { id: "call", background: false, ms: 100_000 });
    expect([note(), note()].map(Boolean)).toEqual([true, false]);
  });

  it("isn't lost when the process table can't be read partway, even once its shell and session have gone", async () => {
    const t = await setup();
    t.system.rows.get(202)!.ignoresTerm = true;
    t.memory.sizes[202] = 20;
    const list = t.system.list.bind(t.system);
    const signal = t.system.signal.bind(t.system);
    t.system.signal = (pid, s) => {
      signal(pid, s);
      if (pid !== 202 || s !== "SIGTERM") return;
      t.system.rows.get(202)!.ppid = 1;
      t.system.rows.delete(100);
      t.system.list = () => Promise.reject(new Error("ps timed out"));
    };
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(true);
    Object.assign(t.system, { list, signal });
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(false);
  });

  it("is told to the sub-agent whose call it was, once", async () => {
    const t = await setup();
    t.memory.sizes[202] = 20;
    await t.lookAfter();
    const note = (agent: string | undefined, ms: number, background = false, thread = "t1") => t.watch.takeNote(thread, agent, { id: "call", background, ms });
    // The main agent gets a message; the others ran something else.
    expect([note(undefined, 61_000), note("sub", 5_000), note("sub", 61_000, true), note("sub", 61_000, false, "t2")]).toEqual([undefined, undefined, undefined, undefined]);
    expect(note("sub", 60_500)).toMatch(/^From Nimis: Ended one of this thread's commands, probably the one you just ran\..*sage_wallet-6533 \(pid 202, 20\.0 GB\).*fewer tests, test threads or jobs\.$/);
    expect(note("sub", 60_500)).toBeUndefined();
  });

  it("isn't told to a sub-agent long after", async () => {
    const t = await setup();
    t.memory.sizes[202] = 20;
    await t.lookAfter();
    t.system.clock += 10_001;
    expect(t.watch.takeNote("t1", "sub", { id: "call", background: false, ms: 100_000 })).toBeUndefined();
  });
});

describe("a command over the soft limit", () => {
  it("runs on while memory is free", async () => {
    const t = await setup();
    t.memory.sizes[202] = 13;
    for (let i = 0; i < 5; i++) await t.lookAfter();
    expect(t.system.signals).toEqual([]);
    expect(t.told).toEqual([]);
  });

  it("is suspended while memory is short, the largest first, and goes on once it has been free for a while", async () => {
    const t = await setup();
    t.memory.level = "raised";
    Object.assign(t.memory.sizes, { 202: 10, 301: 12, 601: 8.9 });
    await t.lookAfter();
    expect(t.system.signals).toEqual([[300, "SIGSTOP"], [301, "SIGSTOP"]]);
    expect(t.told).toMatchObject([{ threadId: "t1", action: "paused", bytes: 12 * GB }]);
    // Given a moment to help first.
    await t.lookAfter(PAUSE_GAP_MS - 1);
    expect(t.paused()).toEqual([300, 301]);
    await t.lookAfter(1);
    expect(t.paused()).toEqual([200, 201, 202, 300, 301]);

    t.memory.level = "normal";
    await t.lookAfter();
    await t.lookAfter(CALM_MS - 1);
    expect(t.paused()).toHaveLength(5);
    await t.lookAfter(1);
    expect(t.paused()).toEqual([200, 201, 202]);
    await t.lookAfter(RESUME_GAP_MS - 1);
    expect(t.paused()).toEqual([200, 201, 202]);
    await t.lookAfter(1);
    expect(t.paused()).toEqual([]);
    // Suspended again, it isn't told again.
    t.memory.level = "critical";
    await t.lookAfter(PAUSE_GAP_MS);
    expect(t.paused()).toEqual([300, 301]);
    expect(t.told).toHaveLength(2);
  });

  it("isn't suspended when it can't be told whether memory is short", async () => {
    const t = await setup();
    t.memory.level = null;
    t.memory.sizes[202] = 13;
    await t.lookAfter();
    expect(t.system.signals).toEqual([]);
  });

  it("isn't suspended if it exits while it's measured, nor is a process that has its pid since", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    const footprint = t.memory.footprint.bind(t.memory);
    t.memory.footprint = async () => {
      const uses = await footprint();
      for (const pid of [200, 201]) t.system.rows.delete(pid);
      t.system.rows.set(202, row(202, 1, 202, "UserApp", "Thu Dec 24 22:01:00 2026"));
      return uses;
    };
    await t.lookAfter();
    expect(t.system.signals).toEqual([]);
    expect(t.told).toEqual([]);
    expect(t.storage.records.some((r) => r.held)).toBe(false);
  });

  it("isn't suspended if its session goes while it's measured, as nothing would find it again", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    const footprint = t.memory.footprint.bind(t.memory);
    t.memory.footprint = async () => {
      const uses = await footprint();
      for (const pid of [100, 103]) t.system.rows.delete(pid);
      t.claude.exit();
      await vi.waitFor(() => expect(t.storage.records.map((r) => r.pid)).toEqual([500]));
      return uses;
    };
    await t.lookAfter();
    expect(t.system.signals).toEqual([]);
    expect(t.told).toEqual([]);
  });

  it("stays suspended when memory is free only for a moment", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    await t.lookAfter();
    for (const level of ["normal", null, "normal", "raised", "normal"] as const) {
      t.memory.level = level;
      await t.lookAfter(CALM_MS - 1);
    }
    expect(t.paused()).toEqual([200, 201, 202]);
    expect(t.system.signalled("SIGCONT")).toEqual([]);
  });

  it("goes on when it should even if no thread has anything running", async () => {
    const t = await setup();
    t.idle();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    vi.useFakeTimers();
    try {
      const over = async (ms: number) => {
        for (let at = 0; at < ms; at += NEAR_LOOK_MS) {
          t.system.clock += NEAR_LOOK_MS;
          await vi.advanceTimersByTimeAsync(NEAR_LOOK_MS);
        }
      };
      t.watch.start();
      await over(LOOK_MS);
      expect(t.paused()).toEqual([200, 201, 202]);
      t.memory.level = "normal";
      await over(CALM_MS + 2 * LOOK_MS);
      expect(t.paused()).toEqual([]);
    } finally {
      t.watch.stop();
      vi.useRealTimers();
    }
  });

  it("isn't suspended once its session has gone, as nothing would come of telling the thread", async () => {
    const t = await setup();
    t.system.rows.delete(100);
    t.system.rows.get(103)!.ppid = 1;
    t.claude.exit();
    await vi.waitFor(() => expect(t.storage.records.find((r) => r.pid === 100)?.left).toHaveLength(1));
    t.memory.level = "raised";
    t.memory.sizes[103] = 10;
    await t.lookAfter();
    expect(t.system.signals).toEqual([]);
    expect(t.told).toEqual([]);
  });

  it("has what it had just started suspended too", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    await t.lookAfter();
    t.system.rows.set(208, row(208, 201, 200, "rustc"));
    await t.lookAfter();
    expect(t.paused()).toEqual([200, 201, 202, 208]);
  });

  it("isn't suspended while git runs in it", async () => {
    const t = await setup([...machine(), row(209, 200, 200, "/usr/bin/git")]);
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    await t.lookAfter();
    expect(t.paused()).toEqual([]);
    t.system.rows.delete(209);
    await t.lookAfter();
    expect(t.paused()).toEqual([200, 201, 202]);
  });

  it("leaves what someone else suspended for them to resume", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    t.system.suspended = new Set([202]);
    await t.lookAfter();
    expect(t.system.signals).toEqual([[200, "SIGSTOP"], [201, "SIGSTOP"]]);
    t.memory.level = "normal";
    await t.lookAfter();
    await t.lookAfter(CALM_MS);
    expect(t.paused()).toEqual([202]);
  });

  it("is suspended even beside a larger one that someone else suspended", async () => {
    const t = await setup();
    t.memory.level = "raised";
    Object.assign(t.memory.sizes, { 202: 10, 301: 12 });
    t.system.suspended = new Set([300, 301]);
    await t.lookAfter();
    expect(t.system.signalled("SIGSTOP")).toEqual([200, 201, 202]);
  });

  it("is still ended over the hard limit, or once its session has gone", async () => {
    const t = await setup();
    t.memory.level = "raised";
    Object.assign(t.memory.sizes, { 202: 10, 301: 11 });
    await t.lookAfter();
    await t.lookAfter(PAUSE_GAP_MS);
    t.memory.sizes[202] = 14;
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(false);
    // The session ends, leaving the suspended command to launchd.
    for (const pid of [100, 103]) t.system.rows.delete(pid);
    t.system.rows.get(300)!.ppid = 1;
    t.claude.exit();
    await vi.waitFor(() => expect(t.storage.records.find((r) => r.pid === 100)?.left).toBeDefined());
    await t.lookAfter();
    expect(t.system.rows.has(301)).toBe(false);
    await t.lookAfter();
    expect(t.told.map((n) => n.action)).toEqual(["paused", "paused", "ended"]);
    expect(t.storage.records.map((r) => r.pid)).toEqual([500]);
  });
});

describe("a suspended command", () => {
  const suspended = async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    await t.lookAfter();
    return t;
  };

  it("is saved before it's suspended, and forgotten once it goes on or exits", async () => {
    const t = await setup();
    t.memory.level = "raised";
    t.memory.sizes[202] = 10;
    const saved: number[] = [];
    const signal = t.system.signal.bind(t.system);
    t.system.signal = (pid, s) => {
      if (s === "SIGSTOP") saved.push(t.storage.records[0].held?.length ?? 0);
      signal(pid, s);
    };
    await t.lookAfter();
    expect(saved).toEqual([3, 3, 3]);
    t.system.rows.delete(202);
    await t.lookAfter();
    expect(t.storage.records[0].held?.map((r) => r.pid)).toEqual([200, 201]);
    t.memory.level = "normal";
    await t.lookAfter();
    await t.lookAfter(CALM_MS);
    expect(t.storage.records[0].held).toBeUndefined();
  });

  it("is ended by the next start after a crash, even when its shell and session have gone", async () => {
    const t = await suspended();
    for (const pid of [100, 200, 201, 500]) t.system.rows.delete(pid);
    t.system.rows.get(202)!.ppid = 1;
    t.storage.records = t.storage.records.map(({ owner: _, ...r }) => r);
    await new SessionProcesses(t.storage, t.system, "next").sweep();
    expect(t.system.rows.has(202)).toBe(false);
    expect(t.storage.records).toEqual([]);
  });

  it("is ended by a quit, and nothing is suspended once that has begun", async () => {
    const t = await suspended();
    t.watch.stop();
    t.system.rows.delete(200);
    t.system.rows.get(201)!.ppid = 1;
    await t.sessions.stopAll(await t.sessions.snapshot());
    expect([201, 202].some((pid) => t.system.rows.has(pid))).toBe(false);

    for (const [size, level] of [[20, "normal"], [10, "raised"]] as const) {
      const quitting = await setup();
      quitting.memory.level = level;
      quitting.memory.sizes[202] = size;
      const footprint = quitting.memory.footprint.bind(quitting.memory);
      quitting.memory.footprint = () => {
        quitting.watch.stop();
        return footprint();
      };
      await quitting.lookAfter();
      expect(quitting.system.signals).toEqual([]);
    }
    // As it makes sure of what it's about to suspend.
    const last = await setup();
    last.memory.level = "raised";
    last.memory.sizes[202] = 10;
    const list = last.system.list.bind(last.system);
    let lists = 0;
    last.system.list = () => {
      if (++lists === 2) last.watch.stop();
      return list();
    };
    await last.lookAfter();
    expect(lists).toBe(2);
    expect(last.system.signals).toEqual([]);
  });
});

describe("looking", () => {
  it("reads the full figure only once a command could be near a limit, or memory is short", async () => {
    const t = await setup();
    t.memory.sizes[202] = 4;
    await t.lookAfter();
    expect(t.memory.footprints).toBe(0);
    t.memory.sizes[202] = 5;
    await t.lookAfter();
    expect(t.memory.footprints).toBe(1);
    // Most of it compressed, so what's resident says little.
    Object.assign(t.memory, { level: "raised", sizes: { 202: 14 }, residents: { 202: 1 } });
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(false);
  });

  it("reads the exact figure less often for a command that stays the same size, until it grows", async () => {
    const t = await setup();
    t.memory.sizes[202] = 6;
    for (let i = 0; i < 8; i++) await t.lookAfter(1_000);
    expect(t.memory.footprints).toBe(1);
    await t.lookAfter(STEADY_MS);
    expect(t.memory.footprints).toBe(2);
    t.memory.sizes[202] = 8;
    await t.lookAfter(1_000);
    expect(t.memory.footprints).toBe(3);
    t.memory.sizes[202] = 14;
    await t.lookAfter(1_000);
    expect(t.system.rows.has(202)).toBe(false);
  });

  it("doesn't end a command for files it has mapped, between exact figures either", async () => {
    const t = await setup();
    t.memory.sizes[202] = 1;
    t.memory.residents[202] = 20;
    for (let i = 0; i < 5; i++) await t.lookAfter(1_000);
    expect(t.memory.footprints).toBe(1);
    expect(t.system.signals).toEqual([]);
  });

  it("goes by resident memory when the exact figure can't be read only while memory may be short, and says so once", async () => {
    const t = await setup();
    t.memory.footprint = () => Promise.reject(new Error("no top"));
    t.memory.sizes[202] = 14;
    await t.lookAfter();
    await t.lookAfter();
    // It may be files it has mapped.
    expect(t.system.rows.has(202)).toBe(true);
    t.memory.level = "raised";
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(false);
    expect(vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes("read exactly"))).toHaveLength(1);
  });

  it("reads the exact figure again on the next look when that failed", async () => {
    const t = await setup();
    const footprint = t.memory.footprint.bind(t.memory);
    t.memory.footprint = () => Promise.reject(new Error("no top"));
    t.memory.sizes[202] = 14;
    await t.lookAfter(1_000);
    expect(t.system.rows.has(202)).toBe(true);
    t.memory.footprint = footprint;
    await t.lookAfter(1_000);
    expect(t.system.rows.has(202)).toBe(false);
  });

  it("comes sooner while a command is near a limit, and seldom while no thread works", async () => {
    const t = await setup();
    vi.useFakeTimers();
    try {
      const looks = vi.spyOn(t.watch, "look");
      const over = async (ms: number) => {
        looks.mockClear();
        for (let at = 0; at < ms; at += NEAR_LOOK_MS) {
          t.system.clock += NEAR_LOOK_MS;
          await vi.advanceTimersByTimeAsync(NEAR_LOOK_MS);
        }
        return looks.mock.calls.length;
      };
      t.watch.start();
      await over(LOOK_MS);
      expect(await over(10 * LOOK_MS)).toBe(10);
      // Halfway there, but no larger than it was.
      t.memory.sizes[202] = 5;
      await over(2 * LOOK_MS);
      expect(await over(10 * LOOK_MS)).toBe(10);
      // Growing, though it's still under the soft limit.
      while (!(await over(NEAR_LOOK_MS)));
      const looked: number[] = [];
      for (const size of [6.2, 7.4, 8.6]) {
        t.memory.sizes[202] = size;
        looked.push(await over(NEAR_LOOK_MS));
      }
      // Seen at the usual pace, and followed a second later.
      expect(looked).toEqual([0, 1, 1]);
      // Halfway while memory is short is close enough.
      Object.assign(t.memory, { level: "raised", sizes: { 202: 5 } });
      await over(LOOK_MS);
      expect(await over(10 * NEAR_LOOK_MS)).toBe(10);
      t.memory.level = "normal";
      t.memory.sizes[202] = 9;
      await over(LOOK_MS);
      expect(await over(10 * NEAR_LOOK_MS)).toBe(10);
      t.memory.sizes[202] = 1;
      t.idle();
      await over(IDLE_LOOK_MS);
      expect(await over(2 * IDLE_LOOK_MS)).toBe(2);
      t.watch.stop();
      expect(await over(IDLE_LOOK_MS)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("knows what each command uses and when it started, also while it looks again", async () => {
    const t = await setup([...machine(), row(400, 100, 400, "make", "Thu Dec 24 22:00:30 2026")]);
    Object.assign(t.memory.sizes, { 202: 2, 301: 1, 400: 3, 601: 5 });
    const at = (time: string) => Date.parse(`Thu Dec 24 ${time} 2026 UTC`);
    const used = [["t1", "22:00:00", 0], ["t1", "22:00:00", 2], ["t1", "22:00:00", 1], ["t1", "22:00:30", 3], ["t2", "22:00:00", 5]]
      .map(([threadId, time, gb]) => ({ threadId, startedAt: at(String(time)), bytes: Number(gb) * GB }));
    await t.lookAfter();
    await t.lookAfter();
    expect(t.watch.used).toHaveLength(used.length);
    expect(t.watch.used).toEqual(expect.arrayContaining(used));
    const looking = t.lookAfter();
    expect(t.watch.used).toHaveLength(used.length);
    await looking;
    for (const pid of [103, 200, 201, 202, 300, 301, 400, 600, 601]) t.system.rows.delete(pid);
    await t.lookAfter();
    expect(t.watch.used).toEqual([]);
  });

  it("says once that it can't look, and carries on", async () => {
    const t = await setup();
    const list = t.system.list.bind(t.system);
    t.system.list = () => Promise.reject(new Error("no ps"));
    await t.lookAfter();
    await t.lookAfter();
    expect(vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes("Couldn't check how much memory"))).toHaveLength(1);
    t.system.list = list;
    t.memory.sizes[202] = 20;
    await t.lookAfter();
    expect(t.system.rows.has(202)).toBe(false);
  });

  it("does so at the pace the docs give", () => {
    expect([LOOK_MS, NEAR_LOOK_MS, IDLE_LOOK_MS, CALM_MS, RESUME_GAP_MS]).toEqual([2_000, 1_000, 30_000, 10_000, 15_000]);
  });

  it("takes a quarter and two fifths of this computer's memory as the limits", () => {
    expect(defaultLimits(36 * GB)).toEqual({ soft: 9 * GB, hard: 14.4 * GB });
  });
});

describe("telling the thread", () => {
  /** A thread whose session (100) runs a build (200, 201). */
  async function thread(prompt: string, options: BackendOptions = {}, fake: FakeRunnerOptions = { timeScale: 1 }) {
    const system = new FakeProcesses([row(1, 0, 1, "launchd"), row(10, 1, 10, "nimis"), row(100, 10, 100, "claude"), row(200, 100, 200, "zsh"), row(201, 200, 200, "cargo")]);
    const memory = new FakeMemory(system);
    const t = await makeProject({ backend: { processSystem: system, memorySystem: memory, memoryLimits: LIMITS, ...options }, fake });
    onTestFinished(() => t.backend.shutdown());
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.runners.length === 1, "the session");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await hooks.track!({ pid: 100, once: () => {} });
    const look = () => t.backend["commandMemory"].look();
    const notes = () => t.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" && event.fromNimis ? [event.text] : []));
    return { ...t, id, system, memory, hooks, look, notes };
  }

  it("steers the message into the turn that's running, and tells a sub-agent as its call returns", async () => {
    const t = await thread("slow");
    t.memory.sizes[201] = 20;
    await t.look();
    expect(t.hooks.note!("sub", { id: "call", background: false })).toMatch(/Ended one of this thread's commands/);
    expect(t.notes()).toEqual([expect.stringMatching(/^From Nimis: Ended one of this thread's commands\. It was using 20\.0 GB of memory, most of it in cargo .* If a sub-agent ran it/)]);
    expect(t.backend.getQueue(t.id).items).toEqual([]);
    // It changes nothing about what the turn is for, which other threads are only messaged under.
    expect(() => t.backend["checkIdleSender"](t.id, "worker")).not.toThrow();
    // Unlike news of another thread.
    t.backend["deliverMessage"](t.id, "news", { unsnooze: false, steer: true, watch: [{ event: "finished", source: "other", key: "k", line: "news", urgent: true, checks: true }] });
    expect(() => t.backend["checkIdleSender"](t.id, "worker")).toThrow(/Instructions changed/);
  });

  it("starts a turn in an idle thread, without waking a snoozed one or reopening a settled one", async () => {
    for (const state of ["idle", "snoozed", "settled"] as const) {
      const t = await thread("hello");
      await waitFor(() => t.backend.getThread(t.id)!.status === "idle", "the turn to end");
      if (state === "snoozed") t.backend.snoozeThread(t.id, 60);
      if (state === "settled") t.store.updateThread(t.id, { settledAt: Date.now() });
      t.memory.sizes[201] = 20;
      await t.look();
      expect(t.system.rows.has(201)).toBe(false);
      expect(t.notes()).toHaveLength(state === "settled" ? 0 : 1);
      const { snoozedUntil, settledAt } = t.backend.getThread(t.id)!;
      expect([snoozedUntil !== null, settledAt !== null]).toEqual([state === "snoozed", state === "settled"]);
    }
  });

  /** A second thread, both with slots to take turns with. */
  async function second(t: Awaited<ReturnType<typeof thread>>) {
    await t.backend.updateSettings({ buildSlots: 2 });
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions" });
    expect(await t.backend.requestSlot(t.id, "npm test", null)).toMatchObject({ granted: true });
    return other.id;
  }
  const holders = (t: Awaited<ReturnType<typeof thread>>) => t.backend.slots.state().held.map((h) => h.threadId);

  it("takes what its run already uses off what its slot may still need", async () => {
    const t = await thread("slow", {}, { timeScale: 4 });
    const other = await second(t);
    // Enough for one more run, but not also for what the first may yet take.
    t.memory.free = 5;
    await t.backend["machine"].read();
    const waiting = t.backend.requestSlot(other, "npm test", null);
    expect(t.backend.slots.state().waiting).toMatchObject([{ reason: "waiting for memory" }]);
    // What ran before it got the slot isn't its run.
    t.memory.sizes[201] = 3.5;
    await t.look();
    await t.backend["machine"].read();
    expect(holders(t)).toEqual([t.id]);
    const started = new Date(Date.now()).toUTCString().replace(" GMT", "");
    for (const r of [row(210, 100, 210, "zsh", started), row(211, 210, 210, "cargo", started)]) t.system.rows.set(r.pid, r);
    t.memory.sizes[211] = 3.5;
    await t.look();
    await t.backend["machine"].read();
    expect(await waiting).toMatchObject({ granted: true });
    expect(holders(t)).toEqual([t.id, other]);
  });

  it("gives a waiting thread its slot by itself once there's memory, and reads that only for slots", async () => {
    const t = await thread("slow", { memoryTimer: true }, { timeScale: 4 });
    const machine = t.backend["machine"] as unknown as { timer: unknown; needed: () => boolean };
    expect(machine.needed()).toBe(false);
    const other = await second(t);
    expect(machine.needed()).toBe(true);
    t.memory.free = 1;
    await t.backend["machine"].read();
    const waiting = t.backend.requestSlot(other, "npm test", null);
    expect(holders(t)).toEqual([t.id]);
    t.memory.free = 20;
    expect(await waiting).toMatchObject({ granted: true });
    expect(holders(t)).toEqual([t.id, other]);
    expect(machine.timer).not.toBeNull();
    await t.backend.shutdown();
    expect(machine.timer).toBeNull();
    expect(machine.needed()).toBe(false);
  });

  it("happens by itself, every two seconds while a turn or a command left in the background runs, until a quit", async () => {
    const t = await thread("background", { memoryTimer: true }, { timeScale: 0.1, backgroundRuns: () => new Promise(() => {}) });
    const watch = t.backend["commandMemory"] as unknown as { timer: unknown; busy: () => boolean };
    expect(watch.timer).not.toBeNull();
    expect(watch.busy()).toBe(true);
    await waitFor(() => !t.backend["inTurn"](t.id) && t.backend["hasActiveTasks"](t.id), "the background command");
    expect(watch.busy()).toBe(true);
    // Over the limit it was given, though not this computer's.
    t.memory.sizes[201] = LIMITS.hard / GB;
    await waitFor(() => !t.system.rows.has(201), "the command to be ended");
    await t.backend.shutdown();
    expect(watch.timer).toBeNull();
  });

  it("holds it for the user when they stopped the thread, even before the turn has ended", async () => {
    const stopping = await thread("slow");
    vi.spyOn(stopping.runners[0], "interrupt").mockResolvedValue(undefined);
    await stopping.backend.interruptThread(stopping.id);
    expect(stopping.backend["inTurn"](stopping.id)).toBe(true);
    stopping.memory.sizes[201] = 20;
    await stopping.look();
    expect(stopping.notes()).toEqual([]);
    expect(stopping.backend.getQueue(stopping.id).items).toHaveLength(1);

    const t = await thread("slow");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.backend.getThread(t.id)!.status === "idle", "the turn to stop");
    t.memory.sizes[201] = 20;
    await t.look();
    expect(t.notes()).toEqual([]);
    expect(t.backend.getQueue(t.id).items).toMatchObject([{ text: expect.stringContaining("Ended one of this thread's commands") }]);
  });
});

describe("with real processes", () => {
  const children: ChildProcess[] = [];
  const groups: number[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    // Each command's group, its shell included, which may be suspended.
    for (const pgid of groups.splice(0)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // It has gone.
      }
    }
  });

  it("suspends, resumes and ends a command that takes too much, and leaves its session and other commands be", async () => {
    const dir = tempDir();
    const command = (name: string, mb: number) =>
      `require("fs").writeFileSync(${JSON.stringify(join(dir, name))}, process.pid + " " + process.ppid); const b = Buffer.alloc(${mb} * 1024 ** 2, 1); setInterval(() => b.fill(1), 200)`;
    // A session that runs each command through a shell in a group of its own, as the agents do.
    const session = spawn(process.execPath, ["-e", `
      const run = (code) => require("child_process").spawn("/bin/sh", ["-c", '"$0" -e "$1"; true', process.execPath, code], { detached: true, stdio: "ignore" });
      const commands = ${JSON.stringify([command("big", 300), command("small", 1)])}.map(run);
      // In case this test never gets to end them. A suspended one can't exit by itself.
      setTimeout(() => {
        for (const { pid } of commands) try { process.kill(-pid, "SIGKILL"); } catch {}
        process.exit();
      }, 90_000);`], { detached: true, stdio: "ignore" });
    children.push(session);
    const started = async (name: string) => {
      const [pid, shell] = await vi.waitFor(() => {
        const pids = readFileSync(join(dir, name), "utf8").split(" ").map(Number);
        expect(pids).toHaveLength(2);
        return pids;
      }, 10_000);
      groups.push(shell);
      return pid;
    };
    const [big, small] = [await started("big"), await started("small")];
    const sessions = new SessionProcesses({ load: () => [], save: () => {} }, realProcessSystem, "now");
    await sessions.track(session, "t1", "claude");

    let now = 0;
    let level: MemoryPressure = "raised";
    const told: MemoryNotice[] = [];
    const limits = { soft: 200 * 1024 ** 2, hard: 8 * GB };
    const watch = new CommandMemory(sessions, realProcessSystem, { ...realMemorySystem, pressure: async () => level }, (n) => told.push(n), () => true, limits, () => now);
    const isStopped = async (pid: number) => (await realMemorySystem.resident()).get(pid)?.stopped;
    // It may still be filling its memory.
    await vi.waitFor(async () => {
      await watch.look();
      expect(told).toHaveLength(1);
    }, 20_000);
    await vi.waitFor(async () => expect(await isStopped(big)).toBe(true), 10_000);
    expect([await isStopped(small), await isStopped(session.pid!)]).toEqual([false, false]);
    level = "normal";
    await watch.look();
    now += CALM_MS;
    await watch.look();
    await vi.waitFor(async () => expect(await isStopped(big)).toBe(false), 10_000);

    // Suspended again, it can still be ended.
    level = "raised";
    now += CALM_MS;
    await watch.look();
    await vi.waitFor(async () => expect(await isStopped(big)).toBe(true), 10_000);
    limits.hard = 200 * 1024 ** 2;
    await watch.look();
    await waitFor(() => !isAlive(big), "the command to end");
    expect(told.map((n) => n.action)).toEqual(["paused", "ended"]);
    expect([isAlive(small), isAlive(session.pid!)]).toEqual([true, true]);
  }, 60_000);
});

it("says what to do about it", () => {
  const notice = { threadId: "t1", bytes: 15 * GB, limit: LIMITS.hard, largest: { name: "cargo", pid: 7, bytes: 14 * GB } };
  expect(memoryNote({ ...notice, action: "ended" })).toContain("One command may use up to 14.0 GB, so that this computer");
  expect(memoryNote({ ...notice, action: "paused" })).toContain("goes on by itself once there's enough memory");
});
