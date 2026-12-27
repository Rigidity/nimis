// Estimates how much of each build slot's reservation is already in use.
// Only the scheduler needs this. A reading never changes a running command.

import { errorMessage } from "./errorMessage";
import type { CommandUse, MemorySystem } from "./machine";
import type { SessionProcesses } from "./sessionProcesses";

export class CommandMemory {
  private timer: ReturnType<typeof setInterval> | null = null;
  private looking: Promise<void> | null = null;
  private failed = false;
  used: readonly CommandUse[] = [];

  constructor(
    private readonly source: Pick<SessionProcesses, "commands">,
    private readonly memory: Pick<MemorySystem, "resident">,
    private readonly needed: () => boolean,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => {
      if (this.needed()) void this.look();
      else this.used = [];
    }, 2_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  look(): Promise<void> {
    return (this.looking ??= this.measure().finally(() => { this.looking = null; }));
  }

  private async measure(): Promise<void> {
    try {
      const commands = await this.source.commands();
      const sizes = commands.length ? await this.memory.resident() : new Map<number, number>();
      this.used = commands.map(({ threadId, rows }) => ({
        threadId,
        startedAt: Date.parse(`${rows[0].started} UTC`),
        bytes: rows.reduce((sum, row) => sum + (sizes.get(row.pid) ?? 0), 0),
      }));
      this.failed = false;
    } catch (err) {
      // If the tally is missing, reserve the full allowance for each run.
      this.used = [];
      if (!this.failed) console.warn(`[nimis] Couldn't check how much memory the threads' commands use: ${errorMessage(err)}`);
      this.failed = true;
    }
  }
}
