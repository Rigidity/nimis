import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { isAlive, tempDir, waitFor, waitForPid } from "../test/helpers";
import { parsePs, ProcessIndex, type ProcessRow, realProcessSystem, SessionProcesses, type SessionRecord, terminate } from "./sessionProcesses";

const T0 = "Mon Dec 14 23:00:00 2026";
const BEFORE = "Mon Dec 14 22:00:00 2026";
const LATER = "Mon Dec 14 23:05:00 2026";
const row = (pid: number, ppid: number, pgid: number, started = T0, command = "x") => processRow(pid, ppid, pgid, started, command);

/**
 * nimis (5, its backend 10) runs a Claude Code session (100, leading its own group) with an MCP server
 * in its group (103), a shell in a group of its own (101) running a dev server (102), and a process the
 * shell handed to launchd (104). The user runs Claude Code of their own (200).
 */
const machine = () => [
  row(1, 0, 1, BEFORE, "/sbin/launchd"),
  row(5, 1, 5, BEFORE, "nimis"),
  row(10, 5, 5, BEFORE, "nimis helper"),
  row(11, 5, 5, BEFORE, "nimis renderer"),
  row(100, 10, 100, T0, "claude"),
  row(101, 100, 101, T0, "zsh"),
  row(102, 101, 101, T0, "node"),
  row(103, 100, 100, T0, "mcp-server"),
  row(104, 1, 101, LATER, "node"),
  row(200, 1, 200, T0, "claude"),
];

const pids = (rows: Iterable<ProcessRow>) => [...rows].map((r) => r.pid).sort((a, b) => a - b);
const session = (pid: number, started = T0, extra: Partial<SessionRecord> = {}): SessionRecord => ({ launch: "before", pid, started, threadId: "t1", provider: "claude", ...extra });
const processesOf = (record: SessionRecord, table: ProcessRow[], self = 10) => pids(new ProcessIndex(table, self).processesOf(record));

/** Keeps records in memory, as the database would. */
const memory = (records: SessionRecord[] = []) => ({ records, load() { return this.records; }, save(r: SessionRecord[]) { this.records = r; } });

/** A child process that exits when told to. */
const child = (pid: number) => {
  const listeners: (() => void)[] = [];
  return { pid, once: (_: "exit", listener: () => void) => listeners.push(listener), exit: () => listeners.forEach((l) => l()) };
};

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("parsePs", () => {
  it("reads pids, groups, start times and executables, padding and all", () => {
    const out = "    1     0     1 Sat Dec  5 19:24:21 2026     /sbin/launchd\n  413   1   413 Sat Dec 12 19:32:25 2026 /bin/zsh\n\n";
    expect(parsePs(out)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, started: "Sat Dec 5 19:24:21 2026", command: "/sbin/launchd" },
      { pid: 413, ppid: 1, pgid: 413, started: "Sat Dec 12 19:32:25 2026", command: "/bin/zsh" },
    ]);
  });

  it("reads the real process table, this process included", async () => {
    const me = (await realProcessSystem.list()).find((r) => r.pid === process.pid);
    expect(me).toMatchObject({ ppid: process.ppid });
    expect(Number.isNaN(Date.parse(me!.started))).toBe(false);
  });
});

describe("ProcessIndex.processesOf", () => {
  it("finds a running session process, its descendants and the groups they lead, and nothing else", () => {
    expect(processesOf(session(100), machine())).toEqual([100, 101, 102, 103, 104]);
  });

  it("finds nothing when the pid belongs to another process now", () => {
    expect(processesOf(session(100, BEFORE), machine())).toEqual([]);
    // Even what it left when it exited: that pid being another process's says the record is stale.
    expect(processesOf(session(100, BEFORE, { left: [{ pid: 103, started: T0 }] }), machine())).toEqual([]);
  });

  it("finds nothing for a session process that exited, unless what it left was recorded then", () => {
    const table = machine().filter((r) => r.pid !== 100).map((r) => (r.ppid === 100 ? { ...r, ppid: 1 } : r));
    expect(processesOf(session(100), table)).toEqual([]);
    expect(processesOf(session(100, T0, { left: [{ pid: 103, started: T0 }] }), table)).toEqual([103]);
    // Recorded as left, but since replaced by another process with the same pid.
    expect(processesOf(session(100, T0, { left: [{ pid: 103, started: BEFORE }] }), table)).toEqual([]);
  });

  it("never finds a process group that took the pid of a session process after it and what it left had gone", () => {
    // The user's own job: a leader that took pid 100 and exited, leaving members in its group.
    const table = [...machine().filter((r) => ![100, 103].includes(r.pid)), row(300, 1, 100, LATER, "make"), row(301, 300, 100, LATER, "cc")];
    expect(processesOf(session(100, T0, { left: [{ pid: 103, started: T0 }] }), table)).toEqual([]);
  });

  it("never finds this process or its ancestors, even recorded as a session", () => {
    expect(processesOf(session(5, BEFORE), machine())).toEqual([]);
    // A session that started a nimis: that nimis's backend is left alone, along with its parents.
    const table = [...machine(), row(300, 1, 300, T0, "claude"), row(301, 300, 301, T0, "zsh")];
    table.find((r) => r.pid === 5)!.ppid = 301;
    expect(processesOf(session(300), table)).toEqual([]);
  });

  it("never finds this process or its ancestors in a group a session's descendant leads", () => {
    // A session's shell (101) started a nimis that went on in the shell's group, handed to launchd: that
    // nimis (110), its backend (130) and its renderer (131) are left alone.
    const table = [...machine().filter((r) => r.pid !== 5 && r.pid !== 10 && r.pid !== 11), row(110, 1, 101, LATER, "nimis"), row(130, 110, 101, LATER, "nimis helper"), row(131, 110, 101, LATER, "nimis renderer")];
    expect(processesOf(session(100), table, 130)).toEqual([100, 101, 102, 103, 104]);
  });
});

describe("terminate", () => {
  it("sends SIGTERM, and SIGKILL to what ignores it", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    await terminate(new ProcessIndex(await system.list(), 10).processesOf(session(100)), system);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(system.signalled("SIGCONT")).toEqual([100, 101, 102, 103, 104]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200]);
  });

  it("doesn't kill a process whose pid was reused after SIGTERM", async () => {
    const system = new FakeProcesses(machine());
    const targets = new ProcessIndex(await system.list(), 10).processesOf(session(100));
    const signal = system.signal.bind(system);
    system.signal = (pid, s) => {
      signal(pid, s);
      if (pid === 102 && s === "SIGTERM") system.rows.set(102, { ...row(102, 1, 102, LATER), ignoresTerm: true });
    };
    await terminate(targets, system);
    expect(system.signalled("SIGKILL")).toEqual([]);
    expect(system.rows.has(102)).toBe(true);
  });

  it("carries on past a process it can't signal and a table it can't read", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 103 ? { ...r, ignoresTerm: true } : r)));
    const targets = new ProcessIndex(await system.list(), 10).processesOf(session(100));
    const signal = system.signal.bind(system);
    system.signal = (pid, s) => {
      if (pid === 101) throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      signal(pid, s);
    };
    let reads = 0;
    const list = system.list.bind(system);
    system.list = () => (++reads === 2 ? Promise.reject(new Error("ps failed")) : list());
    await terminate(targets, system);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 101, 200]);
    expect(system.signalled("SIGKILL")).toEqual([103]);
  });

  it("signals nothing it can't confirm in a fresh look at the table", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const targets = new ProcessIndex(await system.list(), 10).processesOf(session(100));
    const list = system.list.bind(system);
    system.list = () => Promise.reject(new Error("ps failed"));
    await terminate(targets, system);
    expect(system.signals).toEqual([]);
    // Readable at first, but not after SIGTERM: no SIGKILL on the strength of the old look.
    let reads = 0;
    system.list = () => (++reads === 1 ? list() : Promise.reject(new Error("ps failed")));
    await terminate(targets, system);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(system.signalled("SIGKILL")).toEqual([]);
  });

  it("gives up waiting by the clock, however long reading the table takes", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const list = system.list.bind(system);
    // Each read takes a second.
    system.list = () => {
      system.clock += 1_000;
      return list();
    };
    await terminate(new ProcessIndex(await list(), 10).processesOf(session(100)), system, 2_500);
    // About 2.5s of grace and 1s after SIGKILL, overrun by one read each (counting polls instead would take 27s).
    expect(system.clock).toBeLessThan(6_000);
    expect(system.signalled("SIGKILL")).toEqual([102]);
  });
});

describe("SessionProcesses", () => {
  it("records a session's process with its start time, and forgets it once nothing in its group runs", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    const c = child(100);
    processes.track(c, "t1", "claude");
    await flush();
    const owner = { pid: 10, started: BEFORE };
    expect(storage.records).toEqual([session(100, T0, { launch: "now", owner })]);
    // The session process exits, but its group's MCP server still runs: that's recorded.
    system.rows.delete(100);
    c.exit();
    await flush();
    expect(storage.records).toEqual([session(100, T0, { launch: "now", owner, left: [{ pid: 103, started: T0 }] })]);
    // nimis crashes. At the next start (backend 11), only that MCP server is stopped.
    system.rows.delete(10);
    system.self = 11;
    const next = new SessionProcesses(storage, system, "next");
    // Not a session still working: no note for its thread.
    expect([...(await next.sweep()).stopped]).toEqual([]);
    expect(system.signalled("SIGTERM")).toEqual([103]);
    expect(storage.records).toEqual([]);
  });

  it("doesn't record a process that exited before its start time was read", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    const open = system.hold();
    const c = child(100);
    processes.track(c, "t1", "claude");
    // It exits, and its pid goes to another process (one that looks like a session nimis started).
    c.exit();
    system.rows.set(100, row(100, 10, 100, LATER));
    const saved: number[] = [];
    const save = storage.save.bind(storage);
    storage.save = (records) => { saved.push(...records.map((r) => r.pid)); save(records); };
    open();
    await flush();
    await flush();
    expect(saved).not.toContain(100);
    expect(storage.records).toEqual([]);
  });

  it("doesn't record a process that isn't this process's child leading its own group", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    // 200 is the user's own session; 101 is in a group nimis didn't start it in, under 100.
    processes.track(child(200), "t1", "claude");
    processes.track(child(101), "t2", "claude");
    processes.track(child(103), "t3", "claude");
    await flush();
    expect(storage.records).toEqual([]);
  });

  it("records nothing left in a group whose leader's pid is already another process's", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    const c = child(100);
    processes.track(c, "t1", "claude");
    await flush();
    // Its pid went to another process, leading a group of its own, before the exit was handled.
    system.rows.set(100, row(100, 1, 100, LATER, "make"));
    system.rows.set(103, row(103, 100, 100, LATER, "cc"));
    c.exit();
    await flush();
    expect(storage.records).toEqual([]);
  });

  it("forgets a session's process once it has exited with nothing left", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    const c = child(100);
    processes.track(c, "t1", "claude");
    await flush();
    system.rows.delete(100);
    system.rows.delete(103);
    c.exit();
    await flush();
    expect(storage.records).toEqual([]);
  });

  it("can't rule out a shell in a session it hasn't recorded or can't find", async () => {
    const system = new FakeProcesses([row(10, 1, 10, BEFORE), row(100, 10, 100, LATER, "/opt/claude")]);
    const processes = new SessionProcesses(memory(), system, "now");
    expect(await processes.mayRunShell("t1")).toBe(true);
    await processes.track(child(100), "t1", "claude");
    expect(await processes.mayRunShell("t1")).toBe(false);
    expect(await processes.mayRunShell("t2")).toBe(true);
    system.rows.delete(100);
    expect(await processes.mayRunShell("t1")).toBe(true);
  });

  it("tells a shell running in a thread's session from its other processes", async () => {
    const system = new FakeProcesses([row(10, 1, 10, BEFORE), row(100, 10, 100, LATER, "/opt/claude"), row(101, 100, 100, LATER, "/usr/local/bin/node"), row(102, 100, 102, LATER, "/bin/sh")]);
    const processes = new SessionProcesses(memory(), system, "now");
    await processes.track(child(100), "t1", "claude");
    expect(await processes.mayRunShell("t1")).toBe(false);
    for (const command of ["/bin/zsh", "bash", "-zsh"]) {
      system.rows.set(103, row(103, 100, 103, LATER, command));
      expect(await processes.mayRunShell("t1")).toBe(true);
    }
  });

  it("stops every session's processes for a quit, including what they started that has since been handed to launchd", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(100), "t1", "claude");
    const snapshot = await processes.snapshot();
    // The session ends on its own first: its shell is handed to launchd and can't be traced to it any more.
    system.rows.delete(100);
    system.rows.set(101, { ...system.rows.get(101)!, ppid: 1 });
    system.rows.set(103, { ...system.rows.get(103)!, ppid: 1 });
    // And another session starts after the snapshot, its record still being made as the quit goes on.
    system.rows.set(400, row(400, 10, 400, LATER));
    const open = system.hold();
    processes.track(child(400), "t2", "claude");
    const stopping = processes.stopAll(snapshot);
    open();
    await stopping;
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect(storage.records).toEqual([]);
  });

  it("stops what an earlier start left running, once, and leaves this start's sessions and everyone else's be", async () => {
    const system = new FakeProcesses([...machine(), row(400, 10, 400, LATER, "claude")]);
    const storage = memory([
      session(100),
      // Exited, its pid since taken by the user's own session: nothing to stop.
      session(200, BEFORE, { threadId: "t2", provider: "codex" }),
    ]);
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(400), "t3", "claude");
    expect(processes.awaitingSweep("t1")).toBe(true);
    expect(processes.awaitingSweep("t3")).toBe(false);
    expect([...(await processes.sweep()).stopped]).toEqual(["t1"]);
    expect(processes.awaitingSweep("t1")).toBe(false);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200, 400]);
    expect(storage.records).toEqual([session(400, LATER, { launch: "now", threadId: "t3", owner: { pid: 10, started: BEFORE } })]);
    const calls = system.listCalls;
    await processes.sweep();
    expect(system.listCalls).toBe(calls);
  });

  it("keeps this start's records when it can't be sure a quit stopped everything", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(100), "t1", "claude");
    await flush();
    system.list = () => Promise.reject(new Error("ps failed"));
    await processes.stopAll([]);
    expect(system.signals).toEqual([]);
    expect(storage.records.map((r) => r.pid)).toEqual([100]);
  });

  it("keeps this start's records when something survived the quit", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, unkillable: true } : r)));
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(100), "t1", "claude");
    await processes.stopAll(await processes.snapshot());
    expect(storage.records.map((r) => r.pid)).toEqual([100]);
  });

  it("keeps this start's records when it can't re-read the process table after signalling", async () => {
    const system = new FakeProcesses(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(100), "t1", "claude");
    await flush();
    const snapshot = await processes.snapshot();
    const list = system.list.bind(system);
    let reads = 0;
    // stopAll's own snapshot and terminate's check before signalling work; the check after doesn't.
    system.list = () => (++reads <= 2 ? list() : Promise.reject(new Error("ps failed")));
    await processes.stopAll(snapshot, 10);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(storage.records.map((r) => r.pid)).toEqual([100]);
  });

  it("keeps an earlier start's records, and says nothing was stopped, when it can't see the processes stop", async () => {
    const system = new FakeProcesses(machine());
    const list = system.list.bind(system);
    let reads = 0;
    system.list = () => (++reads === 1 ? list() : Promise.reject(new Error("ps failed")));
    const storage = memory([session(100)]);
    const processes = new SessionProcesses(storage, system, "now");
    expect(await processes.sweep()).toEqual({ crashed: true, stopped: new Set(), uncleared: new Set(["t1"]) });
    expect(storage.records).toEqual([session(100)]);
  });

  it("keeps the record of an earlier session that didn't stop, without counting its thread as stopped", async () => {
    const system = new FakeProcesses([...machine().map((r) => (r.pid === 102 ? { ...r, unkillable: true } : r)), row(300, 1, 300, T0, "codex")]);
    const storage = memory([session(100), session(300, T0, { threadId: "t2", provider: "codex" })]);
    const processes = new SessionProcesses(storage, system, "now");
    expect(await processes.sweep()).toEqual({ crashed: true, stopped: new Set(["t2"]), uncleared: new Set(["t1"]) });
    expect(storage.records).toEqual([session(100)]);
  });

  it("keeps an earlier start's records when it can't read the process table, for the next start to try again", async () => {
    const system = new FakeProcesses(machine());
    system.list = () => Promise.reject(new Error("ps failed"));
    const storage = memory([session(100)]);
    const processes = new SessionProcesses(storage, system, "now");
    expect(await processes.sweep()).toEqual({ crashed: true, stopped: new Set(), uncleared: new Set(["t1"]) });
    expect(processes.awaitingSweep("t1")).toBe(false);
    expect(storage.records).toEqual([session(100)]);
  });

  it("leaves alone the sessions of another nimis that's still running on a copy of the data", async () => {
    // Another nimis (300) runs session 400; its records were copied with the data folder.
    const system = new FakeProcesses([...machine(), row(300, 1, 300, T0, "nimis"), row(400, 300, 400, T0, "claude")]);
    const storage = memory([
      session(400, T0, { owner: { pid: 300, started: T0 } }),
      // The nimis that started 100 has gone (its pid is free, or another process's now).
      session(100, T0, { threadId: "t2", owner: { pid: 300, started: BEFORE } }),
    ]);
    const processes = new SessionProcesses(storage, system, "now");
    expect(await processes.sweep()).toEqual({ crashed: true, stopped: new Set(["t2"]), uncleared: new Set(["t1"]) });
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(system.rows.has(400)).toBe(true);
    // Its record is kept, in case that nimis is gone by the next start.
    expect(storage.records).toEqual([session(400, T0, { owner: { pid: 300, started: T0 } })]);
    // With only that one's left, nothing here stopped unexpectedly.
    expect(await new SessionProcesses(storage, system, "later").sweep()).toMatchObject({ crashed: false });
  });

  it("records which nimis started a session", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory();
    new SessionProcesses(storage, system, "now").track(child(100), "t1", "claude");
    await flush();
    expect(storage.records[0].owner).toEqual({ pid: 10, started: BEFORE });
  });

  it("keeps an earlier start's records until they're dealt with, even as this start records its own", async () => {
    const system = new FakeProcesses(machine());
    const storage = memory([session(100)]);
    const processes = new SessionProcesses(storage, system, "now");
    system.rows.set(400, row(400, 10, 400, LATER, "claude"));
    processes.track(child(400), "t2", "claude");
    await flush();
    expect(storage.records.map((r) => r.pid)).toEqual([100, 400]);
  });

  it("doesn't look at the process table when nothing was left", async () => {
    const system = new FakeProcesses(machine());
    const processes = new SessionProcesses(memory(), system, "now");
    expect(await processes.sweep()).toEqual({ crashed: false, stopped: new Set(), uncleared: new Set() });
    expect(await processes.snapshot()).toEqual([]);
    expect(system.listCalls).toBe(0);
  });
});

describe("SessionProcesses with real processes", () => {
  /** What the tests started: direct children, and others by pid and start time, so cleanup never signals a reused pid. */
  const children: ChildProcess[] = [];
  const others: { pid: number; started: string }[] = [];
  const startedAt = (pid: number) => {
    try {
      return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim().replace(/\s+/g, " ");
    } catch {
      return null;
    }
  };
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const { pid, started } of others.splice(0)) if (startedAt(pid) === started) process.kill(pid, "SIGKILL");
  });

  /**
   * A session process, started in its own group as the runners start them, that starts a child in a
   * group of its own which ignores SIGTERM (as a shell running a dev server might). Resolves with both.
   */
  async function realSession(dir: string, name: string) {
    const pidFile = join(dir, `${name}.pid`);
    const grandchild = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const root = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { detached: true, stdio: "ignore" }); setInterval(() => {}, 1000);`;
    const c = spawn(process.execPath, ["-e", root], { detached: true, stdio: "ignore" });
    children.push(c);
    const pid = await waitForPid(pidFile);
    others.push({ pid, started: startedAt(pid)! });
    return { root: c as ChildProcess & { pid: number }, grandchild: pid };
  }

  it("stops a session's process and what it started on quit, but not other processes", async () => {
    const dir = tempDir();
    const { root, grandchild } = await realSession(dir, "a");
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(bystander);
    const storage = memory();
    const processes = new SessionProcesses(storage, realProcessSystem, "now");
    processes.track(root, "t1", "claude");
    const snapshot = await processes.snapshot();
    expect(pids(snapshot)).toEqual([root.pid, grandchild].sort((a, b) => a - b));
    await processes.stopAll(snapshot, 300);
    await waitFor(() => !isAlive(root.pid) && !isAlive(grandchild), "the session's processes to exit");
    expect(isAlive(bystander.pid!)).toBe(true);
    expect(storage.records).toEqual([]);
  }, 20_000);

  it("stops at the next start what an earlier one left running", async () => {
    const dir = tempDir();
    const earlier = await realSession(dir, "earlier");
    const storage = memory();
    const before = new SessionProcesses(storage, realProcessSystem, "before");
    before.track(earlier.root, "t1", "claude");
    await waitFor(() => storage.records.length === 1, "the record");
    // The nimis that recorded it has since gone, and its pid is another process's (this test's).
    storage.records = storage.records.map((r) => ({ ...r, owner: { pid: process.pid, started: "Thu Jan 1 00:00:00 1970" } }));
    // The earlier nimis crashes; this one starts a session of its own before sweeping.
    const now = new SessionProcesses(storage, realProcessSystem, "now");
    const current = await realSession(dir, "now");
    now.track(current.root, "t2", "claude");
    expect([...(await now.sweep()).stopped]).toEqual(["t1"]);
    await waitFor(() => !isAlive(earlier.root.pid) && !isAlive(earlier.grandchild), "the leftover processes to exit");
    expect(isAlive(current.root.pid) && isAlive(current.grandchild)).toBe(true);
    expect(storage.records.map((r) => r.threadId)).toEqual(["t2"]);
  }, 20_000);
});
