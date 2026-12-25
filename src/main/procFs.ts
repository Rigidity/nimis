// Linux stand-ins for the lsof queries nimis makes, read from /proc, for systems without lsof.
// Like lsof run without root, they only see the current user's processes.
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { FileUser } from "./openFiles";

export const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";

/** Whether an lsof call failed because lsof isn't installed, on a system with /proc to use instead. */
export function lsofMissing(err: unknown): boolean {
  return process.platform === "linux" && (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Where each of the process's open file descriptors points, or none if it can't be read (gone, or another user's). */
function descriptorTargets(pid: number, proc: string): string[] {
  const dir = join(proc, String(pid), "fd");
  let fds: string[];
  try {
    fds = readdirSync(dir);
  } catch {
    return [];
  }
  const targets: string[] = [];
  for (const fd of fds) {
    try {
      targets.push(readlinkSync(join(dir, fd)));
    } catch {
      // Closed while listing.
    }
  }
  return targets;
}

/** The processes with `file` open, like `lsof -t -- file`. */
export function procOpeners(file: string, proc = "/proc"): number[] {
  const target = realpathSync(file);
  const pids: number[] = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    if (descriptorTargets(Number(name), proc).includes(target)) pids.push(Number(name));
  }
  return pids;
}

/** Loopback and wildcard addresses in /proc/net/tcp{,6}'s hex form: 127.0.0.1, 0.0.0.0, ::1 and ::. */
const LOCAL_ADDRESSES = new Set(["0100007F", "00000000", "00000000000000000000000001000000", "00000000000000000000000000000000"]);
const LISTEN = "0A";

/** The local listening sockets in a /proc/net/tcp-style table, as inode → port. */
export function parseProcNetTcp(table: string): Map<string, number> {
  const sockets = new Map<string, number>();
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== LISTEN) continue;
    const [address, port] = fields[1].split(":");
    if (!LOCAL_ADDRESSES.has(address)) continue;
    const number = parseInt(port, 16);
    if (number >= 1 && number <= 65535 && fields[9] !== "0") sockets.set(fields[9], number);
  }
  return sockets;
}

/** The local TCP ports each process listens on, like lsof's listing for `lsofPorts`. */
export function procListeningPorts(pids: number[], proc = "/proc"): Map<number, number[]> {
  const sockets = new Map<string, number>();
  for (const table of ["tcp", "tcp6"]) {
    try {
      for (const [inode, port] of parseProcNetTcp(readFileSync(join(proc, "net", table), "utf8"))) sockets.set(inode, port);
    } catch {
      // No IPv6, say.
    }
  }
  const ports = new Map<number, number[]>();
  for (const pid of pids) {
    const list: number[] = [];
    for (const target of descriptorTargets(pid, proc)) {
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      const port = inode && sockets.get(inode);
      if (port && !list.includes(port)) list.push(port);
    }
    if (list.length) ports.set(pid, list);
  }
  return ports;
}

/** What each process keeps to itself, in memory or swapped out, and whether it's suspended. Shared memory isn't counted, as each process sharing it would add it again. */
export function procMemory(proc = "/proc"): Map<number, { bytes: number; stopped: boolean }> {
  const uses = new Map<number, { bytes: number; stopped: boolean }>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(join(proc, name, "status"), "utf8");
      const kb = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
      uses.set(Number(name), { bytes: (kb("RssAnon") + kb("VmSwap")) * 1024, stopped: /^State:\s+[Tt]/m.test(status) });
    } catch {
      // Exited while listing.
    }
  }
  return uses;
}

/** Every process with what it has open, runs from and is working in, like `lsof` with no arguments. Deleted files keep their old path. */
export function procFileUsers(proc = "/proc"): FileUser[] {
  const rows = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      // "<pid> (<command>) <state> <ppid> …", where the command can hold spaces and parentheses.
      const stat = readFileSync(join(proc, name, "stat"), "utf8");
      const end = stat.lastIndexOf(")");
      const links = ["cwd", "exe"].flatMap((link) => {
        try {
          return [readlinkSync(join(proc, name, link))];
        } catch {
          return []; // Another user's, or a kernel thread's.
        }
      });
      const mapped = links.length ? readFileSync(join(proc, name, "maps"), "utf8").split("\n").flatMap((line) => /\s(\/.*)$/.exec(line)?.[1] ?? []) : [];
      const paths = [...links, ...descriptorTargets(pid, proc), ...new Set(mapped)].filter((p) => p.startsWith("/")).map((p) => p.replace(/ \(deleted\)$/, ""));
      rows.push({ pid, ppid: Number(stat.slice(end + 2).split(" ")[1]), command: stat.slice(stat.indexOf("(") + 1, end), paths });
    } catch {
      // Exited while listing.
    }
  }
  return rows;
}
