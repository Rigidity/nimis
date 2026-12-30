// How fast work a restart cut off is picked up again. Resuming ten threads at once starts ten builds at
// once, which can bring down a computer that has just come back from exactly that. So one thread is
// resumed at a time, pausing while memory is short.
//
// After an unexpected stop, which may have been the work's own doing, the first is given longer. After a
// second within an hour nothing is resumed (see stoppedAgain): it would likely happen again.

import type { ResumeWait } from "@shared/types";
import type { Store } from "./db";
import { EASE_MS, type MemorySystem, SAMPLE_MS } from "./machine";

/** How long after one thread is resumed the next may be, if memory pressure stays normal. */
export const RESUME_GAP_MS = 3_000;
/** The same for the second thread after an unexpected stop. */
export const CRASH_GAP_MS = 2 * 60_000;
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
  why: ResumeWait = "turn";
  private nextAt: number | null = null;
  private lowUntil = -Infinity;
  private wakeUp: (() => void) | null = null;

  constructor(
    private readonly memory: Pick<MemorySystem, "pressure">,
    /** Whether Nimis had stopped unexpectedly, until the second thread is resumed. */
    private crashed: boolean,
    /** Called when `why` changes. */
    private readonly changed: () => void,
    private readonly gapMs = RESUME_GAP_MS,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  /** A thread was resumed just now. */
  resumed(): void {
    this.nextAt = this.clock() + (this.crashed ? CRASH_GAP_MS : this.gapMs);
    if (this.crashed) this.say("crash");
  }

  /** Waits until the next thread may be resumed, or `ready` says not to wait. It's asked again after wake(). */
  async next(ready: () => boolean): Promise<void> {
    while (!ready()) {
      // Read pressure independently. A failed free-byte count mustn't hide a critical reading.
      const level = await this.memory.pressure().catch(() => null);
      const now = this.clock();
      const crashWait = this.crashed && this.nextAt !== null;
      // Keep a recent warning through missed readings, but never wait forever on a broken sensor.
      if (level === "normal") this.lowUntil = -Infinity;
      else if (level !== null) {
        this.lowUntil = now + EASE_MS;
        if (crashWait) this.nextAt = now + CRASH_GAP_MS;
      }
      const low = now < this.lowUntil;
      const remaining = (this.nextAt ?? now) - now;
      if (!low && remaining <= 0) {
        if (crashWait) this.crashed = false;
        this.say("turn");
        return;
      }
      this.say(low ? "busy" : crashWait ? "crash" : "turn");
      if (ready()) return;
      await this.sleep(Math.min(remaining > 0 ? remaining : this.gapMs, SAMPLE_MS));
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
