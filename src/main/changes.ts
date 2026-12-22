import { commitChanges, headCommit, readReview, reviewEntries, reviewHistory } from "./git";
import type { ReviewRequest } from "@shared/types";
import { existsSync } from "node:fs";
import { type BackendEvent, type ChangeSection, type ChangeTotals, sameTotals, type ThreadChanges, turnOf } from "@shared/types";
import type { Store } from "./db";
import { changesBase, checkoutRoot, countChanges, fileDiff, findChange, listChanges } from "./git";

/** How long after a tool call finishes (or a turn ends) a thread's changes are counted again; later calls push it back. */
export const COUNT_DELAY_MS = 1500;

/** Where a thread's changes are: its worktree, or the checkout its project folder is in. */
interface Checkout {
  /** The checkout's top folder, which git lists paths from. A project can be a subfolder of its repository. */
  cwd: string;
  repo: string;
  worktree: boolean;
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

  /** The worktree folder a worktree thread has, if it's there. */
  private worktree(threadId: string): string | null {
    const path = this.store.getThread(threadId)?.worktreePath;
    return path && existsSync(path) ? path : null;
  }

  /** A worktree thread's checkout, if its worktree is there. */
  private worktreeCheckout(threadId: string): Checkout | null {
    const thread = this.store.getThread(threadId);
    const project = thread && this.store.getProject(thread.projectId);
    const worktree = this.worktree(threadId);
    return project && worktree ? { cwd: worktree, repo: project.path, worktree: true } : null;
  }

  private async checkout(threadId: string): Promise<Checkout | null> {
    const worktree = this.worktreeCheckout(threadId);
    if (worktree) return worktree;
    const thread = this.store.getThread(threadId);
    // A worktree thread without its worktree (being set up, or removed) has nothing to show.
    if (!thread || thread.workspace !== "local" || !this.store.getProject(thread.projectId) || !existsSync(thread.cwd)) return null;
    return { cwd: await checkoutRoot(thread.cwd), repo: this.store.getProject(thread.projectId)!.path, worktree: false };
  }

  /** The folder the thread works in (its worktree, or its project's folder, which may not be a repository), or null if it's gone. */
  folder(threadId: string): string | null {
    const thread = this.store.getThread(threadId);
    if (!thread || !this.store.getProject(thread.projectId)) return null;
    return this.worktree(threadId) ?? (thread.workspace === "local" && existsSync(thread.cwd) ? thread.cwd : null);
  }

  private async base(checkout: Checkout) {
    return checkout.worktree ? changesBase(checkout.repo, checkout.cwd) : null;
  }

  async getChanges(threadId: string): Promise<ThreadChanges | null> {
    const checkout = await this.checkout(threadId);
    if (!checkout) return null;
    const base = await this.base(checkout);
    const listed = await listChanges(checkout.cwd, base?.commit ?? null);
    // Unless it was deleted (or its worktree removed) while this read it.
    if (checkout.worktree && this.worktree(threadId) === checkout.cwd) this.record(threadId, listed.totals);
    return { base, ...listed };
  }

  async getFileDiff(threadId: string, section: ChangeSection, path: string, untracked: boolean): Promise<string> {
    const checkout = await this.checkout(threadId);
    if (!checkout) throw new Error("This thread has no folder to look at.");
    const base = (await this.base(checkout))?.commit ?? null;
    // Only a file the listing has: the path comes from the UI, and an untracked file's diff reads it whole.
    const file = await findChange(checkout.cwd, base, section, path, untracked);
    if (!file) throw new Error(`${path} has no ${section} changes any more.`);
    return fileDiff(checkout.cwd, base, section, file);
  }

  async history(id: string) {
    const checkout = await this.checkout(id);
    return this.checkoutHistory(checkout);
  }

  private async checkoutHistory(checkout: Checkout | null) {
    const base = checkout && (await this.base(checkout));
    return checkout && base ? reviewHistory(checkout.cwd, base.commit) : [];
  }

  async commitList(id: string, source: string) {
    const checkout = await this.checkout(id);
    if (!checkout || !(await this.checkoutHistory(checkout)).some((c) => c.sha === source)) throw Error("Commit no longer on this branch.");
    return { revision: source, files: await commitChanges(checkout.cwd, source) };
  }

  // Requests from one viewport share the same validation. Drop the listing as soon
  // as it resolves so a later refresh cannot authorize an obsolete working path.
  private listings = new Map<string, ReturnType<ChangeTracker["reviewListing"]>>();

  private async reviewListing(id: string, source: string) {
    const checkout = await this.checkout(id);
    if (!checkout) throw Error("Thread folder unavailable.");
    const { cwd } = checkout;
    if (source !== "committed" && source !== "uncommitted") {
      if (!(await this.checkoutHistory(checkout)).some((c) => c.sha === source)) throw Error("Commit no longer on this branch.");
      return { cwd, files: await reviewEntries(cwd, source + "^", source) };
    }
    const head = await headCommit(cwd);
    if (!head) throw Error("Branch changed. Refresh changes.");
    if (source === "uncommitted") return { cwd, files: await reviewEntries(cwd, head) };
    const base = await this.base(checkout);
    if (!base) throw Error("No base to compare.");
    return { cwd, files: await reviewEntries(cwd, base.commit, head) };
  }

  /** `turnEntries` lists a turn's files, for a request about one. */
  async prepareRead(id: string, { source, path, untracked }: ReviewRequest, turnEntries: (seq: number) => ReturnType<ChangeTracker["reviewListing"]>) {
    const key = JSON.stringify([id, source]);
    let listing = this.listings.get(key);
    if (!listing) {
      const turn = turnOf(source);
      listing = (turn === null ? this.reviewListing(id, source) : turnEntries(turn)).finally(() => this.listings.delete(key));
      this.listings.set(key, listing);
    }
    const { cwd, files } = await listing;
    const file = files.find((f) => f.path === path && !!f.untracked === !!untracked);
    if (!file) throw Error("File no longer in changes.");
    return () => readReview(cwd, file);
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
        // Only worktree threads have totals (a project-folder thread's checkout isn't just its own).
        const checkout = this.worktreeCheckout(threadId);
        if (!checkout) {
          this.forget(threadId);
          return;
        }
        try {
          const totals = await countChanges(checkout.cwd, (await this.base(checkout))?.commit ?? null);
          // Deleted (or its worktree removed) while this counted.
          if (this.worktree(threadId) === checkout.cwd) this.record(threadId, totals);
        } catch {
          // A worktree mid-rebase, or removed while this ran: keep the last totals until the next count.
        }
      } while (this.countAgain.has(threadId) && !this.stopped);
    } finally {
      this.counting.delete(threadId);
    }
  }

  /** Resolves once no count is waiting to start or running; for tests. */
  async idle(): Promise<void> {
    while (this.timers.size || this.counting.size) await new Promise((r) => setTimeout(r, 10));
  }

  /** Counts every worktree thread's changes (settled ones too, which show them as well), one at a time; for when nimis starts. */
  async countAll(): Promise<void> {
    for (const thread of this.store.listThreads(undefined, true)) {
      if (this.stopped) return;
      if (thread.worktreePath) await this.count(thread.id);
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
