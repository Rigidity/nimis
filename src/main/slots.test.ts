import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SLOT_AGING_MS, SLOT_OFFER_MS, SLOT_WAIT_MS, type SlotAsk, SlotQueue } from "./slots";

function setUp(limit: number | null = 1) {
  const clock = { now: 1_000_000, limit };
  /** The threads offered a slot, in order. One in `away` can't take any. */
  const offered: string[] = [];
  const away = new Set<string>();
  const queue = new SlotQueue(() => clock.limit, () => clock.now, {
    offer: ({ threadId }) => !away.has(threadId) && offered.push(threadId) > 0,
  });
  const granted: string[] = [];
  const refused: string[] = [];
  /** Threads whose request came back without a slot. */
  const waited: string[] = [];
  /** Requests a slot for `threadId`; records the thread in `granted`, `waited` or `refused` as that happens. */
  const ask = (threadId: string, ask: Partial<SlotAsk> = {}, signal?: AbortSignal) => {
    const p = queue.request(threadId, { label: `${threadId} build`, resource: null, interactive: false, ...ask }, signal);
    p.then((answer) => (answer.granted ? granted : waited).push(threadId), () => refused.push(threadId));
    return p;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const idOf = (threadId: string) => {
    const s = queue.state();
    return [...s.held, ...s.waiting].find((e) => e.threadId === threadId)!.slotId;
  };
  const order = () => queue.state().waiting.map((w) => w.threadId);
  const held = () => queue.state().held.map((h) => h.threadId);
  return { clock, queue, granted, waited, refused, offered, away, ask, settle, idOf, order, held };
}

describe("SlotQueue", () => {
  it("refuses requests while slots are off", async () => {
    const { ask } = setUp(null);
    await expect(ask("a")).rejects.toThrow(/off/);
  });

  it("grants up to the limit and the next on release, failure or the turn ending", async () => {
    const { queue, granted, ask, settle, idOf } = setUp(2);
    void ask("a");
    void ask("b");
    void ask("c");
    void ask("d");
    await settle();
    expect(granted).toEqual(["a", "b"]);
    expect(queue.state().waiting.map((w) => [w.threadId, w.position, w.reason])).toEqual([
      ["c", 1, "2 of 2 slots in use"],
      ["d", 2, "2 of 2 slots in use"],
    ]);
    expect(queue.release("a", idOf("a"))).toBe(true);
    await settle();
    expect(granted).toEqual(["a", "b", "c"]);
    // Its turn ended (finished, failed or stopped) without releasing.
    queue.releaseThread("b");
    await settle();
    expect(granted).toEqual(["a", "b", "c", "d"]);
    expect(queue.state().waiting).toEqual([]);
  });

  it("keeps a granted slot when the call is cancelled afterwards, and refuses an already cancelled one", async () => {
    const { queue, ask, settle } = setUp(1);
    const cancel = new AbortController();
    await ask("a", {}, cancel.signal);
    cancel.abort();
    await settle();
    expect(queue.state().held).toHaveLength(1);
    await expect(ask("b", {}, cancel.signal)).rejects.toThrow();
    expect(queue.state().waiting).toEqual([]);
  });

  it("lets release_slot withdraw the thread's own waiting request", async () => {
    const { queue, refused, ask, settle, idOf } = setUp(1);
    void ask("a");
    void ask("b");
    await settle();
    expect(queue.release("a", idOf("b"))).toBe(false);
    expect(queue.release("b", idOf("b"))).toBe(true);
    await settle();
    expect(refused).toEqual(["b"]);
  });

  it("only lets a thread release its own slot", async () => {
    const { queue, ask, settle, idOf } = setUp(1);
    void ask("a");
    await settle();
    expect(queue.release("b", idOf("a"))).toBe(false);
    expect(queue.state().held).toHaveLength(1);
  });

  it("refuses a second slot for a thread that holds or waits for one", async () => {
    const { ask, settle } = setUp(1);
    void ask("a");
    void ask("b");
    await settle();
    await expect(ask("a")).rejects.toThrow(/already holds/);
    await expect(ask("b")).rejects.toThrow(/already waits/);
  });

  it("keeps the place of a request whose call is cancelled, and withdraws waiters when the turn ends", async () => {
    const { queue, granted, waited, refused, ask, settle, order } = setUp(1);
    void ask("a");
    const cancel = new AbortController();
    const b = ask("b", {}, cancel.signal);
    void ask("c");
    await settle();
    cancel.abort();
    expect((await b).granted).toBe(false);
    expect(waited).toEqual(["b"]);
    expect(order()).toEqual(["b", "c"]);
    queue.withdrawWaiting("c");
    queue.withdrawWaiting("b");
    await settle();
    expect(refused).toEqual(["c"]);
    queue.releaseThread("a");
    await settle();
    expect(granted).toEqual(["a"]);
    expect(queue.state()).toEqual({ limit: 1, held: [], waiting: [] });
  });

  it("keeps an exclusive resource to one holder, letting others past it", async () => {
    const { queue, granted, ask, settle, idOf } = setUp(3);
    void ask("a", { resource: "ios-simulator" });
    void ask("b", { resource: "ios-simulator" });
    void ask("c");
    await settle();
    expect(granted).toEqual(["a", "c"]);
    expect(queue.state().waiting[0]).toMatchObject({ threadId: "b", reason: '"ios-simulator" is in use by thread a' });
    queue.release("a", idOf("a"));
    await settle();
    expect(granted).toEqual(["a", "c", "b"]);
  });

  it("puts interactive requests first, and lets older background ones catch up", async () => {
    const { clock, queue, granted, ask, settle, idOf } = setUp(1);
    void ask("holder");
    await settle();
    void ask("background");
    clock.now += 1000;
    void ask("interactive", { interactive: true });
    await settle();
    expect(queue.state().waiting.map((w) => w.threadId)).toEqual(["interactive", "background"]);
    clock.now += SLOT_AGING_MS;
    // Both rank as interactive now; the older goes first.
    expect(queue.state().waiting.map((w) => w.threadId)).toEqual(["background", "interactive"]);
    queue.release("holder", idOf("holder"));
    await settle();
    expect(granted).toEqual(["holder", "background"]);
  });

  it("puts the latest prioritized request first", async () => {
    const { clock, queue, ask, settle, idOf } = setUp(1);
    void ask("holder");
    void ask("oldest");
    void ask("middle");
    void ask("newest");
    await settle();
    queue.prioritize(idOf("oldest"));
    clock.now += 1000;
    queue.prioritize(idOf("newest"));
    expect(queue.state().waiting.map((w) => w.threadId)).toEqual(["newest", "oldest", "middle"]);
  });

  it("moves a prioritized request to the front", async () => {
    const { queue, granted, ask, settle, idOf } = setUp(1);
    void ask("holder");
    void ask("first", { interactive: true });
    void ask("later");
    await settle();
    expect(queue.prioritize(idOf("later"))).toBe(true);
    expect(queue.state().waiting[0]).toMatchObject({ threadId: "later", prioritized: true, position: 1 });
    expect(queue.prioritize(idOf("holder"))).toBe(false);
    queue.releaseThread("holder");
    await settle();
    expect(granted).toEqual(["holder", "later"]);
  });

  it("follows the limit as the user changes it, refusing waiters when slots are turned off", async () => {
    const { clock, queue, granted, refused, ask, settle } = setUp(1);
    void ask("a");
    void ask("b");
    void ask("c");
    await settle();
    clock.limit = 2;
    queue.limitChanged();
    await settle();
    expect(granted).toEqual(["a", "b"]);
    clock.limit = null;
    queue.limitChanged();
    await settle();
    expect(refused).toEqual(["c"]);
    // Holders keep theirs until they release them.
    expect(queue.state().held).toHaveLength(2);
  });
});

describe("a thread that carries on while it waits", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** `a` holds the only slot; `b`, then `c`, wait, their calls having returned. */
  async function waiting() {
    const t = setUp(1);
    void t.ask("a");
    void t.ask("b");
    t.clock.now += 1;
    void t.ask("c");
    await pass(SLOT_WAIT_MS);
    expect(t.waited).toEqual(["b", "c"]);
    return t;
  }

  it("gets an answer after a short wait and keeps its place", async () => {
    const t = setUp(1);
    void t.ask("a");
    void t.ask("b");
    await pass(SLOT_WAIT_MS - 1);
    expect(t.waited).toEqual([]);
    await pass(1);
    expect(t.waited).toEqual(["b"]);
    expect(t.order()).toEqual(["b"]);
  });

  it("waits as long as it takes when it asks again, at its old place, until a message interrupts it", async () => {
    const t = await waiting();
    const id = t.idOf("b");
    void t.ask("b", { label: "other" });
    await pass(SLOT_WAIT_MS * 10);
    expect(t.waited).toEqual(["b", "c"]);
    expect(t.order()).toEqual(["b", "c"]);
    t.queue.interrupt("b");
    await pass(0);
    expect(t.waited).toEqual(["b", "c", "b"]);
    expect(t.idOf("b")).toBe(id);

    void t.ask("b");
    t.queue.releaseThread("a");
    await pass(0);
    expect(t.granted).toEqual(["a", "b"]);
    expect(t.offered).toEqual([]);
  });

  it("is offered its slot, and takes it by asking again", async () => {
    const t = await waiting();
    t.queue.releaseThread("a");
    expect(t.offered).toEqual(["b"]);
    expect(t.queue.state().held).toEqual([expect.objectContaining({ threadId: "b", offered: true })]);
    expect((await t.ask("b", { label: "npm test" })).granted).toBe(true);
    expect(t.queue.state().held[0]).toMatchObject({ threadId: "b", label: "npm test" });
    expect(t.queue.state().held[0].offered).toBeUndefined();
    // It's the thread's now, however long it takes.
    await pass(SLOT_OFFER_MS * 2);
    expect(t.held()).toEqual(["b"]);
  });

  it("lets the next thread go when it doesn't take the slot, and is back at its place once it asks", async () => {
    const t = await waiting();
    t.queue.releaseThread("a");
    await pass(SLOT_OFFER_MS - 1);
    expect(t.held()).toEqual(["b"]);
    await pass(1);
    expect(t.offered).toEqual(["b", "c"]);
    expect(t.held()).toEqual(["c"]);
    expect(t.queue.state().waiting).toEqual([expect.objectContaining({ threadId: "b", reason: expect.stringMatching(/didn't take/) })]);
    expect(t.queue.has("b")).toBe(false);
    void t.ask("c");
    t.clock.now += 1;
    void t.ask("d");
    expect(t.order()).toEqual(["d", "b"]);
    void t.ask("b");
    expect(t.order()).toEqual(["b", "d"]);
    expect(t.queue.has("b")).toBe(true);
    t.queue.releaseThread("c");
    await pass(0);
    expect(t.held()).toEqual(["b"]);
  });

  it("isn't offered a slot it can't take: the next thread gets it at once", async () => {
    const t = await waiting();
    t.away.add("b");
    t.queue.releaseThread("a");
    expect(t.offered).toEqual(["c"]);
    expect(t.held()).toEqual(["c"]);
    expect(t.order()).toEqual(["b"]);
    t.queue.releaseThread("c");
    expect(t.held()).toEqual([]);
    // Moved to the front by the user, it's offered one again.
    t.away.clear();
    t.queue.prioritize(t.idOf("b"));
    expect(t.offered).toEqual(["c", "b"]);
  });

  it("can give up an offered slot, or lose it with its turn", async () => {
    const t = await waiting();
    t.queue.releaseThread("a");
    expect(t.queue.release("b", t.idOf("b"))).toBe(true);
    expect(t.held()).toEqual(["c"]);
    t.queue.withdrawWaiting("c");
    expect(t.queue.state()).toEqual({ limit: 1, held: [], waiting: [] });
    // Nothing is left of the offers.
    void t.ask("d");
    await pass(SLOT_OFFER_MS * 2);
    expect(t.held()).toEqual(["d"]);
  });

  it("goes back through the queue when it asks for another resource than it was offered", async () => {
    const t = setUp(2);
    void t.ask("a", { resource: "port 5173" });
    void t.ask("x");
    void t.ask("b");
    await pass(SLOT_WAIT_MS);
    t.queue.releaseThread("x");
    expect(t.offered).toEqual(["b"]);
    void t.ask("b", { resource: "port 5173" });
    await pass(0);
    expect(t.held()).toEqual(["a"]);
    expect(t.order()).toEqual(["b"]);
    t.queue.releaseThread("a");
    await pass(0);
    expect(t.granted).toEqual(["a", "x", "b"]);
  });

  it("loses its place or offer when slots are turned off", async () => {
    const t = await waiting();
    t.queue.releaseThread("a");
    t.clock.limit = null;
    t.queue.limitChanged();
    expect(t.queue.state()).toEqual({ limit: null, held: [], waiting: [] });
  });
});
