// The local ports a thread's commands are listening on (a dev server, Storybook), so the thread can
// offer to open them in its browser panel (see Thread.listeningPorts).
//
// While any session is running, every few seconds this looks at what each thread's session process
// runs (see SessionProcesses.threadProcesses), background commands included, and asks lsof which of
// those processes listen on TCP. A port goes away when its process stops or the session ends.
//
// Kept free of Electron and the backend, so it can be tested with a fake port lister.

import { execFile } from "node:child_process";
import { lsofMissing, procListeningPorts } from "./procFs";

/** How often the ports are looked at while a session runs. */
export const DEV_SERVER_POLL_MS = 3_000;

/** Which of the given processes listen on TCP, and on what ports. Tests pass a fake. */
export type PortLister = (pids: number[]) => Promise<Map<number, number[]>>;

/** What the watch needs of SessionProcesses: what each thread's sessions run (nothing, without a look, while none runs). */
export interface ThreadProcessSource {
  threadProcesses(): Promise<Map<string, number[]>>;
}

/** Addresses a browser on this machine reaches as localhost. A port bound only to a LAN address isn't. */
const LOCAL_HOSTS = new Set(["*", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"]);

/**
 * Parses `lsof -F pn` output: a `p<pid>` line, then an `n<host>:<port>` line for each socket of
 * that process (other fields, like `f<fd>`, are skipped).
 */
export function parseLsof(output: string): Map<number, number[]> {
  const ports = new Map<number, number[]>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || 0;
    if (!line.startsWith("n") || !pid) continue;
    const m = /^n(.+):(\d{1,5})$/.exec(line);
    if (!m || !LOCAL_HOSTS.has(m[1])) continue;
    const port = Number(m[2]);
    if (port < 1 || port > 65535) continue;
    const list = ports.get(pid) ?? [];
    if (!list.includes(port)) list.push(port);
    ports.set(pid, list);
  }
  return ports;
}

const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";

/** The TCP ports the processes listen on, from lsof. */
export const lsofPorts: PortLister = (pids) =>
  new Promise((resolve, reject) => {
    if (!pids.length) return resolve(new Map());
    execFile(
      LSOF,
      ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-F", "pn"],
      { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 4 * 1024 * 1024, timeout: 10_000 },
      // lsof exits 1 when any of the processes has no listening socket (or has exited), still listing the rest.
      // Linux without lsof: read /proc instead.
      (err, stdout) => {
        if (lsofMissing(err)) resolve(procListeningPorts(pids));
        else if (err && err.code !== 1) reject(err);
        else resolve(parseLsof(stdout));
      },
    );
  });

/** Keeps each thread's listening ports, telling `changed` about each thread whose ports changed. */
export class DevServerWatch {
  private ports = new Map<string, number[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling: Promise<void> | null = null;
  private warned = false;
  private stopped = false;

  constructor(
    private source: ThreadProcessSource,
    private listPorts: PortLister,
    private changed: (threadId: string) => void,
    private intervalMs = DEV_SERVER_POLL_MS,
  ) {}

  /** The thread's listening ports, lowest first, if any. */
  get(threadId: string): number[] | undefined {
    return this.ports.get(threadId);
  }

  /** Looks every `intervalMs`; with 0, only when poll is called. */
  start(): void {
    if (this.timer || !this.intervalMs) return;
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Stops looking; a look in progress reports nothing more. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Looks once (or waits for the look in progress). Cheap while nothing runs: no process table, no lsof. */
  poll(): Promise<void> {
    return (this.polling ??= this.pollOnce().finally(() => (this.polling = null)));
  }

  private async pollOnce(): Promise<void> {
    let next = new Map<string, number[]>();
    try {
      const byThread = await this.source.threadProcesses();
      const listening = byThread.size ? await this.listPorts([...new Set([...byThread.values()].flat())]) : new Map<number, number[]>();
      for (const [threadId, pids] of byThread) {
        const ports = [...new Set(pids.flatMap((pid) => listening.get(pid) ?? []))].sort((a, b) => a - b);
        if (ports.length) next.set(threadId, ports);
      }
      this.warned = false;
    } catch (err) {
      // Keep what was found last rather than flicker; say so once until a look works again.
      if (!this.warned) console.warn(`[nimis] Couldn't look for the threads' dev servers: ${errorText(err)}`);
      this.warned = true;
      next = this.ports;
    }
    if (this.stopped) return;
    const before = this.ports;
    this.ports = next;
    for (const threadId of new Set([...before.keys(), ...next.keys()])) {
      if (String(before.get(threadId)) === String(next.get(threadId))) continue;
      try {
        this.changed(threadId);
      } catch (err) {
        console.warn(`[nimis] Couldn't report thread ${threadId}'s dev servers: ${errorText(err)}`);
      }
    }
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
