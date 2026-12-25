// A process table for tests of how nimis stops its sessions' processes (see src/main/sessionProcesses.ts).

import type { ProcessRow, ProcessSystem } from "../main/sessionProcesses";

/** `unkillable`: not even SIGKILL ends it (a process stuck in the kernel, or another user's). */
export type FakeRow = ProcessRow & { ignoresTerm?: boolean; unkillable?: boolean };

/**
 * A process table: signals end processes (SIGTERM only those that don't ignore it), and sleeping
 * moves its clock on without taking any time. `gate` holds every listing until it's opened.
 */
export class FakeProcesses implements ProcessSystem {
  rows = new Map<number, FakeRow>();
  signals: [number, NodeJS.Signals][] = [];
  /** The processes suspended now. */
  suspended = new Set<number>();
  listCalls = 0;
  self = 10;
  clock = 0;
  gate: Promise<void> | null = null;
  constructor(rows: FakeRow[]) {
    for (const row of rows) this.rows.set(row.pid, row);
  }
  async list(): Promise<ProcessRow[]> {
    this.listCalls++;
    if (this.gate) await this.gate;
    return [...this.rows.values()].map(({ ignoresTerm: _, unkillable: __, ...row }) => row);
  }
  signal(pid: number, signal: NodeJS.Signals): void {
    this.signals.push([pid, signal]);
    const row = this.rows.get(pid);
    if (signal === "SIGSTOP") this.suspended.add(pid);
    if (signal === "SIGCONT") this.suspended.delete(pid);
    if (row && !row.unkillable && (signal === "SIGKILL" || (signal === "SIGTERM" && !row.ignoresTerm))) this.rows.delete(pid);
  }
  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }
  now(): number {
    return this.clock;
  }
  /** The pids sent a signal, sorted. */
  signalled(signal: NodeJS.Signals): number[] {
    return this.signals.filter(([, s]) => s === signal).map(([pid]) => pid).sort((a, b) => a - b);
  }
  /** Holds listings until the returned function is called. */
  hold(): () => void {
    let open!: () => void;
    this.gate = new Promise((resolve) => (open = resolve));
    return () => {
      this.gate = null;
      open();
    };
  }
}

export const processRow = (pid: number, ppid: number, pgid: number, started: string, command = "x"): FakeRow => ({ pid, ppid, pgid, started, command });
