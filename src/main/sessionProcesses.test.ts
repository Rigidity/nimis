import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeProcesses as FakeSystem, processRow } from "../test/fakeProcesses";
import { isAlive, tempDir, waitFor, waitForPid } from "../test/helpers";
import {
  parsePs,
  type ProcessRow,
  processesOf,
  realProcessSystem,
  type SessionChild,
  SessionProcesses,
  type SessionRecord,
  terminate,
} from "./sessionProcesses";

const T0 = "Mon Dec 14 23:00:00 2026";
const row = (pid: number, ppid: number, pgid: number, started = T0, command = "x") => processRow(pid, ppid, pgid, started, command);
const BEFORE = "Mon Dec 14 22:00:00 2026";
const LATER = "Mon Dec 14 23:05:00 2026";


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
  row(100, 10, 100, T0, "claude --output-format stream-json"),
  row(101, 100, 101, T0, "/bin/zsh -c npm run dev"),
  row(102, 101, 101, T0, "node vite"),
  row(103, 100, 100, T0, "mcp-server"),
  row(104, 1, 101, LATER, "node watcher"),
  row(200, 1, 200, T0, "claude"),
];

const pids = (rows: ProcessRow[]) => rows.map((r) => r.pid).sort((a, b) => a - b);

/** Keeps records in memory, as the database would. */
const memory = (records: SessionRecord[] = []) => ({ records, load() { return this.records; }, save(r: SessionRecord[]) { this.records = r; } });

/** A child process that exits when told to. */
const child = (pid: number) => {
  const listeners: (() => void)[] = [];
  return { pid, once: (_: "exit", listener: () => void) => listeners.push(listener), exit: () => listeners.forEach((l) => l()) };
};

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("parsePs", () => {
  it("reads pids, groups, start times and commands, padding and all", () => {
    const out = "    1     0     1 Sat Dec  5 19:24:21 2026     /sbin/launchd\n  413   1   413 Sat Dec 12 19:32:25 2026 /bin/zsh -c echo  two  spaces\n\n";
    expect(parsePs(out)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, started: "Sat Dec 5 19:24:21 2026", command: "/sbin/launchd" },
      { pid: 413, ppid: 1, pgid: 413, started: "Sat Dec 12 19:32:25 2026", command: "/bin/zsh -c echo  two  spaces" },
    ]);
  });
});

describe("processesOf", () => {
  it("finds a running session process, its descendants and the groups they lead, and nothing else", () => {
    expect(pids(processesOf({ pid: 100, started: T0 }, machine(), 10))).toEqual([100, 101, 102, 103, 104]);
  });

  it("finds nothing when the pid belongs to another process now", () => {
    expect(processesOf({ pid: 100, started: BEFORE }, machine(), 10)).toEqual([]);
  });

  it("finds what a session process that has exited left in its group, but nothing older than it", () => {
    const table = machine().filter((r) => r.pid !== 100).map((r) => (r.ppid === 100 ? { ...r, ppid: 1 } : r));
    table.push(row(105, 1, 100, BEFORE));
    // The shell left the group, so without the session process to trace it through, it's out of reach.
    expect(pids(processesOf({ pid: 100, started: T0 }, table, 10))).toEqual([103]);
  });

  it("never finds this process or its ancestors, even recorded as a session", () => {
    expect(processesOf({ pid: 5, started: BEFORE }, machine(), 10)).toEqual([]);
    // A session that started a nimis: that nimis's backend is left alone, along with its parents.
    const table = [...machine(), row(300, 1, 300, T0, "claude"), row(301, 300, 301, T0, "zsh")];
    const self = table.find((r) => r.pid === 5)!;
    self.ppid = 301;
    expect(processesOf({ pid: 300, started: T0 }, table, 10)).toEqual([]);
  });
});

describe("terminate", () => {
  it("sends SIGTERM, and SIGKILL to what ignores it", async () => {
    const system = new FakeSystem([...machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r))]);
    await terminate(processesOf({ pid: 100, started: T0 }, await system.list(), 10), system);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200]);
  });

  it("doesn't kill a process whose pid was reused after SIGTERM", async () => {
    const system = new FakeSystem(machine());
    const targets = processesOf({ pid: 100, started: T0 }, await system.list(), 10);
    const signal = system.signal.bind(system);
    system.signal = (pid, s) => {
      signal(pid, s);
      if (pid === 102 && s === "SIGTERM") system.rows.set(102, { ...row(102, 1, 102, LATER), ignoresTerm: true });
    };
    await terminate(targets, system);
    expect(system.signalled("SIGKILL")).toEqual([]);
    expect(system.rows.has(102)).toBe(true);
  });
});

describe("SessionProcesses", () => {
  it("records a session's process with its start time, and forgets it once everything it ran has exited", async () => {
    const system = new FakeSystem(machine());
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    const c = child(100);
    processes.track(c, "t1", "claude");
    await flush();
    expect(storage.records).toEqual([{ launch: "now", pid: 100, started: T0, threadId: "t1", provider: "claude" }]);
    // The session process exits, but its group's MCP server still runs: kept.
    system.rows.delete(100);
    c.exit();
    await flush();
    expect(storage.records).toHaveLength(1);
    system.rows.delete(103);
    c.exit();
    await flush();
    expect(storage.records).toEqual([]);
  });

  it("stops every session's processes for a quit, including what they started that has since been handed to launchd", async () => {
    const system = new FakeSystem(machine().map((r) => (r.pid === 102 ? { ...r, ignoresTerm: true } : r)));
    const storage = memory();
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(100), "t1", "claude");
    const snapshot = await processes.snapshot();
    // The session ends on its own first: its shell is handed to launchd and can't be traced to it any more.
    system.rows.delete(100);
    system.rows.set(101, { ...system.rows.get(101)!, ppid: 1 });
    system.rows.set(103, { ...system.rows.get(103)!, ppid: 1 });
    await processes.stopAll(snapshot);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200]);
    expect(system.signalled("SIGKILL")).toEqual([102]);
    expect(storage.records).toEqual([]);
  });

  it("stops what an earlier start left running, once, and leaves this start's sessions and everyone else's be", async () => {
    const system = new FakeSystem([...machine(), row(400, 10, 400, LATER, "claude")]);
    const storage = memory([
      { launch: "before", pid: 100, started: T0, threadId: "t1", provider: "claude" },
      // Exited, its pid since taken by the user's own session: nothing to stop.
      { launch: "before", pid: 200, started: BEFORE, threadId: "t2", provider: "codex" },
    ]);
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(400), "t3", "claude");
    expect([...(await processes.sweep())]).toEqual(["t1"]);
    expect(system.signalled("SIGTERM")).toEqual([100, 101, 102, 103, 104]);
    expect(pids(await system.list())).toEqual([1, 5, 10, 11, 200, 400]);
    expect(storage.records).toEqual([{ launch: "now", pid: 400, started: LATER, threadId: "t3", provider: "claude" }]);
    const calls = system.listCalls;
    await processes.sweep();
    expect(system.listCalls).toBe(calls);
  });

  it("keeps an earlier start's records until they're dealt with, even as this start records its own", async () => {
    const system = new FakeSystem(machine());
    const earlier = { launch: "before", pid: 100, started: T0, threadId: "t1", provider: "claude" as const };
    const storage = memory([earlier]);
    const processes = new SessionProcesses(storage, system, "now");
    processes.track(child(200), "t2", "claude");
    await flush();
    expect(storage.records.map((r) => r.pid)).toEqual([100, 200]);
  });

  it("doesn't look at the process table when nothing was left", async () => {
    const system = new FakeSystem(machine());
    const processes = new SessionProcesses(memory(), system, "now");
    expect((await processes.sweep()).size).toBe(0);
    expect(await processes.snapshot()).toEqual([]);
    expect(system.listCalls).toBe(0);
  });
});

describe("SessionProcesses with real processes", () => {
  const spawned: number[] = [];
  afterEach(() => {
    for (const pid of spawned.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });

  /**
   * A session process, started in its own group as the runners start them, that starts a child in a
   * group of its own which ignores SIGTERM (as a shell running a dev server might). Resolves with both.
   */
  async function session(dir: string, name: string): Promise<{ root: SessionChild & { pid: number }; grandchild: number }> {
    const pidFile = join(dir, `${name}.pid`);
    const grandchild = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const root = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { detached: true, stdio: "ignore" }); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", root], { detached: true, stdio: "ignore" });
    spawned.push(child.pid!);
    const pid = await waitForPid(pidFile);
    spawned.push(pid);
    return { root: child as SessionChild & { pid: number }, grandchild: pid };
  }

  it("stops a session's process and what it started on quit, but not other processes", async () => {
    const dir = tempDir();
    const { root, grandchild } = await session(dir, "a");
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    spawned.push(bystander.pid!);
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
    const earlier = await session(dir, "earlier");
    const storage = memory();
    const before = new SessionProcesses(storage, realProcessSystem, "before");
    before.track(earlier.root, "t1", "claude");
    await waitFor(() => storage.records.length === 1, "the record");
    // The earlier nimis crashes; this one starts a session of its own before sweeping.
    const now = new SessionProcesses(storage, realProcessSystem, "now");
    const current = await session(dir, "now");
    now.track(current.root, "t2", "claude");
    expect([...(await now.sweep())]).toEqual(["t1"]);
    await waitFor(() => !isAlive(earlier.root.pid) && !isAlive(earlier.grandchild), "the leftover processes to exit");
    expect(isAlive(current.root.pid) && isAlive(current.grandchild)).toBe(true);
    expect(storage.records.map((r) => r.threadId)).toEqual(["t2"]);
  }, 20_000);
});
