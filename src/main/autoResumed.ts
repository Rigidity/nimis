// Remembers which threads Nimis resumed by itself after a restart and are still on that resumed turn,
// so a turn that brings Nimis down each time it's resumed isn't resumed again and again.

import type { StoredEvent, ThreadEvent } from "@shared/types";
import type { Store } from "./db";

const AUTO_RESUMED_KEY = "autoResumed";

/**
 * How many of the backend's sweeps (one a minute) a resumed turn has to work through before it no
 * longer counts as one that could have brought Nimis down. Sweeps rather than time on the clock, so
 * a night asleep doesn't count as work.
 */
export const WORKED_SWEEPS = 10;

/** Whether the event came from the session or the setup script, not from the user or Nimis. */
function isOutput(event: ThreadEvent): boolean {
  return event.kind === "reply" || event.kind === "tool-results" || (event.kind === "setup" && event.stream !== "info");
}

/**
 * Threads resumed automatically whose resumed turn hasn't ended, and threads set up again
 * automatically whose setup hasn't ended (once set up, their first turn counts as the resumed one,
 * with its own time to work).
 * A clean quit clears them, so one still stored at the next start means Nimis went down during that
 * turn, and it isn't resumed again. One that has worked for a while is taken out early: it isn't what
 * would bring Nimis down, so it may be resumed after the next crash too.
 */
export class AutoResumed {
  /** The threads that were still listed when Nimis started. */
  readonly before: ReadonlySet<string>;
  /** The sweeps each thread has been through since its first output; null before any. */
  private sweeps = new Map<string, number | null>();

  constructor(private store: Store) {
    this.before = new Set(store.getValue<string[]>(AUTO_RESUMED_KEY) ?? []);
    this.save();
  }

  add(threadId: string): void {
    this.sweeps.set(threadId, null);
    this.save();
  }

  /** The thread's resumed turn has ended, or has worked long enough: a later start may resume it again. */
  delete(threadId: string): void {
    if (this.sweeps.delete(threadId)) this.save();
  }

  clear(): void {
    this.sweeps.clear();
    this.save();
  }

  /** Takes in an event of any thread: a session that never answers doesn't count as working. */
  noticed({ threadId, event }: StoredEvent): void {
    if (this.sweeps.get(threadId) === null && isOutput(event)) this.sweeps.set(threadId, 0);
  }

  /** The backend's regular sweep: another minute worked by every thread that has given output. */
  swept(): void {
    for (const [threadId, sweeps] of this.sweeps) {
      if (sweeps === null) continue;
      if (sweeps + 1 >= WORKED_SWEEPS) this.delete(threadId);
      else this.sweeps.set(threadId, sweeps + 1);
    }
  }

  private save(): void {
    this.store.setSetting(AUTO_RESUMED_KEY, [...this.sweeps.keys()]);
  }
}
