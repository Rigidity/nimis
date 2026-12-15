// The agent processes nimis starts for its threads' sessions (Claude Code, Codex's app server), and
// everything they start in turn (shells, dev servers, MCP servers), so none of them outlives nimis.
//
// A session's process is started in a process group of its own and recorded in the database by pid
// and start time. Quitting stops every recorded process and what it started, escalating from SIGTERM
// to SIGKILL; a quit that didn't get that far (a crash, a forced exit) leaves the records behind, and
// the next start stops whatever of them is still running before it resumes the threads. A process is
// only ever signalled when it's provably one of these: the recorded pid with the recorded start time,
// a descendant of it, or a member of a process group one of them leads. Nothing else on the machine
// (the user's own Claude Code or Codex sessions, say) can match.
//
// Kept free of Electron and the backend, so it can be tested with a fake process table.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderId } from "@shared/types";

/** A row of the process table. `started` is when the process started, as `ps` gives it (to the second). */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  started: string;
  command: string;
}

/** A session process nimis started, as recorded. `launch` is the nimis start (see SessionProcesses.launch) it belongs to. */
export interface SessionRecord {
  launch: string;
  pid: number;
  started: string;
  threadId: string;
  provider: ProviderId;
}

/** What a session's process is to the registry: a child process, which says when it exits. */
export interface SessionChild {
  readonly pid?: number | undefined;
  once(event: "exit", listener: () => void): unknown;
}

/** How the registry sees and signals processes; tests pass a fake. */
export interface ProcessSystem {
  /** Every process on the machine. */
  list(): Promise<ProcessRow[]>;
  /** Sends a signal; a process that's already gone is ignored. */
  signal(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
  /** This process, and the processes it must never signal (its ancestors). */
  self: number;
}

/** Where the records are kept: the database, so they survive a crash. */
export interface SessionStorage {
  load(): SessionRecord[];
  save(records: SessionRecord[]): void;
}

/** How long stopped processes get to exit on SIGTERM before they're killed. */
export const TERM_GRACE_MS = 3_000;
/** How long to wait for killed processes to be gone. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 100;

/**
 * Parses `ps -A -o pid=,ppid=,pgid=,lstart=,command=` with LC_ALL=C. lstart is
 * "Sat Dec  5 19:24:21 2026"; its spacing is normalised so the same start reads the same every time.
 */
export function parsePs(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[4].replace(/\s+/g, " "), command: m[5] });
  }
  return rows;
}

function listProcesses(): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-A", "-ww", "-o", "pid=,ppid=,pgid=,lstart=,command="],
      { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024, timeout: 10_000 },
      (err, stdout) => (err ? reject(err) : resolve(parsePs(stdout))),
    );
  });
}

export const realProcessSystem: ProcessSystem = {
  list: listProcesses,
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  },
  sleep: (ms) => sleep(ms, undefined, { ref: false }),
  self: process.pid,
};

/** When a start time from `ps` was, in ms; NaN if it can't be read. */
const startMs = (started: string) => Date.parse(started);

/**
 * The processes to stop for a recorded session process, from a snapshot of the process table:
 * - It's still running (same pid, same start time): it, its descendants, and every member of a
 *   process group that it or one of its descendants leads.
 * - It's gone, and no other process has its pid: the members of the process group it led (as nimis
 *   started it), which started no earlier than it did, and theirs in the same way. A pid can't be
 *   reused while a process group of that id still has members, so these are what it left running.
 * - Another process has its pid now: nothing.
 * Never this process or its ancestors, whatever the table says.
 */
export function processesOf(record: Pick<SessionRecord, "pid" | "started">, table: ProcessRow[], self: number): ProcessRow[] {
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const protectedPids = new Set<number>();
  for (let pid: number | undefined = self; pid && !protectedPids.has(pid); pid = byPid.get(pid)?.ppid) protectedPids.add(pid);
  protectedPids.add(1);
  const children = new Map<number, ProcessRow[]>();
  const members = new Map<number, ProcessRow[]>();
  for (const row of table) {
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
    members.set(row.pgid, [...(members.get(row.pgid) ?? []), row]);
  }
  // A session process that's become one of these (an agent that started this nimis, say) is left alone, with all it runs.
  if (protectedPids.has(record.pid)) return [];
  const found = new Map<number, ProcessRow>();
  const pending: ProcessRow[] = [];
  const add = (row: ProcessRow) => {
    if (found.has(row.pid) || protectedPids.has(row.pid)) return;
    found.set(row.pid, row);
    pending.push(row);
  };
  const root = byPid.get(record.pid);
  if (root) {
    if (root.started !== record.started) return [];
    add(root);
  } else {
    const since = startMs(record.started);
    if (Number.isNaN(since)) return [];
    for (const row of members.get(record.pid) ?? []) if (startMs(row.started) >= since) add(row);
  }
  while (pending.length) {
    const row = pending.pop()!;
    for (const child of children.get(row.pid) ?? []) add(child);
    // A group it leads: whatever it started there, even what has since been handed to another parent.
    if (row.pgid === row.pid) for (const member of members.get(row.pid) ?? []) add(member);
  }
  return [...found.values()];
}

/**
 * Stops processes found by processesOf: SIGTERM, then SIGKILL for any still running after
 * `graceMs`. A process counts as the same one only with the same pid and start time, so one that
 * exits and has its pid reused meanwhile is left alone. Resolves once they're gone (or a last wait
 * after SIGKILL ran out).
 */
export async function terminate(targets: ProcessRow[], system: ProcessSystem, graceMs = TERM_GRACE_MS): Promise<void> {
  if (!targets.length) return;
  const survivors = async (): Promise<ProcessRow[]> => {
    const now = new Map((await system.list()).map((row) => [row.pid, row]));
    return targets.filter((t) => now.get(t.pid)?.started === t.started);
  };
  // Stopped processes (a shell suspended with ^Z, say) only act on SIGTERM once continued.
  for (const t of targets) {
    system.signal(t.pid, "SIGTERM");
    system.signal(t.pid, "SIGCONT");
  }
  let left = await survivors();
  for (let waited = 0; left.length && waited < graceMs; waited += POLL_MS) {
    await system.sleep(POLL_MS);
    left = await survivors();
  }
  if (!left.length) return;
  for (const t of left) system.signal(t.pid, "SIGKILL");
  for (let waited = 0; left.length && waited < KILL_WAIT_MS; waited += POLL_MS) {
    await system.sleep(POLL_MS);
    left = await survivors();
  }
  if (left.length) console.warn(`[nimis] Processes still running after SIGKILL: ${left.map((t) => t.pid).join(", ")}`);
}

/** The session processes of one nimis start, and the leftovers of earlier ones. */
export class SessionProcesses {
  /** This start's records, by pid. */
  private live = new Map<number, SessionRecord>();
  /** Records from earlier starts, kept until sweep() has dealt with them. */
  private inherited: SessionRecord[];
  /** Start times being looked up for processes just started, so stopping waits for their records. */
  private recording = new Set<Promise<void>>();
  private sweeping: Promise<Set<string>> | null = null;

  constructor(
    private storage: SessionStorage,
    private system: ProcessSystem = realProcessSystem,
    /** Tells this start's records from earlier ones'. */
    readonly launch: string = randomUUID(),
  ) {
    this.inherited = storage.load().filter((r) => r.launch !== launch);
  }

  /** Records a session's process as it starts. Forgets it once it and everything it started have exited. */
  track(child: SessionChild, threadId: string, provider: ProviderId): void {
    const pid = child.pid;
    if (pid === undefined) return;
    let exited = false;
    const recorded = this.system
      .list()
      .then((table) => {
        const row = table.find((r) => r.pid === pid);
        // Exited before it could be looked up: there's nothing to stop. (Its pid may already be another process's.)
        if (!row || exited) return;
        this.live.set(pid, { launch: this.launch, pid, started: row.started, threadId, provider });
        this.save();
      })
      .catch((err) => console.warn(`[nimis] Couldn't record session process ${pid}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.recording.delete(recorded));
    this.recording.add(recorded);
    child.once("exit", () => {
      exited = true;
      void recorded.then(() => this.release(pid));
    });
  }

  /** A session's process exited: forgets it unless it left something running, which a stop or the next start deals with. */
  private async release(pid: number): Promise<void> {
    const record = this.live.get(pid);
    if (!record) return;
    try {
      if (processesOf(record, await this.system.list(), this.system.self).length) return;
    } catch {
      return;
    }
    if (this.live.get(pid) !== record) return;
    this.live.delete(pid);
    this.save();
  }

  private save(): void {
    try {
      this.storage.save([...this.inherited, ...this.live.values()]);
    } catch (err) {
      console.warn(`[nimis] Couldn't save the session processes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Stops what earlier nimis starts left running (see the top of this file), once. Resolves with the
   * threads that had a session still running. Without records it's done at once, without looking at
   * the process table.
   */
  sweep(): Promise<Set<string>> {
    return (this.sweeping ??= this.sweepOnce());
  }

  private async sweepOnce(): Promise<Set<string>> {
    const stopped = new Set<string>();
    if (!this.inherited.length) return stopped;
    const table = await this.system.list();
    const targets = new Map<number, ProcessRow>();
    for (const record of this.inherited) {
      const found = processesOf(record, table, this.system.self);
      // Only a session process still running had its session working; what a gone one left is cleaned up quietly.
      if (found.some((row) => row.pid === record.pid)) stopped.add(record.threadId);
      if (found.length) console.warn(`[nimis] Stopping ${found.length} process(es) left running by thread ${record.threadId}'s ${record.provider} session from an earlier Nimis (pid ${record.pid}).`);
      for (const row of found) targets.set(row.pid, row);
    }
    await terminate([...targets.values()], this.system);
    this.inherited = [];
    this.save();
    return stopped;
  }

  /** Whether anything is recorded for this start, or being recorded. */
  get tracking(): boolean {
    return this.live.size > 0 || this.recording.size > 0;
  }

  /**
   * What this start's sessions are running now, for stopAll. Taken before the sessions are told to
   * stop, since what they started is only found through them while they still run.
   */
  async snapshot(): Promise<ProcessRow[]> {
    await Promise.all([...this.recording]);
    if (!this.live.size) return [];
    const table = await this.system.list();
    const targets = new Map<number, ProcessRow>();
    for (const record of this.live.values()) for (const row of processesOf(record, table, this.system.self)) targets.set(row.pid, row);
    return [...targets.values()];
  }

  /**
   * Stops what `snapshot` found that's still running, and anything recorded since (escalating to
   * SIGKILL), then forgets this start's records.
   */
  async stopAll(snapshot: ProcessRow[], graceMs = TERM_GRACE_MS): Promise<void> {
    await Promise.all([...this.recording]);
    const targets = new Map(snapshot.map((row) => [row.pid, row]));
    if (this.live.size) {
      const table = await this.system.list();
      for (const record of this.live.values()) for (const row of processesOf(record, table, this.system.self)) targets.set(row.pid, row);
    }
    await terminate([...targets.values()], this.system, graceMs);
    this.live.clear();
    this.save();
  }
}
