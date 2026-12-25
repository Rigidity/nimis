// How this computer is coping, as its system reports it: whether memory is short, and what each process uses.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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

/** Parses `top -l 1 -stats pid,mem`: a summary, then a row like "412  1775M" for each process. */
// Past 10 GB or so it gives whole gigabytes, so one large process can be up to a gigabyte off.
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

/** Linux has no such level, so it goes by how much memory programs can still get. */
export function parseMeminfo(meminfo: string): MemoryPressure {
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(meminfo)?.[1]);
  const share = kb("MemAvailable") / kb("MemTotal");
  if (Number.isNaN(share)) throw new Error("Couldn't read how much memory is available.");
  return share < 0.05 ? "critical" : share < 0.1 ? "raised" : "normal";
}

const psResident = async () => parseResident(await run("ps", ["-A", "-o", "pid=,rss=,state="]));

const macMemory: MemorySystem = {
  pressure: async () => parsePressureLevel(await run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])),
  resident: psResident,
  // top calls a suspended process "sleeping", so that comes from ps.
  footprint: async () => {
    const [bytes, uses] = await Promise.all([run("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"]).then(parseTop), psResident()]);
    if (!bytes.size) throw new Error("top listed no processes.");
    return new Map([...uses].map(([pid, use]) => [pid, { ...use, bytes: bytes.get(pid) ?? use.bytes }]));
  },
};

const linuxMemory: MemorySystem = {
  pressure: async () => parseMeminfo(await readFile("/proc/meminfo", "utf8")),
  resident: async () => procMemory(),
  footprint: async () => procMemory(),
};

export const realMemorySystem: MemorySystem = process.platform === "darwin" ? macMemory : linuxMemory;
