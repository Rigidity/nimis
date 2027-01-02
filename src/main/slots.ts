// Slots for heavy builds and tests, so threads on one machine take turns rather than all compiling
// at once. A thread asks for one with the request_slot tool before a heavy command, and nimis frees it when
// that command ends (see slotRuns.ts); nimis never runs the command itself. Opt-in: off until
// Settings.buildSlots is set. While memory is short, fewer are given out than the user allows (see
// MachineMonitor.room).
//
// A thread that isn't given one soon carries on with other work. It keeps its place in line, but only
// a thread whose call is waiting gets a slot, so none sits idle: the others are skipped until they ask.
//
// Held and waiting slots live only in memory. They belong to a thread's turn: nimis frees them when
// the turn or the session ends (the place of a turn that was stopped, or ended for a queued message, is
// kept, for what follows), and a restart (which ends every session) starts with none, so there's nothing
// to reconcile and nothing nimis could start twice.

import { randomUUID } from "node:crypto";

/** Added to the note that resumes a turn a restart cut off, while slots are on: the slots it held are gone. */
export const SLOTS_RESUME_NOTE =
  "Build slots don't survive a restart, so any slot you held was freed. Request one again with request_slot before rerunning a heavy build or test.";

/** How long a request waits before it outranks all automatic boosts. */
export const SLOT_AGING_MS = 10 * 60_000;

/** How long a call that shouldn't hold its thread up waits for a slot (see Waiter.brief). */
export const SLOT_WAIT_MS = 30_000;

/** How soon after its last slot a thread must ask again to go ahead of the line. */
export const SLOT_RETURN_MS = 10 * 60_000;

/** Tells an agent that its slot was freed. */
export const slotFreedNote = (slotId: string) =>
  `Build slot ${slotId} was freed because its run ended. Request another with request_slot before the next heavy build or test.`;

export interface SlotAsk {
  /** What it's for, as the agent put it ("npm test", say). */
  label: string;
  /** A resource only one holder may use at a time ("ios-simulator", "port 5173"), or null. */
  resource: string | null;
  /** Whether a thread the user drives directly asked; these go first (see SLOT_AGING_MS). */
  interactive: boolean;
  /** The sub-agent that asks, if not the main agent. */
  agent?: string;
}

interface Entry extends SlotAsk {
  id: string;
  threadId: string;
}

interface Held extends Entry {
  grantedAt: number;
  /** Whether it was granted ahead of the line (see Waiter.returning). */
  returned: boolean;
}

interface Waiter extends Entry {
  paused?: boolean;
  requestedAt: number;
  /** Sequence number when moved to the front (see prioritize), or null. */
  prioritizedAt: number | null;
  /** Whether it goes ahead of the line, following on from the thread's last run (see mayReturn). */
  returning: boolean;
  /** Ends the call that waits for it: whether the thread got it, or why it never will. Null while none does. */
  answer: ((result: boolean | Error) => void) | null;
  /**
   * Whether the next call waits only SLOT_WAIT_MS: the first does, since the thread may have other work,
   * and so does the first after a message, which its agent may not have read yet.
   */
  brief: boolean;
}

export interface SlotAnswer {
  slotId: string;
  /** Whether the thread holds it now. If not, it keeps its place in line. */
  granted: boolean;
}

export interface HeldSlot {
  slotId: string;
  threadId: string;
  label: string;
  resource?: string;
  interactive: boolean;
  heldSince: string;
}

export interface WaitingSlot {
  slotId: string;
  threadId: string;
  label: string;
  resource?: string;
  interactive: boolean;
  prioritized?: true;
  paused?: boolean;
  priority?: string;
  waitingSince: string;
  /** Its place among the waiting, from 1. */
  position: number;
  /** Why it hasn't started. */
  reason: string;
}

export interface SlotState {
  limit: number | null;
  held: HeldSlot[];
  waiting: WaitingSlot[];
}

const ranks = { "Manual order": 0, "Waited 10 min": 1, "Project boost": 2, "One-time return": 3, Interactive: 4, "Arrival order": 5 };

export class SlotQueue {
  draining = false;
  private sequence = 0;
  private boosts = new Map<string, number>();

  boostUntil(project: string): number | undefined {
    const until = this.boosts.get(project);
    if (until && until > this.now()) return until;
    this.boosts.delete(project);
  }

  boost(project: string, enabled: boolean) {
    if (enabled) this.boosts.set(project, this.now() + 15 * 60_000);
    else this.boosts.delete(project);
    this.pump();
  }

  pause(id: string, paused: boolean) {
    const waiter = this.waiting.find(w => w.id === id);
    if (!waiter) throw new Error("Request no longer waiting.");
    waiter.paused = paused;
    this.pump();
  }

  /** Fix the prefix the user arranged. Leave later requests free to age normally. */
  move(id: string, target: string, visible: (threadId: string) => boolean = () => true) {
    const order = this.ordered().map(({ w }) => w).filter(w => visible(w.threadId));
    const from = order.findIndex(w => w.id === id);
    const to = order.findIndex(w => w.id === target);
    if (from < 0 || to < 0) throw new Error("Queue changed. Try again.");
    order.splice(to, 0, ...order.splice(from, 1));
    for (let i = Math.max(from, to); i >= 0; i--) order[i].prioritizedAt = ++this.sequence;
    this.pump();
  }

  private held = new Map<string, Held>();
  private waiting: Waiter[] = [];
  /** Each thread's last slot given back, and until when it may ask again to go ahead of the line. */
  private freed = new Map<string, { slotId: string; returnBy: number }>();

  /**
   * `limit` is read each time: the user can change it while requests wait. Null turns slots off.
   * `room` says whether there's memory for another run, given which threads hold slots and since when.
   * Whoever passes it calls pump() when that changes.
   */
  constructor(
    private readonly limit: () => number | null,
    private readonly now: () => number = Date.now,
    private readonly room: (holders: { threadId: string; grantedAt: number }[]) => boolean = () => true,
    private readonly projectOf: (thread: string) => string = () => "",
  ) {}

  /**
   * Asks for a slot, at the thread's old place if it asked before. Resolves once the thread holds it.
   * It resolves without it, the thread keeping its place, when `signal` aborts, at `interrupt`, or after
   * SLOT_WAIT_MS if the call is to be brief. Rejects when slots are off, when the thread already holds
   * one or has a call waiting, or when the request is withdrawn.
   */
  request(threadId: string, ask: SlotAsk, signal?: AbortSignal): Promise<SlotAnswer> {
    if (this.limit() === null) return Promise.reject(new Error("Build slots are off. The user can turn them on in Settings → Limits and approvals; until then, run the command without one."));
    if (signal?.aborted) return Promise.reject(new Error("Slot request withdrawn."));
    const place = this.waiting.find((w) => w.threadId === threadId);
    const held = [...this.held.values()].find((e) => e.threadId === threadId);
    if (held) return Promise.reject(new Error(`This thread already holds slot ${held.id} (${held.label}). Use it, or release it with release_slot first.`));
    if (place?.answer) return Promise.reject(new Error(`Another call in this thread, perhaps a sub-agent's, already waits for slot ${place.id} (${place.label}). Let it finish first.`));
    const waiter: Waiter = place ?? { ...ask, id: randomUUID().slice(0, 8), threadId, requestedAt: this.now(), prioritizedAt: null, returning: this.mayReturn(threadId), answer: null, brief: true };
    if (place) Object.assign(place, ask);
    else this.waiting.push(waiter);
    return new Promise((resolve, reject) => {
      const giveUp = () => waiter.answer?.(false);
      const timer = waiter.brief ? setTimeout(giveUp, SLOT_WAIT_MS) : undefined;
      waiter.brief = false;
      timer?.unref();
      signal?.addEventListener("abort", giveUp, { once: true });
      waiter.answer = (result) => {
        waiter.answer = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        if (result instanceof Error) reject(result);
        else resolve({ slotId: waiter.id, granted: result });
      };
      this.pump();
    });
  }

  /** Ends the thread's waiting call, if any, and keeps its next one brief, so its agent can read a message. It keeps its place. */
  interrupt(threadId: string): void {
    const waiter = this.waiting.find((w) => w.threadId === threadId);
    if (!waiter) return;
    waiter.answer?.(false);
    waiter.brief = true;
  }

  /** Gives back the thread's slot, or withdraws its waiting request. False if it has no such slot. */
  release(threadId: string, slotId: string): boolean {
    const held = this.held.get(slotId);
    const entry = held ?? this.waiting.find((w) => w.id === slotId);
    if (!entry || entry.threadId !== threadId) return false;
    if (held) this.freed.set(threadId, { slotId, returnBy: held.returned ? 0 : this.now() + SLOT_RETURN_MS });
    return this.drop(slotId);
  }

  /** Whether it's the last slot the thread gave back, itself or as its run ended. */
  wasFreed(threadId: string, slotId: string): boolean {
    return this.freed.get(threadId)?.slotId === slotId;
  }

  /**
   * Whether a request the thread makes now goes ahead of the line, having given back a slot within
   * SLOT_RETURN_MS: a build that failed can be fixed and run again without a second long wait. Only once
   * for each slot it gets in its ordinary turn, so threads can't pass slots between them ahead of the rest.
   */
  private mayReturn(threadId: string): boolean {
    return this.now() <= (this.freed.get(threadId)?.returnBy ?? -1);
  }

  /** Frees everything the thread holds or waits for: its session ended. */
  releaseThread(threadId: string): void {
    this.withdrawWaiting(threadId);
    this.releaseHeld(threadId);
  }

  /** Frees the slot the thread holds, if any: its work is done. */
  releaseHeld(threadId: string): void {
    for (const e of [...this.held.values()]) if (e.threadId === threadId) this.drop(e.id);
  }

  /** Whether the thread holds a slot or has a call waiting for one. */
  has(threadId: string): boolean {
    return [...this.held.values(), ...this.waiting.filter((w) => w.answer)].some((e) => e.threadId === threadId);
  }

  /** The sub-agent whose call waits for a slot, if it isn't the main agent's. */
  asker(threadId: string): string | undefined {
    return this.waiting.find((w) => w.threadId === threadId && w.answer)?.agent;
  }

  /** Withdraws the thread's waiting request, if any: its turn ended, so it has nothing to run. */
  withdrawWaiting(threadId: string): void {
    for (const w of [...this.waiting]) if (w.threadId === threadId) this.drop(w.id, new Error("The thread's turn ended before it got a slot."));
  }

  /** Moves a waiting request to the front, ahead of any moved before. False if it isn't waiting. */
  prioritize(slotId: string): boolean {
    const waiter = this.waiting.find((w) => w.id === slotId);
    if (!waiter) return false;
    waiter.prioritizedAt = ++this.sequence;
    this.pump();
    return true;
  }

  /** Grants what the new limit allows, after the user changes it. */
  limitChanged(): void {
    if (this.limit() === null) {
      this.draining = false;
      this.boosts.clear();
      for (const w of [...this.waiting]) this.drop(w.id, new Error("Build slots were turned off. Run the command without one."));
      return;
    }
    this.pump();
  }

  /** Who holds slots and who waits, in the order they'll be granted, with why each waits. */
  state(describeHolder: (id: string) => string = id => " by thread " + id, showCounts = true): SlotState {
    const limit = this.limit();
    const busy = this.resourceHolders();
    const short = limit !== null && this.held.size < limit && !this.hasRoom();
    return {
      limit,
      held: [...this.held.values()].map((e) => ({
        slotId: e.id,
        threadId: e.threadId,
        label: e.label,
        ...(e.resource ? { resource: e.resource } : {}),
        interactive: e.interactive,
        heldSince: new Date(e.grantedAt).toISOString(),
      })),
      waiting: this.ordered().map(({ w, priority }, i) => {
        const holder = w.resource ? busy.get(w.resource) : undefined;
        const why = holder !== undefined
          ? `"${w.resource}" is in use${describeHolder(holder)}`
          : short
            ? "waiting for memory"
            : limit === null || this.held.size < limit ? ""
            : !showCounts ? "waiting for capacity"
            : `${this.held.size} of ${limit} slot${limit === 1 ? "" : "s"} in use`;
        return {
          slotId: w.id,
          threadId: w.threadId,
          label: w.label,
          ...(w.resource ? { resource: w.resource } : {}),
          interactive: w.interactive,
          ...(w.prioritizedAt !== null ? { prioritized: true as const } : {}),
          ...(w.paused && { paused: true }),
          priority,
          waitingSince: new Date(w.requestedAt).toISOString(),
          position: i + 1,
          reason: [w.paused && "Paused", this.draining && "Draining", why, !w.answer && "skipped until the thread asks again"].filter(Boolean).join("; "),
        };
      }),
    };
  }

  private priority(w: Waiter): keyof typeof ranks {
    if (w.prioritizedAt !== null) return "Manual order";
    if (this.now() - w.requestedAt >= SLOT_AGING_MS) return "Waited 10 min";
    if (this.boosts.size && this.boostUntil(this.projectOf(w.threadId))) return "Project boost";
    if (w.returning) return "One-time return";
    if (w.interactive) return "Interactive";
    return "Arrival order";
  }

  private ordered() {
    return this.waiting.map(w => ({ w, priority: this.priority(w) }))
      .sort((a, b) => ranks[a.priority] - ranks[b.priority] || (b.w.prioritizedAt ?? 0) - (a.w.prioritizedAt ?? 0) || a.w.requestedAt - b.w.requestedAt);
  }

  private hasRoom(): boolean {
    return this.room([...this.held.values()]);
  }

  /** Grants slots in order while there's room. One waiting on a busy resource lets the next go. */
  pump(): void {
    const limit = this.limit();
    if (limit === null || this.draining) return;
    const busy = this.resourceHolders();
    for (const { w } of this.ordered()) {
      if (this.held.size >= limit) return;
      if (w.paused || !w.answer || (w.resource && busy.has(w.resource))) continue;
      if (!this.hasRoom()) return;
      this.waiting.splice(this.waiting.indexOf(w), 1);
      const { answer, brief: _brief, requestedAt: _requested, prioritizedAt: _prioritized, returning, ...entry } = w;
      this.held.set(w.id, { ...entry, grantedAt: this.now(), returned: returning });
      const freed = this.freed.get(w.threadId);
      if (freed) freed.returnBy = 0;
      if (w.resource) busy.set(w.resource, w.threadId);
      answer(true);
    }
  }

  /** The thread holding each exclusive resource in use. */
  private resourceHolders(): Map<string, string> {
    return new Map([...this.held.values()].flatMap((e) => (e.resource ? [[e.resource, e.threadId] as const] : [])));
  }

  /** Removes a slot, held or waiting (refusing a waiter with `error`), and grants what that frees. */
  private drop(slotId: string, error = new Error("Slot request withdrawn.")): boolean {
    if (this.held.delete(slotId)) {
      this.pump();
      return true;
    }
    const i = this.waiting.findIndex((w) => w.id === slotId);
    if (i < 0) return false;
    const [waiter] = this.waiting.splice(i, 1);
    waiter.answer?.(error);
    this.pump();
    return true;
  }
}
