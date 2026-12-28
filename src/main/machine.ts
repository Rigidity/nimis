// How this computer is coping, as its system reports it: whether memory is short, what each process uses,
// and from that, whether there's room for another heavy run and whether it's calm.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { errorMessage } from "./errorMessage";
import { procMemory } from "./procFs";

/** How short of memory the computer is. The system starts ending processes some way past "critical". */
export type MemoryPressure = "normal" | "raised" | "critical";

/** What a process uses. */
export interface ProcessUse {
  bytes: number;
  /** Whether it's suspended, by anyone. */
  stopped: boolean;
}

/** How nimis sees memory; tests pass a fake. */
export interface MemorySystem {
  pressure(): Promise<MemoryPressure>;
  /** How many bytes programs could still get without anything being compressed or swapped out. */
  available(): Promise<number>;
  /** What each process has in memory now, which is quick to read but leaves out what's compressed or swapped. */
  resident(): Promise<Map<number, ProcessUse>>;
  /** What each process takes in all, wherever it's kept. On macOS this costs about a third of a second of processor time. */
  footprint(): Promise<Map<number, ProcessUse>>;
}

const run = (command: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(command, args, { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 16 * 1024 * 1024, timeout: 5_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/** Parses `ps -A -o pid=,rss=,state=`, whose sizes are in KB. */
export function parseResident(output: string): Map<number, ProcessUse> {
  const uses = new Map<number, ProcessUse>();
  for (const [, pid, kb, state] of output.matchAll(/^\s*(\d+)\s+(\d+)\s+(\S+)/gm)) uses.set(Number(pid), { bytes: Number(kb) * 1024, stopped: /^[Tt]/.test(state) });
  return uses;
}

const UNITS: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/**
 * Parses `top -l 1 -stats pid,mem`: a summary, then a row like "412  1775M" for each process. Large sizes
 * come in whole gigabytes, so one large process can be up to a gigabyte off.
 */
export function parseTop(output: string): Map<number, number> {
  const bytes = new Map<number, number>();
  for (const [, pid, size, unit] of output.matchAll(/^\s*(\d+)\*?\s+(\d+(?:\.\d+)?)([BKMGT])[+-]?\s*$/gm)) bytes.set(Number(pid), Number(size) * UNITS[unit]);
  return bytes;
}

/** macOS's own level: 1 normal, 2 warning, 4 critical. */
export function parsePressureLevel(output: string): MemoryPressure {
  const level = Number(output);
  if (!level) throw new Error(`Unexpected memory pressure level: ${output.trim() || "none"}`);
  return level >= 4 ? "critical" : level >= 2 ? "raised" : "normal";
}

/** The number after `name:` on a line of its own, or NaN. */
const field = (text: string, name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1]);

/**
 * What `vm_stat` leaves for programs, counted as Activity Monitor does: all memory but what programs
 * keep, what's wired and what's compressed. kern.memorystatus_level isn't this: it also counts what
 * programs are using but the system could compress, 87% on a computer with half its memory in use.
 */
export function parseVmStat(output: string, total: number): number {
  const page = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const used = field(output, "Anonymous pages") - field(output, "Pages purgeable") + field(output, "Pages wired down") + field(output, "Pages occupied by compressor");
  if (Number.isNaN(page * used)) throw new Error("Unexpected vm_stat output.");
  return Math.max(0, total - used * page);
}

/** Linux has no level of its own, so it goes by how much memory programs can still get. */
export function parseMeminfo(meminfo: string): { pressure: MemoryPressure; available: number } {
  const kb = (name: string) => field(meminfo, name);
  const share = kb("MemAvailable") / kb("MemTotal");
  if (Number.isNaN(share)) throw new Error("Unexpected /proc/meminfo.");
  return { pressure: share < 0.05 ? "critical" : share < 0.1 ? "raised" : "normal", available: kb("MemAvailable") * 1024 };
}

const psResident = async () => parseResident(await run("ps", ["-A", "-o", "pid=,rss=,state="]));

const macMemory: MemorySystem = {
  pressure: async () => parsePressureLevel(await run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])),
  available: async () => parseVmStat(await run("/usr/bin/vm_stat", []), totalmem()),
  resident: psResident,
  // top calls a suspended process "sleeping", so that comes from ps.
  footprint: async () => {
    const [bytes, uses] = await Promise.all([run("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"]).then(parseTop), psResident()]);
    if (!bytes.size) throw new Error("top listed no processes.");
    return new Map([...uses].map(([pid, use]) => [pid, { ...use, bytes: bytes.get(pid) ?? use.bytes }]));
  },
};

const meminfo = async () => parseMeminfo(await readFile("/proc/meminfo", "utf8"));

const linuxMemory: MemorySystem = {
  pressure: async () => (await meminfo()).pressure,
  available: async () => (await meminfo()).available,
  resident: async () => procMemory(),
  footprint: async () => procMemory(),
};

export const realMemorySystem: MemorySystem = process.platform === "darwin" ? macMemory : linuxMemory;

/** How often the monitor reads memory. If it hasn't tried for twice that long, `room` has it read first. */
export const SAMPLE_MS = 5_000;
/**
 * How long memory counts as short after it last was, so work doesn't start in every short lull. Also how
 * long the last reading holds while newer ones fail.
 */
export const EASE_MS = 30_000;
/** What a heavy run is taken to need until it uses more. */
export const RUN_BYTES = 4 * 1024 ** 3;

/** The share of the processors' time that's idle below which the computer is busy. */
const BUSY_IDLE = 0.15;

/** How long the processors have been idle and running in all, since the computer started. */
export interface CpuTimes {
  idle: number;
  total: number;
}

export function realCpuTimes(): CpuTimes {
  const times = cpus().map((cpu) => cpu.times);
  return { idle: times.reduce((sum, t) => sum + t.idle, 0), total: times.reduce((sum, t) => sum + t.user + t.nice + t.sys + t.idle + t.irq, 0) };
}

/** What a thread's command uses, and when it started. */
export interface CommandUse {
  threadId: string;
  startedAt: number;
  bytes: number;
}

/** Follows how much memory is left and how busy the processors are, for deciding whether more work may start. */
export class MachineMonitor {
  private available = Infinity;
  /** What the threads' commands used as that was read. What they took since hasn't come off it yet. */
  private uses: readonly CommandUse[] = [];
  /** When memory was last short at all, and when critically. */
  private raisedAt = -Infinity;
  private criticalAt = -Infinity;
  /** When the processors were last busy, and what they had done by the last look. */
  private busyAt = -Infinity;
  private cpu: (CpuTimes & { at: number }) | null = null;
  /** When it last read memory, and when it last tried to. */
  private readAt = -Infinity;
  private triedAt = -Infinity;
  private reading: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failed = false;

  constructor(
    private readonly memory: Pick<MemorySystem, "pressure" | "available">,
    /** What the threads' commands use now. Resident sizes will do, though they make some look a little larger. */
    private readonly commands: () => readonly CommandUse[],
    /** Called after each reading. */
    private readonly changed: () => void,
    /** Whether anyone needs readings. */
    private readonly needed: () => boolean,
    /** Unlike the time of day, setting the computer's clock doesn't change it. */
    private readonly clock: () => number = () => performance.now(),
    private readonly cpuTimes: () => CpuTimes = realCpuTimes,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => {
      if (this.needed()) void this.read();
    }, SAMPLE_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads memory and how busy the processors are once, or waits for the reading in progress. */
  read(): Promise<void> {
    if (this.reading) return this.reading;
    this.readCpu();
    const uses = this.commands();
    return (this.reading = Promise.all([this.memory.pressure(), this.memory.available()])
      .then(([level, available]) => {
        this.failed = false;
        this.available = available;
        this.uses = uses;
        this.readAt = this.clock();
        if (level !== "normal") this.raisedAt = this.readAt;
        if (level === "critical") this.criticalAt = this.readAt;
      }, (err) => {
        if (!this.failed) console.warn(`[nimis] Couldn't read how much memory is left: ${errorMessage(err)}`);
        this.failed = true;
        // A computer that's struggling may miss a reading, so the last one holds for a while. One that
        // can't be read at all holds nothing back.
        if (!this.lately(this.readAt)) this.available = Infinity;
      })
      .then(() => {
        this.triedAt = this.clock();
        this.reading = null;
        this.changed();
      }));
  }

  private displayMemory?: { at: number; reading: Promise<number> };

  /** Reuse scheduler samples, or share one vm_stat call between the desktop and phones without affecting scheduling. */
  async availableForDisplay(): Promise<number> {
    if (this.lately(this.readAt, SAMPLE_MS) && !this.failed) return this.available;
    if (!this.displayMemory || !this.lately(this.displayMemory.at, 2500)) {
      this.displayMemory = { at: this.clock(), reading: this.memory.available() };
    }
    return this.displayMemory.reading;
  }

  /** Notes whether the processors have been busy since the last look, if that was long enough ago to tell. */
  private readCpu(): void {
    const at = this.clock();
    if (this.cpu && at - this.cpu.at < 1_000) return;
    const now = this.cpuTimes();
    if (this.cpu && now.total > this.cpu.total && (now.idle - this.cpu.idle) / (now.total - this.cpu.total) < BUSY_IDLE) this.busyAt = at;
    this.cpu = { ...now, at };
  }

  private lately(at: number, ms = EASE_MS): boolean {
    return this.clock() - at < ms;
  }

  /** Whether no reading in the last `ms` found memory short, nor the processors busy if `cpu`. */
  quietFor(ms: number, cpu: boolean): boolean {
    return !this.lately(this.raisedAt, ms) && !(cpu && this.lately(this.busyAt, ms));
  }

  /**
   * Whether another heavy run may start beside those of the threads given, each since the time given.
   * Each is taken to need RUN_BYTES in the end. With none running, one may start unless memory is
   * critical, however little is left, so that something always gets done. If it hasn't tried to read
   * memory lately, it says no and reads: `changed` follows within moments.
   */
  room(running: { threadId: string; grantedAt: number }[]): boolean {
    if (this.clock() - this.triedAt > 2 * SAMPLE_MS) {
      void this.read();
      return false;
    }
    if (!running.length) return !this.lately(this.criticalAt);
    // Start times are given in whole seconds.
    const used = (run: { threadId: string; grantedAt: number }) =>
      this.uses.reduce((sum, c) => (c.threadId === run.threadId && c.startedAt > run.grantedAt - 1_000 ? sum + c.bytes : sum), 0);
    const promised = running.reduce((sum, run) => sum + Math.max(0, RUN_BYTES - used(run)), 0);
    return !this.lately(this.raisedAt) && this.available - promised >= RUN_BYTES;
  }
}
