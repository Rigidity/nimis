// A process table for tests of how nimis stops its sessions' processes (see src/main/sessionProcesses.ts).

import type { ProcessRow, ProcessSystem } from "../main/sessionProcesses";

export type FakeRow = ProcessRow & { ignoresTerm?: boolean };

/** A process table: signals end processes (SIGTERM only those that don't ignore it), and sleeping takes no time. */
export class FakeProcesses implements ProcessSystem {
  rows = new Map<number, FakeRow>();
  signals: [number, NodeJS.Signals][] = [];
  listCalls = 0;
  self = 10;
  constructor(rows: FakeRow[]) {
    for (const row of rows) this.rows.set(row.pid, row);
  }
  async list(): Promise<ProcessRow[]> {
    this.listCalls++;
    return [...this.rows.values()].map(({ ignoresTerm: _, ...row }) => row);
  }
  signal(pid: number, signal: NodeJS.Signals): void {
    this.signals.push([pid, signal]);
    const row = this.rows.get(pid);
    if (row && (signal === "SIGKILL" || (signal === "SIGTERM" && !row.ignoresTerm))) this.rows.delete(pid);
  }
  async sleep(): Promise<void> {}
  signalled(signal: NodeJS.Signals): number[] {
    return this.signals.filter(([, s]) => s === signal).map(([pid]) => pid).sort((a, b) => a - b);
  }
}

export const processRow = (pid: number, ppid: number, pgid: number, started: string, command = "x"): FakeRow => ({ pid, ppid, pgid, started, command });
