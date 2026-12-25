// How this computer is coping, as its system reports it: whether memory is short, and what each process uses.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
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

/**
 * What `vm_stat` leaves for programs, counted as Activity Monitor does: all memory but what programs
 * keep, what's wired and what's compressed. kern.memorystatus_level isn't this: it also counts what
 * programs are using but the system could compress, 87% on a computer with half its memory in use.
 */
export function parseVmStat(output: string, total: number): number {
  const page = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const pages = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(output)?.[1]);
  const used = pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor");
  if (Number.isNaN(page * used)) throw new Error("Couldn't read how much memory is available.");
  return Math.max(0, total - used * page);
}

/** Linux has no level of its own, so it goes by how much memory programs can still get. */
export function parseMeminfo(meminfo: string): { pressure: MemoryPressure; available: number } {
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(meminfo)?.[1]);
  const share = kb("MemAvailable") / kb("MemTotal");
  if (Number.isNaN(share)) throw new Error("Couldn't read how much memory is available.");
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

/** How often the monitor reads memory, and how long a reading is good for. */
export const SAMPLE_MS = 5_000;
/** How long memory counts as short after it last was, so work doesn't start in every short lull. */
export const EASE_MS = 30_000;
/** What a heavy run is taken to need until it uses more. */
export const RUN_BYTES = 4 * 1024 ** 3;

const LEVELS: MemoryPressure[] = ["normal", "raised", "critical"];

/** Follows how much memory is left, for deciding whether another heavy run may start. */
export class MachineMonitor {
  private available = Infinity;
  /** The levels read within EASE_MS. */
  private levels: { at: number; level: MemoryPressure }[] = [];
  private readAt = -Infinity;
  private reading: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failed = false;

  constructor(
    private readonly memory: Pick<MemorySystem, "pressure" | "available">,
    /** Called after each reading. */
    private readonly changed: () => void,
    /** Whether anyone needs readings. */
    private readonly needed: () => boolean,
    /** Unlike the time of day, setting the computer's clock doesn't change it. */
    private readonly clock: () => number = () => performance.now(),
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

  /** Reads memory once, or waits for the reading in progress. If it can't be read, nothing is held back for it. */
  read(): Promise<void> {
    return (this.reading ??= Promise.all([this.memory.pressure(), this.memory.available()])
      .then(([level, available]) => {
        this.failed = false;
        this.available = available;
        this.levels.push({ at: this.clock(), level });
      }, (err) => {
        if (!this.failed) console.warn(`[nimis] Couldn't read how much memory is left: ${errorMessage(err)}`);
        this.failed = true;
        this.available = Infinity;
        this.levels = [];
      })
      .then(() => {
        this.readAt = this.clock();
        this.reading = null;
        this.changed();
      }));
  }

  /** The highest level read lately: it rises at once and falls after EASE_MS. */
  private level(): MemoryPressure {
    this.levels = this.levels.filter(({ at }) => this.clock() - at < EASE_MS);
    return LEVELS[Math.max(0, ...this.levels.map(({ level }) => LEVELS.indexOf(level)))];
  }

  /**
   * Whether another heavy run may start beside those that use `running` bytes each. Each is taken to
   * need RUN_BYTES in the end. The only one may start unless memory is critical, so runs never all wait.
   * With no recent reading it says no, and reads: `changed` follows within moments.
   */
  room(running: number[]): boolean {
    if (this.clock() - this.readAt > 2 * SAMPLE_MS) {
      void this.read();
      return false;
    }
    if (!running.length) return this.level() !== "critical";
    const promised = running.reduce((sum, bytes) => sum + Math.max(0, RUN_BYTES - bytes), 0);
    return this.level() === "normal" && this.available - promised >= RUN_BYTES;
  }
}
