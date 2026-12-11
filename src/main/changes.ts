import { existsSync } from "node:fs";
import type { BackendEvent, ChangeSection, ChangeTotals, ThreadChanges } from "@shared/types";
import type { Store } from "./db";
import { changesBase, countChanges, fileDiff, listChanges } from "./git";

/** How long after a tool call finishes (or a turn ends) a thread's changes are counted again; later calls push it back. */
export const COUNT_DELAY_MS = 1500;

/** Where a thread's changes are: its worktree, or the project folder it runs in. */
interface Checkout {
  cwd: string;
  repo: string;
  worktree: boolean;
}

function sameTotals(a: ChangeTotals | undefined, b: ChangeTotals): boolean {
  return !!a && a.added === b.added && a.removed === b.removed && a.files === b.files;
}

/**
 * Reads what threads have changed in their checkouts, and keeps the totals of worktree threads (lines
 * added and removed since their base) for the sidebar and the thread's header. Totals are counted when
 * asked for, after tool calls and turns (see `schedule`), and for every open worktree thread at start;
 * a change is pushed as a changes-updated event. Only reads: it never changes anything in a checkout.
 */
export class ChangeTracker {
  private totals = new Map<string, ChangeTotals>();
  private timers = new Map<string, NodeJS.Timeout>();
  /** Threads being counted now, and those to count again once that's done. */
  private counting = new Set<string>();
  private countAgain = new Set<string>();
  private stopped = false;

  constructor(
    private store: Pick<Store, "getThread" | "getProject" | "listThreads">,
    private emit: (event: BackendEvent) => void,
    private delayMs = COUNT_DELAY_MS,
  ) {}

  private checkout(threadId: string): Checkout | null {
    const thread = this.store.getThread(threadId);
    const project = thread && this.store.getProject(thread.projectId);
    if (!thread || !project) return null;
    if (thread.worktreePath) return existsSync(thread.worktreePath) ? { cwd: thread.worktreePath, repo: project.path, worktree: true } : null;
    // A worktree thread without its worktree (being set up, or removed) has nothing to show.
    if (thread.workspace === "local" && existsSync(thread.cwd)) return { cwd: thread.cwd, repo: project.path, worktree: false };
    return null;
  }

  private async base(checkout: Checkout) {
    return checkout.worktree ? changesBase(checkout.repo, checkout.cwd) : null;
  }

  async getChanges(threadId: string): Promise<ThreadChanges | null> {
    const checkout = this.checkout(threadId);
    if (!checkout) return null;
    const base = await this.base(checkout);
    const listed = await listChanges(checkout.cwd, base?.commit ?? null);
    if (checkout.worktree) this.record(threadId, listed.totals);
    return { base, ...listed };
  }

  async getFileDiff(threadId: string, section: ChangeSection, path: string): Promise<string> {
    const checkout = this.checkout(threadId);
    if (!checkout) throw new Error("This thread has no folder to look at.");
    const base = await this.base(checkout);
    // Only a file the listing has: the path comes from the UI, and an untracked file's diff reads it whole.
    const listed = await listChanges(checkout.cwd, base?.commit ?? null);
    const file = listed[section].find((f) => f.path === path);
    if (!file) throw new Error(`${path} has no ${section} changes any more.`);
    return fileDiff(checkout.cwd, base?.commit ?? null, section, file);
  }

  /** The totals counted so far, by thread id. */
  all(): Record<string, ChangeTotals> {
    return Object.fromEntries(this.totals);
  }

  /** Counts a worktree thread's changes again shortly, once whatever is changing its files has settled. */
  schedule(threadId: string): void {
    if (this.stopped) return;
    clearTimeout(this.timers.get(threadId));
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      void this.count(threadId);
    }, this.delayMs);
    timer.unref?.();
    this.timers.set(threadId, timer);
  }

  /** Counts a thread's changes now (after the count in progress, if there is one). */
  async count(threadId: string): Promise<void> {
    if (this.stopped) return;
    if (this.counting.has(threadId)) {
      this.countAgain.add(threadId);
      return;
    }
    this.counting.add(threadId);
    try {
      do {
        this.countAgain.delete(threadId);
        const checkout = this.checkout(threadId);
        if (!checkout?.worktree) {
          this.forget(threadId);
          return;
        }
        try {
          const base = await this.base(checkout);
          const totals = await countChanges(checkout.cwd, base?.commit ?? null);
          // Deleted (or its worktree removed) while this counted.
          if (this.checkout(threadId)?.cwd === checkout.cwd) this.record(threadId, totals);
        } catch {
          // A worktree mid-rebase, or removed while this ran: keep the last totals until the next count.
        }
      } while (this.countAgain.has(threadId) && !this.stopped);
    } finally {
      this.counting.delete(threadId);
    }
  }

  /** Counts every open worktree thread's changes, one at a time; for when nimis starts. */
  async countAll(): Promise<void> {
    for (const thread of this.store.listThreads()) {
      if (this.stopped) return;
      if (thread.worktreePath && thread.settledAt === null) await this.count(thread.id);
    }
  }

  private record(threadId: string, totals: ChangeTotals): void {
    if (this.stopped || sameTotals(this.totals.get(threadId), totals)) return;
    this.totals.set(threadId, totals);
    this.emit({ type: "changes-updated", threadId, totals });
  }

  /** Drops a thread's totals (deleted, or its worktree gone). */
  forget(threadId: string): void {
    clearTimeout(this.timers.get(threadId));
    this.timers.delete(threadId);
    if (this.totals.delete(threadId) && !this.stopped) this.emit({ type: "changes-updated", threadId, totals: null });
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
