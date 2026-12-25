// The agent processes nimis starts for its threads' sessions (Claude Code, Codex's app server), and
// everything they start in turn (shells, dev servers, MCP servers), so none of them outlives nimis.
//
// A session's process is started in a process group of its own and recorded in the database by pid
// and start time. Quitting stops every recorded process and what it started, escalating from SIGTERM
// to SIGKILL; a quit that didn't get that far (a crash, a forced exit) leaves the records behind, and
// the next start stops whatever of them is still running before it resumes the threads. A process is
// only ever signalled when it's provably one of these: a recorded pid with its recorded start time, a
// descendant of one, or a member of a process group one of them leads. Nothing else on the machine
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
  /** Its executable, for logs. */
  command: string;
}

/** One particular process: a pid is only that process while it has the same start time. */
export type ProcessRef = Pick<ProcessRow, "pid" | "started">;

/** A session process nimis started, as recorded. `launch` is the nimis start (see SessionProcesses.launch) it belongs to. */
export interface SessionRecord extends ProcessRef {
  launch: string;
  threadId: string;
  provider: ProviderId;
  /** Set once the session process has exited: the members of its process group still running then. */
  left?: ProcessRef[];
  /** The processes of its commands that nimis has suspended or is ending (see commandMemory.ts), to find them even once their shell or session has gone. */
  held?: ProcessRef[];
  /**
   * The nimis process that started it. While that's still running, the session is another live
   * nimis's (one using a copy of this data folder, say), not a leftover.
   */
  owner?: ProcessRef;
}

/** A command a session runs: everything started from one process the agent started. */
export interface SessionCommand {
  threadId: string;
  /** The session process's pid. */
  session: number;
  /** Whether the session process has exited, leaving this behind. */
  orphaned: boolean;
  /** Its processes, the one the agent started first. */
  rows: ProcessRow[];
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
  now(): number;
  /** This process: it and its ancestors are never signalled. */
  self: number;
}

/** What a sweep did: threads whose earlier session it stopped, and threads it couldn't be sure of. */
export interface SweepResult {
  /** Whether an earlier Nimis stopped without ending its sessions, as it does when it quits: it crashed, or the computer went down. */
  crashed: boolean;
  stopped: Set<string>;
  uncleared: Set<string>;
}

/** Where the records are kept: the database, so they survive a crash. */
export interface SessionStorage {
  load(): SessionRecord[];
  save(records: SessionRecord[]): void;
}

/** How long stopped processes get to exit on SIGTERM before they're killed. */
const TERM_GRACE_MS = 2_500;
/** How long to wait for killed processes to be gone. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 100;

/**
 * Parses `ps -A -o pid=,ppid=,pgid=,lstart=,comm=` with LC_ALL=C and TZ=UTC (so a start time reads
 * the same whatever the time zone). lstart is
 * "Sat Dec  5 19:24:21 2026"; its spacing is normalised so the same start reads the same every time.
 */
export function parsePs(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[4].replace(/\s+/g, " "), command: m[5].trim() });
  }
  return rows;
}

function listProcesses(): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,pgid=,lstart=,comm="],
      { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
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
  now: () => Date.now(),
  self: process.pid,
};

const same = (row: ProcessRow | undefined, ref: ProcessRef) => row?.started === ref.started;

/** The process's executable, without its folder. */
export const processName = (row: ProcessRow) => row.command.split("/").at(-1)!;

/** Processes that are the agent itself rather than its commands: its helpers, Codex's sandbox and exec server. */
const AGENT = /^(claude|codex)/;
/** Tools that leave a server running for every thread to use. A command that starts one is its parent only for a moment. */
const LEAVES_SERVER = /^(sccache|watchman)$/;
const detachedServer = (row: ProcessRow, group: number | undefined) => row.pgid !== group && LEAVES_SERVER.test(processName(row));

/** A snapshot of the process table, indexed to find what a session process runs. */
export class ProcessIndex {
  private byPid = new Map<number, ProcessRow>();
  private children = new Map<number, ProcessRow[]>();
  private members = new Map<number, ProcessRow[]>();
  /** This process, its ancestors and launchd. */
  private protectedPids = new Set<number>([1]);

  constructor(table: ProcessRow[], self: number) {
    for (const row of table) {
      this.byPid.set(row.pid, row);
      push(this.children, row.ppid, row);
      push(this.members, row.pgid, row);
    }
    for (let pid: number | undefined = self; pid && !this.protectedPids.has(pid); pid = this.byPid.get(pid)?.ppid) this.protectedPids.add(pid);
  }

  /** Whether the process is still running: the same pid with the same start time. */
  running(ref: ProcessRef): boolean {
    return same(this.byPid.get(ref.pid), ref);
  }

  /**
   * The processes to stop for a recorded session process:
   * - It's still running: it, its descendants, and every member of a process group that it or one of
   *   its descendants leads.
   * - It has exited: what was recorded as left in its group then (see SessionProcesses.release), if
   *   still running, and theirs in the same way.
   * - Either way, those of its commands' processes that are held (see SessionRecord.held).
   * Never this process, its ancestors, or anything found only through them.
   */
  processesOf(record: SessionRecord, skip?: (row: ProcessRow) => boolean): ProcessRow[] {
    if (this.protectedPids.has(record.pid)) return [];
    const starts = this.running(record) ? [record] : this.byPid.has(record.pid) ? [] : (record.left ?? []);
    return this.startedFrom(this.rowsOf([...starts, ...(record.held ?? [])]), new Map(), skip);
  }

  /** Count a build's cache client and compiler, but leave out the server that detached from the client's group. */
  usageOf(record: SessionRecord): ProcessRow[] {
    return this.processesOf(record, row => detachedServer(row, this.byPid.get(row.ppid)?.pgid));
  }

  /** The processes still running, as they are now. */
  rowsOf(refs: ProcessRef[]): ProcessRow[] {
    return refs.flatMap((ref) => (this.running(ref) ? [this.byPid.get(ref.pid)!] : []));
  }

  /**
   * What a recorded session process runs, by command: each process the agent started, with what that
   * started in turn. Not the agent's own processes, nor servers every thread shares.
   */
  commandsOf(record: SessionRecord): ProcessRow[][] {
    if (this.protectedPids.has(record.pid)) return [];
    const found = new Map<number, ProcessRow>();
    const agents = this.rowsOf([record]);
    const roots: ProcessRow[] = [];
    for (const agent of agents) {
      found.set(agent.pid, agent);
      for (const child of this.children.get(agent.pid) ?? []) (AGENT.test(processName(child)) ? agents : roots).push(child);
      // What was handed to another parent but is still in its group.
      if (agent.pgid !== agent.pid) continue;
      const members = this.members.get(agent.pid)!;
      roots.push(...members.filter((row) => !members.some((m) => m.pid === row.ppid) && !this.underProtected(row, found)));
    }
    roots.push(...this.rowsOf([...(agents.length ? [] : (record.left ?? [])), ...(record.held ?? [])]));
    // The server has left the command's group; the client that started it, which can run compilers of its own, hasn't.
    return roots.map((root) => this.startedFrom([root], found, (row) => detachedServer(row, root.pgid))).filter((rows) => rows.length);
  }

  /** The given processes, their descendants and the groups they lead, except what's in `found` already, which they're added to. */
  private startedFrom(starts: ProcessRow[], found: Map<number, ProcessRow>, skip?: (row: ProcessRow) => boolean): ProcessRow[] {
    const added: ProcessRow[] = [];
    const pending: ProcessRow[] = [];
    const add = (row: ProcessRow) => {
      if (found.has(row.pid) || this.protectedPids.has(row.pid) || skip?.(row)) return;
      found.set(row.pid, row);
      added.push(row);
      pending.push(row);
    };
    for (const row of starts) add(row);
    while (pending.length) {
      const row = pending.pop()!;
      for (const child of this.children.get(row.pid) ?? []) add(child);
      // A group it leads: whatever it started there, even what has since been handed to another parent,
      // but not what this nimis started there (a nimis that a session's shell started, say).
      if (row.pgid === row.pid) for (const member of this.members.get(row.pid) ?? []) if (!this.underProtected(member, found)) add(member);
    }
    return added;
  }

  /** Whether the process descends from this process or an ancestor of it, short of anything already found. */
  private underProtected(row: ProcessRow, found: Map<number, ProcessRow>): boolean {
    const seen = new Set<number>();
    for (let pid = row.ppid; pid > 1 && !seen.has(pid); pid = this.byPid.get(pid)?.ppid ?? 0) {
      if (found.has(pid)) return false;
      if (this.protectedPids.has(pid)) return true;
      seen.add(pid);
    }
    return false;
  }

  /** The members of the process group a session process led, after it exited, that started no earlier than it. */
  leftInGroup(record: ProcessRef): ProcessRow[] {
    // Its pid is already another process's: the group, if any, is that one's.
    if (this.byPid.has(record.pid)) return [];
    const since = Date.parse(record.started);
    return (this.members.get(record.pid) ?? []).filter((row) => !this.protectedPids.has(row.pid) && Date.parse(row.started) >= since);
  }

  /** Every process found for the records, by pid. */
  processesOfAll(records: Iterable<SessionRecord>): Map<number, ProcessRow> {
    const targets = new Map<number, ProcessRow>();
    for (const record of records) for (const row of this.processesOf(record)) targets.set(row.pid, row);
    return targets;
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Stops processes found by processesOf: SIGTERM, then SIGKILL for any still running after
 * `graceMs`. A process counts as the same one only with the same pid and start time, so one that
 * exits and has its pid reused meanwhile is left alone. A process that can't be signalled doesn't
 * stop it dealing with the rest. Resolves with those still running at the end, or null if it couldn't
 * read the process table to tell.
 */
export async function terminate(targets: ProcessRow[], system: ProcessSystem, graceMs = TERM_GRACE_MS): Promise<ProcessRow[] | null> {
  if (!targets.length) return [];
  const signal = (t: ProcessRow, s: NodeJS.Signals) => {
    try {
      system.signal(t.pid, s);
    } catch (err) {
      console.warn(`[nimis] Couldn't send ${s} to ${t.command} (pid ${t.pid}): ${errorText(err)}`);
    }
  };
  let left = targets;
  /**
   * Drops the ones that have exited (or whose pid is another process's now). Whether the table could
   * be read: until it has been since the last signals, nothing is signalled, as a pid can't be told
   * to be the same process without it.
   */
  const check = async (): Promise<boolean> => {
    try {
      const index = new ProcessIndex(await system.list(), system.self);
      left = left.filter((t) => index.running(t));
      return true;
    } catch (err) {
      console.warn(`[nimis] Couldn't read the process table: ${errorText(err)}`);
      return false;
    }
  };
  /** Waits until none is left or the deadline passes; whether the last look at the table worked. */
  const waitUntil = async (deadline: number): Promise<boolean> => {
    let known = true;
    while (left.length && system.now() < deadline) {
      await system.sleep(POLL_MS);
      known = await check();
    }
    return known || (await check());
  };
  // The targets may come from an earlier look at the table (see SessionProcesses.snapshot).
  if (!(await check())) return null;
  for (const t of left) {
    signal(t, "SIGTERM");
    // Stopped processes (a shell suspended with ^Z, say) only act on SIGTERM once continued.
    signal(t, "SIGCONT");
  }
  if (!(await waitUntil(system.now() + graceMs))) return null;
  if (!left.length) return [];
  for (const t of left) signal(t, "SIGKILL");
  if (!(await waitUntil(system.now() + KILL_WAIT_MS))) return null;
  if (left.length) console.warn(`[nimis] Processes still running after SIGKILL: ${left.map((t) => `${t.command} (pid ${t.pid})`).join(", ")}`);
  return left;
}

/** The session processes of one nimis start, and the leftovers of earlier ones. */
export class SessionProcesses {
  /** This start's records, by pid. */
  private live = new Map<number, SessionRecord>();
  /** Records from earlier starts, kept until sweep() has dealt with them. */
  private inherited: SessionRecord[];
  /** Start times being looked up for processes just started, so stopping waits for their records. */
  private recording = new Set<Promise<void>>();
  private sweeping: Promise<SweepResult> | null = null;
  private swept = false;

  constructor(
    private storage: SessionStorage,
    private system: ProcessSystem = realProcessSystem,
    /** Tells this start's records from earlier ones'. */
    readonly launch: string = randomUUID(),
  ) {
    this.inherited = storage.load().filter((r) => r.launch !== launch);
  }

  /** Records a session's process as it starts. Forgets it once it and everything in its group have exited. */
  track(child: SessionChild, threadId: string, provider: ProviderId): Promise<void> {
    const pid = child.pid;
    if (pid === undefined) return Promise.resolve();
    let exited = false;
    const recorded = this.system
      .list()
      .then((table) => {
        const row = table.find((r) => r.pid === pid);
        // Exited before it could be looked up: there's nothing to stop. Not still this process's child
        // leading its own group, it has exited and its pid is another process's.
        if (!row || exited || row.ppid !== this.system.self || row.pgid !== pid) return;
        const self = table.find((r) => r.pid === this.system.self);
        this.live.set(pid, { launch: this.launch, pid, started: row.started, threadId, provider, ...(self && { owner: { pid: self.pid, started: self.started } }) });
        this.save();
      })
      .catch((err) => console.warn(`[nimis] Couldn't record session process ${pid}: ${errorText(err)}`))
      .finally(() => this.recording.delete(recorded));
    this.recording.add(recorded);
    child.once("exit", () => {
      exited = true;
      void recorded.then(() => this.release(pid));
    });
    return recorded;
  }

  /**
   * A session's process exited. Its record is forgotten, unless members of its process group still
   * run (its pid can't be reused until they've gone, so they're its own): those are recorded by pid
   * and start time for a stop or the next start to deal with.
   */
  private async release(pid: number): Promise<void> {
    const record = this.live.get(pid);
    if (!record) return;
    let left: ProcessRef[];
    try {
      left = new ProcessIndex(await this.system.list(), this.system.self).leftInGroup(record).map(({ pid, started }) => ({ pid, started }));
    } catch {
      return;
    }
    if (this.live.get(pid) !== record) return;
    if (left.length || record.held) this.live.set(pid, { ...record, left });
    else this.live.delete(pid);
    this.save();
  }

  private save(): void {
    try {
      this.storage.save([...this.inherited, ...this.live.values()]);
    } catch (err) {
      console.warn(`[nimis] Couldn't save the session processes: ${errorText(err)}`);
    }
  }

  /** Whether a session for the thread should wait for sweep() before it starts: an earlier start's may still run. */
  awaitingSweep(threadId: string): boolean {
    return !this.swept && this.inherited.some((r) => r.threadId === threadId);
  }

  /**
   * Stops what earlier nimis starts left running (see the top of this file), once. Resolves with the
   * threads whose session was still running and is now stopped, and those it couldn't clear: a
   * session another nimis still running owns, one that didn't stop, or all of them if it couldn't
   * read the process table. Records it couldn't clear are kept for the next start. Without records
   * it's done at once, without looking at the process table.
   */
  sweep(): Promise<SweepResult> {
    return (this.sweeping ??= this.sweepOnce().finally(() => (this.swept = true)));
  }

  private async sweepOnce(): Promise<SweepResult> {
    const result: SweepResult = { crashed: false, stopped: new Set(), uncleared: new Set() };
    if (!this.inherited.length) return result;
    result.crashed = true;
    const unknown = (err: unknown) => {
      console.warn(`[nimis] Couldn't make sure the sessions an earlier Nimis left running have stopped: ${errorText(err)}`);
      for (const record of this.inherited) result.uncleared.add(record.threadId);
      return result;
    };
    let index: ProcessIndex;
    try {
      index = new ProcessIndex(await this.system.list(), this.system.self);
    } catch (err) {
      return unknown(err);
    }
    // Another nimis that's still running (on a copy of this data folder) owns its sessions: they aren't leftovers.
    const owned = this.inherited.filter((record) => record.owner && index.running(record.owner));
    result.crashed = owned.length < this.inherited.length;
    for (const record of owned) console.warn(`[nimis] Leaving thread ${record.threadId}'s session (pid ${record.pid}) alone: the Nimis that started it (pid ${record.owner!.pid}) is still running.`);
    const targets = new Map<number, ProcessRow>();
    const found = new Map<SessionRecord, ProcessRow[]>();
    for (const record of this.inherited) {
      if (owned.includes(record)) continue;
      const rows = index.processesOf(record);
      found.set(record, rows);
      if (rows.length) {
        const names = [...new Set(rows.map(processName))].join(", ");
        console.warn(`[nimis] Stopping ${rows.length} process(es) (${names}) left running by thread ${record.threadId}'s ${record.provider} session from an earlier Nimis.`);
      }
      for (const row of rows) targets.set(row.pid, row);
    }
    const left = await terminate([...targets.values()], this.system);
    if (!left) return unknown(new Error("the process table couldn't be read"));
    const survivors = new Set(left.map((row) => row.pid));
    // A record whose processes didn't all stop, or that another nimis owns, is kept for the next start.
    this.inherited = this.inherited.filter((record) => owned.includes(record) || found.get(record)!.some((row) => survivors.has(row.pid)));
    for (const record of this.inherited) result.uncleared.add(record.threadId);
    for (const [record, rows] of found) {
      // Only a session process that was still running had its session working; what a gone one left is cleaned up quietly.
      if (index.running(record) && rows.length && !this.inherited.includes(record)) result.stopped.add(record.threadId);
    }
    this.save();
    return result;
  }

  /**
   * What each thread's sessions run now, by thread: everything processesOf finds for its records,
   * except the agent processes themselves (Claude Code, Codex's app server), which are nimis's, not
   * the thread's commands. Without a look at the process table while no session is recorded.
   */
  async threadProcesses(): Promise<Map<string, number[]>> {
    const byThread = new Map<string, number[]>();
    if (!this.live.size) return byThread;
    const index = new ProcessIndex(await this.system.list(), this.system.self);
    for (const record of this.live.values()) {
      const pids = index.processesOf(record).map((row) => row.pid).filter((pid) => pid !== record.pid);
      if (pids.length) byThread.set(record.threadId, [...(byThread.get(record.threadId) ?? []), ...pids]);
    }
    return byThread;
  }

  /** Roots for the on-demand load display, excluding other launches and their leftovers. */
  monitoredSessions(): SessionRecord[] {
    return [...this.live.values()];
  }

  /** The commands each thread's sessions run now. Without a look at the process table while no session is recorded. */
  async commands(): Promise<SessionCommand[]> {
    if (!this.live.size) return [];
    const index = new ProcessIndex(await this.system.list(), this.system.self);
    return [...this.live.values()].flatMap((record) =>
      index.commandsOf(record).map((rows) => ({ threadId: record.threadId, session: record.pid, orphaned: !index.running(record), rows })));
  }

  /** Records which processes of a session's commands are held now (see SessionRecord.held). False if the session has been forgotten, so they wouldn't be found again. */
  setHeld(session: number, refs: ProcessRef[]): boolean {
    const record = this.live.get(session);
    if (!record) return false;
    if (refs.length) record.held = refs;
    else delete record.held;
    // Its process has exited, and only the held ones kept it.
    if (!refs.length && record.left?.length === 0) this.live.delete(session);
    this.save();
    return true;
  }

  /**
   * Whether a shell that Claude Code or Codex runs commands in is running in the thread's session, or could
   * be: its process wasn't recorded or found. Not sh, which Claude Code runs a helper of its own in.
   */
  async mayRunShell(threadId: string): Promise<boolean> {
    const rows = await this.snapshot(threadId);
    const found = rows.some((row) => this.live.get(row.pid)?.threadId === threadId);
    return !found || rows.some((row) => !this.live.has(row.pid) && /(^|[/-])(zsh|bash)$/.test(row.command));
  }

  /**
   * What this start's sessions, or only one thread's, are running now. stopAll needs it from before the
   * sessions are told to stop, since what they started is only found through them while they still run.
   */
  async snapshot(threadId?: string): Promise<ProcessRow[]> {
    await Promise.all([...this.recording]);
    const records = [...this.live.values()].filter((r) => threadId === undefined || r.threadId === threadId);
    if (!records.length) return [];
    return [...new ProcessIndex(await this.system.list(), this.system.self).processesOfAll(records).values()];
  }

  /**
   * Stops what `snapshot` found that's still running, and anything recorded since (escalating to
   * SIGKILL), then forgets this start's records, unless it can't be sure they've all stopped: then
   * they're kept for the next start's sweep, which matches them by pid and start time.
   */
  async stopAll(snapshot: ProcessRow[], graceMs = TERM_GRACE_MS): Promise<void> {
    const targets = new Map(snapshot.map((row) => [row.pid, row]));
    let listed = true;
    const now = await this.snapshot().catch((err) => {
      console.warn(`[nimis] Couldn't list the sessions' processes: ${errorText(err)}`);
      listed = false;
      return [];
    });
    for (const row of now) targets.set(row.pid, row);
    const left = await terminate([...targets.values()], this.system, graceMs);
    if (listed && left?.length === 0) this.live.clear();
    else console.warn("[nimis] Some sessions' processes may still be running; the next start will stop them.");
    this.save();
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
