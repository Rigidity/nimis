import { randomUUID } from "node:crypto";
import { nextRun, nextRunOrError } from "@shared/schedule";
import { EFFORT_LEVELS, PERMISSION_MODES, type BackendEvent, type CreateThreadInput, type Schedule, type ScheduleInput, type Thread } from "@shared/types";
import type { Store } from "./db";

/** The longest delay setTimeout takes; a wait any longer is done in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** What the scheduler needs from the backend to run a schedule. */
export interface ScheduleHost {
  now(): number;
  getThread(id: string): Thread | undefined;
  /** Starts a new thread; throws if it can't (work is stopped at the usage limit, the project is gone…). */
  createThread(input: CreateThreadInput): Promise<Thread>;
  /** Sends a message to a thread as the user would; throws if it can't. */
  sendMessage(threadId: string, text: string): void;
  /** The texts of the messages waiting in a thread's queue. */
  queued(threadId: string): string[];
}

/** A schedule's thread was deleted: every run would fail the same way, so the schedule is paused. */
class ThreadGoneError extends Error {
  constructor() {
    super("Its thread was deleted, so the schedule was paused. Edit it to pick another thread (or to start a new one each time), then resume it.");
  }
}

/**
 * A schedule's next run after `now`, or null if it has none. Never `now` or earlier, whatever the
 * cron reading gives, so a mistake there can't make it run again and again.
 */
function safeNextRun(s: Schedule, now: number): number | null {
  try {
    const next = nextRun(s.when, now);
    return next !== null && next > now ? next : null;
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Keeps the schedules (see Schedule) and runs each when it comes due: as a new thread, or a message
 * to an existing one, made the same way the user would make it, so the usage stop and everything else
 * that guards those applies. One that came due while nimis was closed runs once at launch, however
 * many runs it missed; its next run is worked out from then.
 */
export class Scheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private store: Store,
    private emit: (event: BackendEvent) => void,
    private host: ScheduleHost,
    /** False leaves the timer off; tests call runDue() themselves. */
    private useTimer = true,
  ) {}

  list(): Schedule[] {
    return this.store.listSchedules();
  }

  /** Whether a schedule that isn't paused sends to this thread. */
  targets(threadId: string): boolean {
    return this.store.listSchedules().some((s) => s.threadId === threadId && !s.paused);
  }

  /** Throws unless the input makes a schedule that can run, and returns it tidied. */
  private check(input: ScheduleInput): ScheduleInput {
    if (!this.store.getProject(input.projectId)) throw new Error("Unknown project.");
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("A schedule needs a prompt to send.");
    if (input.threadId !== null) {
      const thread = this.host.getThread(input.threadId);
      if (!thread || thread.projectId !== input.projectId) throw new Error("That thread isn't in this project any more. Pick another, or start a new thread each time.");
    }
    if (input.workspace !== "worktree" && input.workspace !== "local") throw new Error(`"${input.workspace}" isn't a place a thread can run.`);
    if (!PERMISSION_MODES.some((m) => m.value === input.permissionMode)) throw new Error(`"${input.permissionMode}" isn't a permission mode.`);
    if (!EFFORT_LEVELS.some((e) => e.value === input.effort)) throw new Error(`"${input.effort}" isn't a reasoning effort.`);
    if (!input.model.trim()) throw new Error("Pick a model.");
    const when = input.when.kind === "cron" ? { kind: "cron" as const, cron: input.when.cron.trim() } : input.when;
    if (when.kind === "once" && !(typeof when.at === "number" && Number.isFinite(when.at))) throw new Error("Pick a time to run it.");
    const name = input.name.trim() || prompt.split("\n")[0].slice(0, 60);
    return { ...input, name, prompt, when, model: input.model.trim() };
  }

  /** When a schedule runs next from now; throws if it never will. */
  private nextFrom(input: ScheduleInput, now: number): number {
    const next = nextRunOrError(input.when, now);
    if ("error" in next) throw new Error(next.error);
    return next.at;
  }

  create(input: ScheduleInput): Schedule {
    const checked = this.check(input);
    const now = this.host.now();
    const schedule: Schedule = {
      id: randomUUID(),
      ...checked,
      paused: false,
      nextRunAt: this.nextFrom(checked, now),
      lastRunAt: null,
      lastThreadId: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  update(id: string, input: ScheduleInput): Schedule {
    const current = this.must(id);
    const checked = this.check(input);
    const now = this.host.now();
    // Checked even while paused, so it can't be saved never to run; a paused schedule stays paused,
    // and its next run is worked out again when it's resumed.
    const next = this.nextFrom(checked, now);
    const nextRunAt = current.paused ? null : next;
    const schedule: Schedule = { ...current, ...checked, nextRunAt, lastError: null, updatedAt: now };
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  setPaused(id: string, paused: boolean): Schedule {
    const current = this.must(id);
    if (current.paused === paused) return current;
    const now = this.host.now();
    // Resuming skips what it missed while paused: it next runs at its next time from now.
    const nextRunAt = paused ? null : this.nextFrom(current, now);
    const schedule: Schedule = { ...current, paused, nextRunAt, updatedAt: now };
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  delete(id: string): void {
    this.store.deleteSchedule(id);
    this.changed();
  }

  /** Runs a schedule now, leaving its next run as it was. Rejects with why it couldn't run. */
  async runNow(id: string): Promise<Thread> {
    return this.run(this.must(id));
  }

  /**
   * Runs every schedule that's due, once each, and moves it on to its next run. Then waits for the
   * next one. Never rejects: timers call it, and each run's failure is recorded on its schedule.
   */
  async runDue(): Promise<void> {
    if (this.stopped) return;
    let due: Schedule[];
    try {
      const now = this.host.now();
      due = this.store.listSchedules().filter((s) => !s.paused && s.nextRunAt !== null && s.nextRunAt <= now);
      // Moved on before running, so a run that's slow to start (or a timer firing again) doesn't run it twice.
      for (const s of due) this.store.saveSchedule({ ...s, nextRunAt: safeNextRun(s, now) });
      if (due.length) this.changed();
      else this.arm();
    } catch (err) {
      console.warn(`[nimis] Couldn't check schedules: ${errorMessage(err)}`);
      return;
    }
    await Promise.all(due.map((s) => this.run(s).catch(() => {})));
  }

  /**
   * Starts the schedule's thread or sends its prompt, and records how that went. A schedule whose
   * thread was deleted is paused, since every run would fail the same way.
   */
  private async run(s: Schedule): Promise<Thread> {
    const at = this.host.now();
    let thread: Thread;
    try {
      thread = await this.start(s);
    } catch (err) {
      const gone = err instanceof ThreadGoneError;
      this.record(s.id, { lastRunAt: at, lastError: errorMessage(err), ...(gone ? { paused: true, nextRunAt: null } : {}) });
      throw err;
    }
    this.record(s.id, { lastRunAt: at, lastThreadId: thread.id, lastError: null });
    return thread;
  }

  private async start(s: Schedule): Promise<Thread> {
    if (s.threadId === null) {
      return this.host.createThread({ projectId: s.projectId, prompt: s.prompt, workspace: s.workspace, model: s.model, permissionMode: s.permissionMode, effort: s.effort });
    }
    const thread = this.host.getThread(s.threadId);
    if (!thread) throw new ThreadGoneError();
    // While the thread is busy the prompt waits in its queue. A run that finds the last one's still
    // waiting is skipped, so a thread held at an approval overnight doesn't wake to a pile of copies.
    if (this.host.queued(thread.id).includes(s.prompt)) throw new Error("Skipped: the prompt from its last run is still waiting in the thread's queue.");
    this.host.sendMessage(thread.id, s.prompt);
    return thread;
  }

  /** Saves how a run went on the schedule as it is now (it may have been changed or deleted meanwhile). */
  private record(id: string, patch: Partial<Schedule>): void {
    const current = this.store.getSchedule(id);
    if (!current) return;
    this.store.saveSchedule({ ...current, ...patch });
    this.changed();
  }

  private must(id: string): Schedule {
    const s = this.store.getSchedule(id);
    if (!s) throw new Error("That schedule no longer exists.");
    return s;
  }

  /** Tells the UI, and sets the timer for the next run. Also after something else removed schedules (a project). */
  changed(): void {
    this.emit({ type: "schedules-changed", schedules: this.store.listSchedules() });
    this.arm();
  }

  /** Sets the timer for the soonest run, replacing the one set before. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.useTimer) return;
    let next = Infinity;
    for (const s of this.store.listSchedules()) if (!s.paused && s.nextRunAt !== null && s.nextRunAt < next) next = s.nextRunAt;
    if (next === Infinity) return;
    this.timer = setTimeout(() => void this.runDue(), Math.min(Math.max(0, next - this.host.now()), MAX_TIMER_MS));
    // A pending run shouldn't keep the process (the sandbox, a test run) alive.
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
