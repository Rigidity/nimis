// Ends sessions left idle, whose agent processes only take up memory (Claude Code's about 50 MB, more
// after a long conversation). The thread's next message resumes the conversation in a new session, as
// it does after Nimis restarts.
//
// Only when nothing would be lost: anything that could still be running or due in a session, or that
// can't be told, keeps it open.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentRunner } from "./runner";

/** How long a session must have been idle. */
export const IDLE_CLOSE_MS = 30 * 60_000;
const CHECK_MS = 5 * 60_000;

export interface IdleSessionsHost {
  /** The sessions open now, by thread. */
  sessions(): Iterable<[string, AgentRunner]>;
  /** Whether anything Nimis knows of needs the session. */
  needed(threadId: string): boolean;
  /** Whether a shell may be running in the session, which could be a command nothing reported. */
  mayRunShell(threadId: string): Promise<boolean>;
  close(threadId: string): Promise<void>;
}

/**
 * Whether Claude Code has jobs saved for the folder (CronCreate's `durable`), which run only while a session
 * is open there and which it doesn't report with the session's own. It keeps them at the project's root, so
 * every folder above counts too. True when the file can't be read.
 */
export function hasSavedJobs(folder: string): boolean {
  for (let dir = folder; ; dir = dirname(dir)) {
    try {
      const { tasks } = JSON.parse(readFileSync(join(dir, ".claude", "scheduled_tasks.json"), "utf8")) as { tasks?: unknown };
      if (!Array.isArray(tasks) || tasks.length) return true;
    } catch (err) {
      if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

export class IdleSessions {
  /** When each session was last used, by performance.now(), which setting the clock doesn't change. */
  private usedAt = new WeakMap<AgentRunner, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;

  constructor(private host: IdleSessionsHost, private idleMs = IDLE_CLOSE_MS) {}

  start(): void {
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The session was sent something, or reported something. */
  used(runner: AgentRunner | undefined): void {
    if (runner) this.usedAt.set(runner, performance.now());
  }

  /** Closes the sessions that have been idle long enough. Never rejects. */
  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const [threadId, runner] of [...this.host.sessions()]) {
        try {
          if (!this.closable(threadId, runner) || await this.host.mayRunShell(threadId)) continue;
          // It can have been used, ended or replaced during that look.
          if (new Map(this.host.sessions()).get(threadId) === runner && this.closable(threadId, runner)) await this.host.close(threadId);
        } catch (err) {
          console.warn(`[nimis] Couldn't close thread ${threadId}'s idle session: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.checking = false;
    }
  }

  private closable(threadId: string, runner: AgentRunner): boolean {
    const used = this.usedAt.get(runner);
    return used !== undefined && performance.now() - used >= this.idleMs && runner.canClose === true && !this.host.needed(threadId);
  }
}
