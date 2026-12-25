import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { promisify } from "node:util";
import type { ComputerStats } from "@shared/desktop";
import { readSpace } from "./diskSpace";
import { type CpuTimes, realCpuTimes, realMemorySystem } from "./machine";
import { parsePs, ProcessIndex, type SessionRecord, sharedServer } from "./sessionProcesses";

type Details = NonNullable<ComputerStats["details"]>;
type Counters = NonNullable<Details["io"]> & { devices: string };
type Processes = Map<string, { id: string; time: number; ram: number }>;
const run = async (command: string, args: string[]) => (await promisify(execFile)(command, args, {
  timeout: 4000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
})).stdout;

/** Whole drives only. Partitions and device mapper layers would count the same transfers again. */
export function diskCounters(text: string, mac: boolean): Counters | null {
  const devices: string[] = [];
  let read = 0, write = 0;
  for (const line of text.split("\n")) {
    if (mac) {
      if (!line.includes('"Statistics"')) continue;
      const r = /"Bytes \(Read\)"\s*=\s*(\d+)/.exec(line);
      const w = /"Bytes \(Write\)"\s*=\s*(\d+)/.exec(line);
      if (!r || !w) return null;
      devices.push("drive");
      read += Number(r[1]);
      write += Number(w[1]);
    } else {
      const fields = line.trim().split(/\s+/);
      if (!/^(?:[svh]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(fields[2])) continue;
      devices.push(fields[2]);
      read += Number(fields[5]) * 512;
      write += Number(fields[9]) * 512;
    }
  }
  return devices.length && Number.isFinite(read + write) ? { devices: devices.sort().join(), read, write } : null;
}

async function activity() {
  if (process.platform === "darwin") return diskCounters(await run("/usr/sbin/ioreg", ["-r", "-c", "IOBlockStorageDriver", "-l", "-w0", "-d1"]), true);
  return diskCounters(await readFile("/proc/diskstats", "utf8"), false);
}

/** ps time is minutes:seconds.hundredths on macOS, [days-]hours:minutes:seconds on Linux. */
export function processUsage(output: string, sessions: SessionRecord[], self: number): Processes {
  // Read identity and counters in the same table. parsePs leaves the extra columns at the front of command.
  const rows = parsePs(output);
  if (!rows.length) throw new Error("Process table unavailable");
  const usage = new Map<number, { time: number; ram: number }>();
  for (const row of rows) {
    const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+(\d+)\s+(.*)$/.exec(row.command);
    if (!m) continue;
    row.command = m[6];
    const time = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
    usage.set(row.pid, { time, ram: Number(m[5]) * 1024 });
  }
  if (!usage.size) throw new Error("Process counters unavailable");
  const index = new ProcessIndex(rows, self);
  const owners = new Map<string, string | null>();
  const result: Processes = new Map();
  for (const session of sessions) {
    for (const row of index.processesOf(session, sharedServer)) {
      const use = usage.get(row.pid);
      if (!use) continue;
      const key = row.pid + "/" + row.started;
      // Omit ambiguous ownership, even when one of the possible owners is hidden.
      if (owners.has(key) && owners.get(key) !== session.threadId) {
        owners.set(key, null);
        result.delete(key);
      } else {
        owners.set(key, session.threadId);
        result.set(key, { id: session.threadId, ...use });
      }
    }
  }
  return result;
}

async function processes(sessions: SessionRecord[]): Promise<Processes> {
  if (!sessions.length) return new Map();
  const output = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,lstart=,time=,rss=,comm="]);
  return processUsage(output, sessions, process.pid);
}

export function threadUsage(current: Processes, previous: Processes | undefined, seconds: number, cores: number) {
  const threads = new Map<string, { id: string; cpu: number | null; ram: number }>();
  for (const [key, { id, time, ram }] of current) {
    const thread = threads.get(id) ?? { id, cpu: null, ram: 0 };
    thread.ram += ram;
    const before = previous?.get(key);
    if (before?.id === id && time >= before.time && cores > 0 && seconds > 0) {
      thread.cpu = Math.min(100, (thread.cpu ?? 0) + 100 * (time - before.time) / (cores * seconds));
    }
    threads.set(id, thread);
  }
  return [...threads.values()];
}

// Coalesce simultaneous viewers. No timers, scheduler reads, warning changes or saved history.
function cached<T>(read: () => Promise<T>, ms = 4000) {
  let at = 0, last: Promise<T> | undefined, busy = false;
  return () => {
    const now = Date.now();
    if (!last || (!busy && (now < at || now - at >= ms))) {
      busy = true;
      at = now;
      last = read().finally(() => { busy = false; });
    }
    return last;
  };
}

const sources = {
  cpu: realCpuTimes, ram: realMemorySystem.available, total: totalmem, disk: readSpace,
  activity, processes, cores: () => cpus().length,
};

export class ComputerMonitor {
  constructor(private readonly sessions: () => SessionRecord[], private readonly source = sources) {}

  private priorCpu?: { at: number; times: CpuTimes };
  private summary = cached(async () => {
    const at = Date.now(), prior = this.priorCpu;
    let cpu: number | null = null;
    try {
      const times = this.source.cpu();
      this.priorCpu = { at, times };
      if (prior && recent(at - prior.at)) {
        const total = times.total - prior.times.total, idle = times.idle - prior.times.idle;
        if (total > 0 && idle >= 0 && idle <= total) cpu = 100 * (1 - idle / total);
      }
    } catch {
      this.priorCpu = undefined;
    }
    const free = await this.source.ram().catch(() => null);
    const total = this.source.total();
    const ram = free !== null && free >= 0 && free <= total && total > 0 ? { total, used: total - free } : null;
    return { cpu, ram };
  });

  private disk?: { path: string; read: () => Promise<ComputerStats["disk"]> };
  private priorDetails?: { at: number; counters: Counters | null; table: Processes | null };
  private expanded = cached(async () => {
    const at = Date.now(), prior = this.priorDetails;
    const [counters, table] = await Promise.all([
      this.source.activity().catch(() => null),
      this.source.processes(this.sessions()).catch(() => null),
    ]);
    this.priorDetails = { at, counters, table };
    const seconds = prior && recent(at - prior.at) ? (at - prior.at) / 1000 : 0;
    const before = prior?.counters;
    const io = seconds && counters && before && counters.devices === before.devices && counters.read >= before.read && counters.write >= before.write
      ? { read: (counters.read - before.read) / seconds, write: (counters.write - before.write) / seconds } : null;
    const usage = table && threadUsage(table, prior?.table ?? undefined, seconds, this.source.cores());
    return { io, usage };
  });

  async sample(path: string, details: boolean, visible: (id: string) => boolean, waiting: () => string[]): Promise<ComputerStats> {
    if (this.disk?.path !== path) this.disk = { path, read: cached(async () => {
      const space = await this.source.disk(path).catch(() => null);
      return space && space.total > 0 && space.free >= 0 && space.free <= space.total ? space : null;
    }, 30_000) };
    const [summary, disk, extra] = await Promise.all([this.summary(), this.disk.read(), details && this.expanded()]);
    if (!extra) return { ...summary, disk };
    // Only the raw readings are cached. Check current access after all asynchronous work, before ranking.
    const busiest = extra.usage?.filter(t => visible(t.id))
      .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || b.ram - a.ram).slice(0, 5) ?? null;
    return { ...summary, disk, details: { io: extra.io, busiest, waiting: waiting().filter(visible) } };
  }
}

const recent = (ms: number) => ms > 0 && ms < 15_000;
