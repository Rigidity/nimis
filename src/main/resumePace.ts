// How fast work a restart cut off is picked up again. Resuming ten threads at once starts ten builds at
// once, which can bring down a computer that has just come back from exactly that. So one thread is
// resumed at a time, and the next once this one has had a moment and the computer is calm.
//
// After an unexpected stop, which may have been the work's own doing, the first is given longer. After a
// second within an hour nothing is resumed (see stoppedAgain): it would likely happen again.

import type { ResumeWait } from "@shared/types";
import type { Store } from "./db";
import { type MachineMonitor, SAMPLE_MS } from "./machine";

/** How long after one thread is resumed the next may be, if the computer has been calm since. */
export const RESUME_GAP_MS = 20_000;
/** The same for the second thread after an unexpected stop. */
export const CRASH_GAP_MS = 2 * 60_000;
/** How long a busy processor alone can hold up the next one: threads left to work may keep it busy all night. */
export const CPU_PATIENCE_MS = 10 * 60_000;

/** How close together two unexpected stops are for nothing to be resumed after the second. */
const STOPS_WITHIN_MS = 60 * 60_000;
const STOPS_KEY = "unexpectedStops";

/** Notes that Nimis had stopped unexpectedly. True if it had within the last hour as well. */
export function stoppedAgain(store: Pick<Store, "getValue" | "setSetting">, now: number): boolean {
  // One in the future is from before the clock was set back.
  const recent = (store.getValue<number[]>(STOPS_KEY) ?? []).filter((at) => at <= now && now - at < STOPS_WITHIN_MS);
  store.setSetting(STOPS_KEY, [...recent, now]);
  return recent.length > 0;
}

export class ResumePace {
  /** What the threads still to come are waiting for. */
  why: ResumeWait;
  private lastAt: number;
  private wakeUp: (() => void) | null = null;

  constructor(
    private readonly machine: Pick<MachineMonitor, "read" | "quietFor">,
    /** Whether Nimis had stopped unexpectedly, until the second thread is resumed. */
    private crashed: boolean,
    /** Called when `why` changes. */
    private readonly changed: () => void,
    private readonly gapMs = RESUME_GAP_MS,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.why = crashed ? "crash" : "turn";
    this.lastAt = clock();
  }

  /** A thread was resumed just now. */
  resumed(): void {
    this.lastAt = this.clock();
  }

  /** Waits until the next thread may be resumed, or `ready` says not to wait. It's asked again after wake(). */
  async next(ready: () => boolean): Promise<void> {
    while (!ready()) {
      await this.machine.read();
      const gap = this.crashed ? CRASH_GAP_MS : this.gapMs;
      const waited = this.clock() - this.lastAt;
      const calm = this.machine.quietFor(gap, waited < CPU_PATIENCE_MS);
      if (calm && waited >= gap) {
        this.crashed = false;
        this.say("turn");
        return;
      }
      this.say(this.crashed && waited < gap ? "crash" : calm ? "turn" : "busy");
      if (ready()) return;
      await this.sleep(waited < gap ? Math.min(gap - waited, SAMPLE_MS) : SAMPLE_MS);
    }
  }

  wake(): void {
    this.wakeUp?.();
  }

  private say(why: ResumeWait): void {
    if (why === this.why) return;
    this.why = why;
    this.changed();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
