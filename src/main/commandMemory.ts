// Keeps one command from taking the whole computer down. A single test binary that grew to 38 GB on a
// 36 GB Mac has restarted it, which no limit on how many commands run at once prevents.
//
// While any thread works, this looks every couple of seconds at what each command its agent started uses,
// with everything that command started in turn. It only ever acts on the one command that's over a limit:
// - Over the hard limit, it ends that command. Suspending it wouldn't give the memory back.
// - Over the soft limit while the system says memory is short, it suspends it, largest first, one at a
//   time, and lets it go on once memory has been free for a while. If its session ends first, it's ended.
// The agent itself is never touched, nor anything Nimis didn't start, nor what someone else suspended, and
// no process's priority is changed. The thread is told, so its agent can run the command another way.
//
// It can't see a command detached with & or nohup, once the shell that ran it has exited.
//
// Kept free of Electron and the backend, so it can be tested with fake processes and memory.

import { totalmem } from "node:os";
import { NIMIS_NOTE } from "@shared/watchNote";
import type { MemoryPressure, MemorySystem, ProcessUse } from "./machine";
import { ProcessIndex, processName, type ProcessRef, type ProcessRow, type ProcessSystem, type SessionCommand, terminate } from "./sessionProcesses";
import { errorMessage } from "./errorMessage";
import type { ReturnedCall } from "./slotRuns";

const GB = 1024 ** 3;

export interface MemoryLimits {
  /** Over this a command is suspended while memory is short. */
  soft: number;
  /** Over this it's ended. */
  hard: number;
}

/** A quarter of memory, and two fifths: 9 and 14.4 GB of 36. */
export const defaultLimits = (total = totalmem()): MemoryLimits => ({ soft: total * 0.25, hard: total * 0.4 });

/** How often it looks while a thread has something running, and once a command is past the soft limit or growing towards it. */
export const LOOK_MS = 2_000;
export const NEAR_LOOK_MS = 1_000;
/** How often it looks while none has, as far as nimis knows. */
export const IDLE_LOOK_MS = 30_000;
/** How long an exact figure stays good while memory is free and no command is growing. */
export const STEADY_MS = 10_000;
/** How long an ended command gets to exit by itself. Short, as it may be growing by gigabytes a second. */
const END_GRACE_MS = 1_000;
/** How long suspending one command gets to help before the next is suspended. */
export const PAUSE_GAP_MS = 5_000;
/** How long memory must have been free before a suspended command goes on, and how long until the next one does. */
export const CALM_MS = 10_000;
export const RESUME_GAP_MS = 15_000;
/** How long the sub-agent whose command was ended can still be told so. */
const SUBAGENT_NOTE_MS = 10_000;
/** Slack when comparing how long a call took with its command's age, as ps gives start times only to the second. */
const START_SLACK_MS = 2_000;

/** What happened to a thread's command. */
export interface MemoryNotice {
  threadId: string;
  action: "ended" | "paused";
  /** What it used, with everything it started. */
  bytes: number;
  /** The most one command may use. */
  limit: number;
  /** Its largest process, and what that used. */
  largest: { name: string; pid: number; bytes: number };
}

/** What it says it couldn't do. */
const CHECK = "check how much memory the threads' commands use";
const READ_EXACTLY = "read exactly what the threads' commands use";
const READ_PRESSURE = "read whether memory is short";

const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** Tells the thread's agent, or the sub-agent that seems to have run it, what happened to its command and what to do about it. */
export function memoryNote({ action, bytes, limit, largest }: MemoryNotice, subagent = false): string {
  const used = `It was using ${gb(bytes)} of memory, most of it in ${largest.name} (pid ${largest.pid}, ${gb(largest.bytes)}).`;
  // The main agent doesn't see its sub-agents' commands, nor they its messages.
  const passOn = " If a sub-agent ran it, make sure it knows.";
  if (action === "paused") {
    return `${NIMIS_NOTE} Paused one of this thread's commands because this computer was low on memory. ${used} It goes on by itself once there's enough memory. Don't start another copy while it's paused. Any timeout on it keeps counting. If you no longer need it, stop it, with SIGKILL if it doesn't stop otherwise.${passOn}`;
  }
  return `${NIMIS_NOTE} Ended one of this thread's commands${subagent ? ", probably the one you just ran" : ""}. ${used} One command may use up to ${gb(limit)}, so that this computer doesn't run out of memory and restart. Everything else keeps running. You can run it again, but first find out why it needs so much, or have it do less at once: fewer tests, test threads or jobs.${subagent ? "" : passOn}`;
}

/** What it needs of SessionProcesses. */
export interface CommandSource {
  commands(): Promise<SessionCommand[]>;
  setHeld(session: number, refs: ProcessRef[]): boolean;
}

/** A command that's suspended or being ended. */
interface Held {
  session: number;
  /** The processes it suspended or is ending, by pid. */
  refs: Map<number, ProcessRef>;
  /** Whether it's being ended, until all of it has gone. */
  ending: boolean;
}

/** A command, with what it uses. */
interface Measured extends SessionCommand {
  bytes: number;
  largest: MemoryNotice["largest"];
  /** Its processes that aren't suspended. */
  active: ProcessRow[];
  held?: Held;
}

/** When its first process started, to the second. */
const startedAt = (c: SessionCommand) => Date.parse(`${c.rows[0].started} UTC`);

const key = ({ pid, started }: ProcessRef) => `${pid} ${started}`;

export class CommandMemory {
  /** What it has suspended or is ending, oldest first. */
  private held: Held[] = [];
  /** The suspended commands their thread was told of, by their first process, so it's told once. */
  private told = new Set<string>();
  /** What a sub-agent is to be told once the call that ran its command returns. */
  private notes: { threadId: string; text: string; ranMs: number; until: number }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private looking: Promise<void> | null = null;
  private stopped = false;
  /** What it couldn't do and has said so, until it can again. */
  private warned = new Set<string>();
  /** Whether a command is past the soft limit, growing towards it or being ended, so the next look comes sooner. */
  private near = false;
  /** When it last read the exact figure, and what was resident then, by command. */
  private exact = { at: -Infinity, resident: new Map<string, number>() };
  private lookedAt = -Infinity;
  /** What each command used at the last look, and when it started. */
  private used: { threadId: string; startedAt: number; bytes: number }[] = [];
  private pausedAt = -Infinity;
  private resumedAt = -Infinity;
  /** Since when memory has been free, or null while it's short. */
  private calmSince: number | null = null;

  constructor(
    private readonly source: CommandSource,
    private readonly processes: ProcessSystem,
    private readonly memory: MemorySystem,
    private readonly tell: (notice: MemoryNotice) => void,
    /** Whether any thread has something running. */
    private readonly busy: () => boolean,
    private readonly limits = defaultLimits(),
    /** Unlike the time of day, setting the computer's clock doesn't change it. */
    private readonly clock: () => number = () => performance.now(),
  ) {}

  start(): void {
    this.timer ??= setInterval(() => {
      const every = this.near ? NEAR_LOOK_MS : this.held.length || this.busy() ? LOOK_MS : IDLE_LOOK_MS;
      // Timers can come a little early.
      if (this.clock() - this.lookedAt >= every - 100) void this.look();
    }, NEAR_LOOK_MS);
    this.timer.unref?.();
  }

  /** Stops looking, for the quit, which ends what's suspended along with its session (see SessionProcesses.processesOf). */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Looks once, or waits for the look in progress. */
  look(): Promise<void> {
    return (this.looking ??= this.attempt(CHECK, () => this.lookOnce()).then(() => void (this.looking = null)));
  }

  /** What it gives, or null when it fails, which is said once until it works again. */
  private async attempt<T>(what: string, run: () => Promise<T>): Promise<T | null> {
    try {
      const result = await run();
      this.warned.delete(what);
      return result;
    } catch (err) {
      if (!this.warned.has(what)) console.warn(`[nimis] Couldn't ${what}: ${errorMessage(err)}`);
      this.warned.add(what);
      return null;
    }
  }

  /**
   * What to tell a sub-agent whose call returned, once: that its command was ended. The thread is told
   * too, but its main agent may be waiting for this one. A call that took less time than the command had been
   * running ran a different one.
   */
  takeNote(threadId: string, agentId?: string, returned?: ReturnedCall): string | undefined {
    if (!agentId || !returned || returned.background) return undefined;
    this.notes = this.notes.filter((note) => note.until >= this.clock());
    const i = this.notes.findIndex((note) => note.threadId === threadId && (returned.ms ?? Infinity) >= note.ranMs - START_SLACK_MS);
    return i < 0 ? undefined : this.notes.splice(i, 1)[0].text;
  }

  private async lookOnce(): Promise<void> {
    this.lookedAt = this.clock();
    const found = await this.source.commands();
    if (this.stopped) return;
    this.near = false;
    this.dropGone(found);
    if (!found.length) {
      this.used = [];
      return;
    }
    const pressure = await this.attempt(READ_PRESSURE, () => this.memory.pressure());
    const { commands, exact, growing } = await this.measure(found, pressure);
    if (this.stopped) return;
    this.used = commands.map((c) => ({ threadId: c.threadId, startedAt: startedAt(c), bytes: c.bytes }));
    const now = this.clock();
    if (pressure !== "normal") this.calmSince = null;
    else this.calmSince ??= now;
    this.near = commands.some((c) => (c.held ? c.held.ending : growing || c.bytes >= this.limits.soft));

    // Resident memory counts files a process has mapped, so alone it's only a reason to end a command when memory may be short.
    const over = commands.filter((c) => c.held?.ending || (c.bytes >= this.limits.hard && (exact || pressure !== "normal"))
      // A suspended command whose session has gone has nothing left to go on for.
      || (c.held && c.orphaned));
    await Promise.all(over.map((c) => this.end(c)));
    const rest = commands.filter((c) => !over.includes(c));
    // What a suspended command started just before it was.
    for (const c of rest) if (c.held) await this.suspend(c);

    if (pressure === "raised" || pressure === "critical") {
      if (now - this.pausedAt < PAUSE_GAP_MS) return;
      const [largest] = rest
        // Git may hold a lock others wait for, and is soon done.
        .filter((c) => !c.held && !c.orphaned && c.bytes >= this.limits.soft && c.active.length && !c.rows.some((row) => processName(row) === "git"))
        .sort((a, b) => b.bytes - a.bytes);
      if (largest) await this.pause(largest, now);
    } else if (this.calmSince !== null && now - this.calmSince >= CALM_MS && now - this.resumedAt >= RESUME_GAP_MS) {
      const paused = this.held.find((held) => !held.ending);
      if (paused) await this.resume(paused, now);
    }
  }

  /** Forgets what has exited. */
  private dropGone(found: SessionCommand[]): void {
    const running = new Set(found.flatMap((c) => c.rows.map(key)));
    for (const command of this.told) if (!running.has(command)) this.told.delete(command);
    for (const held of this.held) {
      const gone = [...held.refs.values()].filter((ref) => !running.has(key(ref)));
      if (!gone.length) continue;
      for (const { pid } of gone) held.refs.delete(pid);
      if (!held.refs.size) this.drop(held);
      this.save(held.session);
    }
  }

  /**
   * What each command uses, and whether one of them is growing towards a limit. The exact figure costs a
   * lot more to read, so while memory is free, only when one could be near a limit, and then once it has
   * grown or every STEADY_MS. While it's short, every look reads it: compressed memory isn't resident.
   */
  private async measure(found: SessionCommand[], pressure: MemoryPressure | null): Promise<{ commands: Measured[]; exact: boolean; growing: boolean }> {
    const measured = (uses: Map<number, ProcessUse>) => found.map((c): Measured => {
      const sizes = c.rows.map((row) => ({ name: processName(row).slice(0, 80), pid: row.pid, bytes: uses.get(row.pid)?.bytes ?? 0 }));
      return {
        ...c,
        bytes: sizes.reduce((sum, { bytes }) => sum + bytes, 0),
        largest: sizes.reduce((a, b) => (b.bytes > a.bytes ? b : a)),
        active: c.rows.filter((row) => !uses.get(row.pid)?.stopped),
        held: this.held.find((h) => h.session === c.session && c.rows.some((row) => h.refs.get(row.pid)?.started === row.started)),
      };
    });
    const halfway = (commands: Measured[]) => commands.filter((c) => c.bytes >= this.limits.soft / 2);
    let growing = false;
    let resident: Map<string, number> | undefined;
    if (pressure === "normal" && !this.held.length) {
      // With memory free, little of it is compressed, which is what this leaves out.
      const commands = measured(await this.memory.resident());
      const near = halfway(commands);
      growing = near.some((c) => c.bytes > (this.exact.resident.get(key(c.rows[0])) ?? 0) + this.limits.soft / 8);
      if (!near.length || (!growing && this.clock() - this.exact.at < STEADY_MS)) return { commands, exact: false, growing };
      resident = new Map(near.map((c) => [key(c.rows[0]), c.bytes]));
    }
    const uses = await this.attempt(READ_EXACTLY, () => this.memory.footprint());
    const commands = measured(uses ?? (await this.memory.resident()));
    if (uses && resident) this.exact = { at: this.clock(), resident };
    // With memory short there's no time to see whether one that's halfway is growing.
    return { commands, exact: !!uses, growing: resident ? growing : halfway(commands).some((c) => !c.held) };
  }

  /** What the commands the thread started since the time given used at the last look, in bytes. */
  usedBy(threadId: string, since: number): number {
    // Start times are given in whole seconds.
    return this.used.reduce((sum, c) => (c.threadId === threadId && c.startedAt > since - 1_000 ? sum + c.bytes : sum), 0);
  }

  private report(c: Measured, action: MemoryNotice["action"]): MemoryNotice {
    const notice: MemoryNotice = { threadId: c.threadId, action, bytes: c.bytes, limit: this.limits.hard, largest: c.largest };
    console.warn(`[nimis] Thread ${c.threadId}: ${action} a command using ${gb(c.bytes)}, mostly ${c.largest.name} (pid ${c.largest.pid}, ${gb(c.largest.bytes)}).`);
    this.tell(notice);
    return notice;
  }

  /** Ends the command. What's left of it stays held, so the next look goes on ending it. */
  private async end(c: Measured): Promise<void> {
    // Told first, so its agent knows why by the time it sees the command fail.
    if (!c.held?.ending && c.bytes >= this.limits.hard) {
      const text = memoryNote(this.report(c, "ended"), true);
      this.notes.push({ threadId: c.threadId, text, ranMs: this.processes.now() - startedAt(c), until: this.clock() + SUBAGENT_NOTE_MS });
    }
    const held = c.held ?? this.hold(c.session);
    held.ending = true;
    this.add(held, c.rows);
    await terminate(c.rows, this.processes, END_GRACE_MS);
    // What they started since they were listed, as cargo does its next test, is still in their groups.
    const index = new ProcessIndex(await this.processes.list(), this.processes.self);
    const late = c.rows.flatMap((row) => (row.pid === row.pgid ? index.leftInGroup(row) : [])).filter((row) => !held.refs.has(row.pid));
    if (!late.length) return;
    this.add(held, late);
    await terminate(late, this.processes, END_GRACE_MS);
  }

  private async pause(c: Measured, now: number): Promise<void> {
    if (!(await this.suspend(c))) return;
    this.pausedAt = now;
    const command = key(c.rows[0]);
    if (this.told.has(command)) return;
    this.told.add(command);
    this.report(c, "paused");
  }

  /** Suspends the command's processes that aren't yet, the first one first so it doesn't see the others stop. False if none was. */
  private async suspend(c: Measured): Promise<boolean> {
    const wanted = c.active.filter((row) => !c.held?.refs.has(row.pid));
    // Measuring took a while, so they may have exited since, along with their session.
    const rows = wanted.length ? await this.running(wanted) : [];
    if (!rows.length || this.stopped) return false;
    const held = c.held ?? this.hold(c.session);
    // Saved first, so that nothing is ever suspended that a quit or the next start wouldn't find.
    if (!this.add(held, rows)) {
      this.drop(held);
      return false;
    }
    for (const { pid } of rows) this.signal(pid, "SIGSTOP");
    return true;
  }

  /** Lets a suspended command go on. */
  private async resume(held: Held, now: number): Promise<void> {
    const rows = await this.running([...held.refs.values()]);
    if (this.stopped) return;
    this.resumedAt = now;
    for (const { pid } of rows) this.signal(pid, "SIGCONT");
    this.drop(held);
    this.save(held.session);
  }

  private async running(refs: ProcessRef[]): Promise<ProcessRow[]> {
    return new ProcessIndex(await this.processes.list(), this.processes.self).rowsOf(refs);
  }

  private signal(pid: number, signal: NodeJS.Signals): void {
    try {
      this.processes.signal(pid, signal);
    } catch (err) {
      console.warn(`[nimis] Couldn't send ${signal} to process ${pid}: ${errorMessage(err)}`);
    }
  }

  private hold(session: number): Held {
    const held: Held = { session, refs: new Map(), ending: false };
    this.held.push(held);
    return held;
  }

  private add(held: Held, rows: ProcessRow[]): boolean {
    for (const { pid, started } of rows) held.refs.set(pid, { pid, started });
    return this.save(held.session);
  }

  private drop(held: Held): void {
    this.held = this.held.filter((h) => h !== held);
  }

  private save(session: number): boolean {
    return this.source.setHeld(session, this.held.filter((h) => h.session === session).flatMap((h) => [...h.refs.values()]));
  }
}
