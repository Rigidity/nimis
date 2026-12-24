// Slots for heavy builds and tests, so threads on one machine take turns rather than all compiling
// at once. A thread asks for one with the request_slot tool before a heavy command and gives it back
// with release_slot; nimis never runs the command itself. Opt-in: off until Settings.buildSlots is set.
//
// A thread that has to wait keeps its place and carries on. When its turn comes, a call still waiting
// gets the slot; otherwise the thread is offered it, for SLOT_OFFER_MS, and takes it by asking again.
// One that doesn't is passed over, so no slot sits idle, until it asks again.
//
// Held and waiting slots live only in memory. They belong to a thread's turn: nimis frees them when
// the turn or the session ends (a stopped turn's place is kept, for the instructions that follow), and
// a restart (which ends every session) starts with none, so there's nothing to reconcile and nothing
// nimis could start twice.

import { randomUUID } from "node:crypto";

/** Added to the note that resumes a turn a restart cut off, while slots are on: the slots it held are gone. */
export const SLOTS_RESUME_NOTE =
  "Build slots don't survive a restart, so any slot you held was freed. Request one again with request_slot before rerunning a heavy build or test.";

/** How long a request from a background thread waits before it ranks with interactive ones. */
export const SLOT_AGING_MS = 10 * 60_000;

/** How long a thread's first request waits for an answer before the thread carries on without one. */
export const SLOT_WAIT_MS = 30_000;

/** How long a slot is kept for a thread to take once it's told it's ready. */
export const SLOT_OFFER_MS = 2 * 60_000;

export interface SlotAsk {
  /** What it's for, as the agent put it ("npm test", say). */
  label: string;
  /** A resource only one holder may use at a time ("ios-simulator", "port 5173"), or null. */
  resource: string | null;
  /** Whether a thread the user drives directly asked; these go first (see SLOT_AGING_MS). */
  interactive: boolean;
}

interface Entry extends SlotAsk {
  id: string;
  threadId: string;
  requestedAt: number;
  /** When it was moved to the front (see prioritize), or null. */
  prioritizedAt: number | null;
  grantedAt: number;
  /** Ends the call that waits for it, if one does: whether the slot is the thread's, or why it never will be. */
  answer: ((result: boolean | Error) => void) | null;
  /** While it's offered: when that ends. */
  offer: NodeJS.Timeout | null;
  /** Whether it was offered and not taken. Others go first until the thread asks again. */
  passedOver: boolean;
}

export interface SlotAnswer {
  slotId: string;
  /** Whether the thread holds it now. If not, it keeps its place. */
  granted: boolean;
}

interface SlotOptions {
  /** Tells a thread that the slot it waits for is ready. False if it can't take it now. */
  offer?: (slot: { slotId: string; threadId: string; label: string }) => boolean;
  waitMs?: number;
  offerMs?: number;
}

export interface HeldSlot {
  slotId: string;
  threadId: string;
  label: string;
  resource?: string;
  interactive: boolean;
  /** Ready, but the thread hasn't taken it yet. */
  offered?: true;
  heldSince: string;
}

export interface WaitingSlot {
  slotId: string;
  threadId: string;
  label: string;
  resource?: string;
  interactive: boolean;
  prioritized?: true;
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

export class SlotQueue {
  private held = new Map<string, Entry>();
  private waiting: Entry[] = [];

  /** `limit` is read each time: the user can change it while requests wait. Null turns slots off. */
  constructor(private readonly limit: () => number | null, private readonly now: () => number = Date.now, private readonly options: SlotOptions = {}) {}

  /**
   * Asks for a slot, or for the one the thread already waits for or is offered. Resolves once the thread
   * holds it, or without it, the thread keeping its place, after SLOT_WAIT_MS (unless it asked before), at
   * `interrupt`, or when `signal` aborts. Rejects when slots are off, when the thread already holds one or
   * another call waits for one, and when the request is dropped.
   */
  request(threadId: string, ask: SlotAsk, signal?: AbortSignal): Promise<SlotAnswer> {
    if (this.limit() === null) return Promise.reject(new Error("Build slots are off. The user can turn them on in Settings → Storage and maintenance; until then, run the command without one."));
    if (signal?.aborted) return Promise.reject(new Error("Slot request withdrawn."));
    const mine = this.find(threadId);
    const holds = !!mine && this.held.has(mine.id);
    if (mine && (mine.answer || (holds && !mine.offer))) {
      return Promise.reject(new Error(`This thread already ${holds ? "holds" : "waits for"} slot ${mine.id} (${mine.label}). Use it, or release it with release_slot first.`));
    }
    if (mine?.offer) {
      if (mine.resource === ask.resource) {
        clearTimeout(mine.offer);
        Object.assign(mine, ask, { offer: null });
        return Promise.resolve({ slotId: mine.id, granted: true });
      }
      this.takeBack(mine);
    }
    const entry: Entry = mine ?? { ...ask, id: randomUUID().slice(0, 8), threadId, requestedAt: this.now(), prioritizedAt: null, grantedAt: 0, answer: null, offer: null, passedOver: false };
    if (mine) Object.assign(mine, ask, { passedOver: false });
    else this.waiting.push(entry);
    return new Promise((resolve, reject) => {
      const giveUp = () => entry.answer?.(false);
      const timer = mine ? undefined : setTimeout(giveUp, this.options.waitMs ?? SLOT_WAIT_MS);
      timer?.unref();
      signal?.addEventListener("abort", giveUp, { once: true });
      entry.answer = (result) => {
        entry.answer = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        if (result instanceof Error) reject(result);
        else resolve({ slotId: entry.id, granted: result });
      };
      this.pump();
    });
  }

  /** Ends the thread's call that waits for a slot, if any, so the thread can read a message. It keeps its place. */
  interrupt(threadId: string): void {
    this.find(threadId)?.answer?.(false);
  }

  /** Gives back the thread's slot, or withdraws its waiting request. False if it has no such slot. */
  release(threadId: string, slotId: string): boolean {
    const entry = this.held.get(slotId) ?? this.waiting.find((w) => w.id === slotId);
    if (!entry || entry.threadId !== threadId) return false;
    return this.drop(slotId);
  }

  /** Frees everything the thread holds or waits for: its session ended. */
  releaseThread(threadId: string): void {
    this.withdrawWaiting(threadId);
    this.releaseHeld(threadId);
  }

  /** Frees the slot the thread holds, if any: its work is done. */
  releaseHeld(threadId: string): void {
    const entry = this.find(threadId);
    if (entry && this.held.has(entry.id)) this.drop(entry.id);
  }

  /** Whether the thread holds a slot, or waits for one and would take it. */
  has(threadId: string): boolean {
    const entry = this.find(threadId);
    return !!entry && !entry.passedOver;
  }

  /** Withdraws the thread's request, if it's waiting or offered: its turn ended, so nothing would take the slot. */
  withdrawWaiting(threadId: string): void {
    const entry = this.find(threadId);
    if (entry && (entry.offer || !this.held.has(entry.id))) this.drop(entry.id, new Error("The thread's turn ended before it got a slot."));
  }

  /** Gives a slot the thread is offered to the next one. The thread keeps its place, for when it asks again. */
  passOver(threadId: string): void {
    const entry = this.find(threadId);
    if (!entry?.offer) return;
    this.takeBack(entry);
    entry.passedOver = true;
    this.pump();
  }

  /** Moves a waiting request to the front, ahead of any moved before. False if it isn't waiting. */
  prioritize(slotId: string): boolean {
    const waiter = this.waiting.find((w) => w.id === slotId);
    if (!waiter) return false;
    waiter.prioritizedAt = this.now();
    waiter.passedOver = false;
    this.pump();
    return true;
  }

  /** Grants what the new limit allows, after the user changes it. */
  limitChanged(): void {
    if (this.limit() === null) {
      for (const w of [...this.waiting, ...[...this.held.values()].filter((e) => e.offer)]) this.drop(w.id, new Error("Build slots were turned off. Run the command without one."));
      return;
    }
    this.pump();
  }

  /** Who holds slots and who waits, in the order they'll be granted, with why each waits. */
  state(): SlotState {
    const limit = this.limit();
    const busy = this.resourceHolders();
    return {
      limit,
      held: [...this.held.values()].map((e) => ({
        slotId: e.id,
        threadId: e.threadId,
        label: e.label,
        ...(e.resource ? { resource: e.resource } : {}),
        interactive: e.interactive,
        ...(e.offer ? { offered: true as const } : {}),
        heldSince: new Date(e.grantedAt).toISOString(),
      })),
      waiting: this.ordered().map((w, i) => {
        const holder = w.resource ? busy.get(w.resource) : undefined;
        const reason = w.passedOver
          ? "The thread didn't take its slot when it was ready. It keeps its place for when it asks again"
          : holder !== undefined
          ? `"${w.resource}" is in use by thread ${holder}`
          : `${this.held.size} of ${limit} slot${limit === 1 ? "" : "s"} in use`;
        return {
          slotId: w.id,
          threadId: w.threadId,
          label: w.label,
          ...(w.resource ? { resource: w.resource } : {}),
          interactive: w.interactive,
          ...(w.prioritizedAt !== null ? { prioritized: true as const } : {}),
          waitingSince: new Date(w.requestedAt).toISOString(),
          position: i + 1,
          reason,
        };
      }),
    };
  }

  /**
   * The waiting requests in the order they're granted: those moved to the front first (latest
   * moved first), then interactive ones and any that have waited SLOT_AGING_MS, then the rest; oldest
   * first within each. Those passed over come last, and aren't granted.
   */
  private ordered(): Entry[] {
    const now = this.now();
    const rank = (w: Entry) => (w.passedOver ? 3 : w.prioritizedAt !== null ? 0 : w.interactive || now - w.requestedAt >= SLOT_AGING_MS ? 1 : 2);
    return [...this.waiting].sort((a, b) => rank(a) - rank(b) || (b.prioritizedAt ?? 0) - (a.prioritizedAt ?? 0) || a.requestedAt - b.requestedAt);
  }

  /** Grants or offers slots in order while there's room. One waiting on a busy resource lets the next go. */
  private pump(): void {
    const limit = this.limit();
    if (limit === null) return;
    const busy = this.resourceHolders();
    for (const w of this.ordered()) {
      if (this.held.size >= limit || w.passedOver) return;
      if (w.resource && busy.has(w.resource)) continue;
      this.waiting.splice(this.waiting.indexOf(w), 1);
      this.held.set(w.id, w);
      w.grantedAt = this.now();
      if (w.answer) w.answer(true);
      else if (this.options.offer?.({ slotId: w.id, threadId: w.threadId, label: w.label })) {
        w.offer = setTimeout(() => this.passOver(w.threadId), this.options.offerMs ?? SLOT_OFFER_MS);
        w.offer.unref();
      } else {
        this.takeBack(w);
        w.passedOver = true;
        continue;
      }
      if (w.resource) busy.set(w.resource, w.threadId);
    }
  }

  /** The thread's slot, held or waiting. It has at most one. */
  private find(threadId: string): Entry | undefined {
    return [...this.held.values(), ...this.waiting].find((e) => e.threadId === threadId);
  }

  /** Puts a slot the thread hasn't taken back among the waiting, at its old place. */
  private takeBack(entry: Entry): void {
    if (entry.offer) clearTimeout(entry.offer);
    entry.offer = null;
    this.held.delete(entry.id);
    this.waiting.push(entry);
  }

  /** The thread holding each exclusive resource in use. */
  private resourceHolders(): Map<string, string> {
    return new Map([...this.held.values()].flatMap((e) => (e.resource ? [[e.resource, e.threadId] as const] : [])));
  }

  /** Removes a slot, held or waiting (refusing a waiter with `error`), and grants what that frees. */
  private drop(slotId: string, error = new Error("Slot request withdrawn.")): boolean {
    const held = this.held.get(slotId);
    if (held) {
      if (held.offer) clearTimeout(held.offer);
      this.held.delete(slotId);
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
