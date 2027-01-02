import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SLOT_AGING_MS, SLOT_RETURN_MS, SLOT_WAIT_MS, type SlotAsk, SlotQueue } from "./slots";

function setUp(limit: number | null = 1) {
  const clock = { now: 1_000_000, limit, /** How many runs memory has room for. */ fits: Infinity };
  const queue = new SlotQueue(() => clock.limit, () => clock.now, (holders) => holders.length < clock.fits, id => id);
  const granted: string[] = [];
  const refused: string[] = [];
  /** Threads whose call came back without a slot. */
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
  return { clock, queue, granted, waited, refused, ask, settle, idOf, order };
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
    await expect(ask("b")).rejects.toThrow(/Another call in this thread.*already waits/);
  });

  it("keeps the place of a request whose call is cancelled, and withdraws requests when the turn ends", async () => {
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

describe("while memory is short", () => {
  it("gives out fewer slots than the limit, says why, and gives the rest once there's room", async () => {
    const { clock, queue, granted, ask, settle, order } = setUp(3);
    clock.fits = 1;
    void ask("a");
    void ask("b", { resource: "simulator" });
    void ask("c", { interactive: true });
    await settle();
    expect(granted).toEqual(["a"]);
    expect(queue.state().waiting.map((w) => w.reason)).toEqual(["waiting for memory", "waiting for memory"]);
    // The line keeps its order.
    expect(order()).toEqual(["c", "b"]);
    clock.fits = 2;
    queue.pump();
    await settle();
    expect(granted).toEqual(["a", "c"]);
    clock.fits = 3;
    queue.pump();
    await settle();
    expect(granted).toEqual(["a", "c", "b"]);
  });

  it("goes on when a run ends, and says the slots are in use when that's what it waits for", async () => {
    const { clock, queue, granted, ask, settle, idOf } = setUp(1);
    clock.fits = 1;
    void ask("a");
    void ask("b");
    await settle();
    expect(queue.state().waiting[0].reason).toBe("1 of 1 slot in use");
    queue.release("a", idOf("a"));
    await settle();
    expect(granted).toEqual(["a", "b"]);
  });

  it("lets a thread carry on with other work meanwhile, still in line", async () => {
    vi.useFakeTimers();
    try {
      const { clock, queue, waited, ask } = setUp(2);
      clock.fits = 0;
      void ask("a");
      await vi.advanceTimersByTimeAsync(SLOT_WAIT_MS);
      expect(waited).toEqual(["a"]);
      expect(queue.state().waiting).toMatchObject([{ threadId: "a", reason: "waiting for memory; skipped until the thread asks again" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a thread that carries on while it waits", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** `a` holds the only slot. `b` asked before `c`, and both carry on with other work. */
  async function waiting() {
    const t = setUp(1);
    void t.ask("a");
    void t.ask("b");
    t.clock.now += 1000;
    void t.ask("c");
    await pass(SLOT_WAIT_MS);
    t.clock.now += 1000;
    return t;
  }

  it("gets an answer after a short wait and keeps its place", async () => {
    const t = setUp(1);
    void t.ask("a");
    void t.ask("b");
    await pass(29_999);
    expect(t.waited).toEqual([]);
    expect(t.queue.state().waiting[0].reason).toBe("1 of 1 slot in use");
    await pass(1);
    expect(t.waited).toEqual(["b"]);
    expect(t.queue.state().waiting).toEqual([expect.objectContaining({ threadId: "b", position: 1, reason: "1 of 1 slot in use; skipped until the thread asks again" })]);
    expect(t.queue.has("b")).toBe(false);
  });

  it("is back at its old place when it asks again, and then waits as long as it takes", async () => {
    const t = await waiting();
    const id = t.idOf("b");
    void t.ask("c");
    void t.ask("d");
    t.clock.now += 1000;
    void t.ask("b", { label: "npm test" });
    expect(t.order()).toEqual(["b", "c", "d"]);
    expect(t.queue.has("b")).toBe(true);
    await pass(SLOT_WAIT_MS * 10);
    expect(t.waited).toEqual(["b", "c", "d"]);
    t.queue.releaseThread("a");
    await pass(0);
    expect(t.granted).toEqual(["a", "b"]);
    expect(t.queue.state().held).toEqual([expect.objectContaining({ slotId: id, threadId: "b", label: "npm test" })]);
  });

  it("is skipped while it does other work, so no slot sits idle", async () => {
    const t = await waiting();
    void t.ask("c");
    t.queue.releaseThread("a");
    await pass(0);
    expect(t.granted).toEqual(["a", "c"]);
    expect(t.order()).toEqual(["b"]);
    // With nobody asking, the slot stays free for the first to ask.
    t.queue.releaseThread("c");
    expect(t.queue.state().held).toEqual([]);
    void t.ask("b");
    await pass(0);
    expect(t.granted).toEqual(["a", "c", "b"]);
  });

  it("stops waiting for a message, still at its place", async () => {
    const t = setUp(1);
    void t.ask("a");
    void t.ask("b");
    t.clock.now += 1000;
    void t.ask("c");
    t.queue.interrupt("b");
    await pass(0);
    expect(t.waited).toEqual(["b"]);
    void t.ask("b");
    expect(t.order()).toEqual(["b", "c"]);
    await pass(10_000);
    // The first call after a message is short too, and the next isn't, nor ended by an earlier one's timer.
    t.queue.interrupt("b");
    void t.ask("b");
    await pass(SLOT_WAIT_MS);
    expect(t.waited).toEqual(["b", "b", "c", "b"]);
    void t.ask("b");
    await pass(SLOT_WAIT_MS * 10);
    expect(t.waited).toEqual(["b", "b", "c", "b"]);
  });

  it("doesn't wait long when a message came while it did other work, which it may not have read", async () => {
    const t = await waiting();
    t.queue.interrupt("b");
    void t.ask("b");
    await pass(SLOT_WAIT_MS);
    expect(t.waited).toEqual(["b", "c", "b"]);
    // It has by now.
    void t.ask("b");
    await pass(SLOT_WAIT_MS * 10);
    expect(t.waited).toEqual(["b", "c", "b"]);
  });

  it("ranks as its latest call does", async () => {
    const t = await waiting();
    void t.ask("c", { interactive: true });
    expect(t.order()).toEqual(["c", "b"]);
  });

  it("stays at the front once moved there, and starts to rank with interactive ones from when it first asked", async () => {
    const t = await waiting();
    t.queue.prioritize(t.idOf("c"));
    void t.ask("c");
    void t.ask("b");
    expect(t.order()).toEqual(["c", "b"]);
    // Two seconds have passed since b first asked, and none since it asked again.
    t.clock.now += SLOT_AGING_MS - 1000;
    void t.ask("d", { interactive: true });
    expect(t.order()).toEqual(["c", "b", "d"]);
  });

  it("can ask for another resource, give up its place, and loses it when slots are turned off", async () => {
    const t = await waiting();
    void t.ask("b", { resource: "port 5173" });
    expect(t.queue.state().waiting[0]).toMatchObject({ threadId: "b", resource: "port 5173" });
    t.queue.interrupt("b");
    expect(t.queue.release("b", t.idOf("b"))).toBe(true);
    expect(t.order()).toEqual(["c"]);
    t.clock.limit = null;
    t.queue.limitChanged();
    expect(t.queue.state().waiting).toEqual([]);
  });
});

describe("a thread whose run ended", () => {
  /** `a` had the only slot, whose run ended; `b` got it, and `c` waits. */
  async function ended() {
    const t = setUp();
    void t.ask("a", { interactive: true });
    void t.ask("b", { interactive: true });
    void t.ask("c", { interactive: true });
    const first = t.idOf("a");
    expect(t.queue.release("a", first)).toBe(true);
    await t.settle();
    expect(t.granted).toEqual(["a", "b"]);
    return { ...t, first };
  }

  it("gives back its slot, once", async () => {
    const t = await ended();
    expect(t.queue.wasFreed("a", t.first)).toBe(true);
    expect(t.queue.wasFreed("b", t.idOf("b"))).toBe(false);
    expect(t.queue.release("a", t.first)).toBe(false);
    expect(t.order()).toEqual(["c"]);
  });

  it("keeps manual moves and aged requests ahead of a returning thread", async () => {
    const t = await ended();
    void t.ask("d", { interactive: true });
    t.queue.prioritize(t.idOf("d"));
    t.clock.now += SLOT_RETURN_MS;
    void t.ask("a");
    expect(t.order()).toEqual(["d", "c", "a"]);
    expect(t.queue.state().waiting[1].priority).toBe("Waited 10 min");
    expect(t.queue.state().waiting[2].priority).toBe("One-time return");
    // It may give up its place and ask again, but not later than that.
    t.queue.withdrawWaiting("a");
    void t.ask("a");
    expect(t.order()).toEqual(["d", "c", "a"]);
    t.queue.withdrawWaiting("a");
    t.clock.now += 1;
    void t.ask("a");
    expect(t.queue.state().waiting.at(-1)?.priority).toBe("Arrival order");
    expect(t.order()).toEqual(["d", "c", "a"]);
  });

  it("goes ahead after releasing a slot itself, not after its turn ended", async () => {
    const t = await ended();
    t.queue.release("b", t.idOf("b"));
    void t.ask("d", { interactive: true });
    void t.ask("b");
    expect(t.order()).toEqual(["b", "d"]);
    t.queue.releaseHeld("c");
    void t.ask("c", { interactive: true });
    expect(t.order()).toEqual(["d", "c"]);
  });

  it("doesn't go ahead for giving up its place", async () => {
    const t = setUp();
    for (const id of ["a", "b", "c"]) void t.ask(id, { interactive: true }).catch(() => {});
    t.queue.release("c", t.idOf("c"));
    void t.ask("c", { interactive: true });
    expect(t.order()).toEqual(["b", "c"]);
  });

  it("goes ahead once, even if its turn ended before the run did", async () => {
    const t = await ended();
    void t.ask("a", { interactive: true });
    t.queue.releaseHeld("b");
    await t.settle();
    expect(t.granted).toEqual(["a", "b", "a"]);
    void t.ask("d", { interactive: true });
    t.queue.releaseHeld("a");
    void t.ask("a", { interactive: true });
    t.clock.now += 1;
    expect(t.order()).toEqual(["d", "a"]);
  });

  it("can't keep passing slots to another ahead of the rest", async () => {
    const t = setUp();
    for (const id of ["a", "b", "c"]) void t.ask(id, { interactive: true });
    for (let i = 0; i < 7; i++) {
      const [{ threadId, slotId }] = t.queue.state().held;
      t.clock.now += 1000;
      // The run ends, and its thread asks again at once.
      const queued = t.queue.state().waiting.length;
      t.queue.release(threadId, slotId);
      expect(t.queue.state().waiting).toHaveLength(queued - 1);
      if (threadId !== "c") void t.ask(threadId, { interactive: true });
      await t.settle();
    }
    // a and b each go ahead of c once, then wait behind it.
    expect(t.granted.slice(0, 6)).toEqual(["a", "b", "a", "b", "c", "a"]);
  });
});

it("ages past project boosts, expires boosts and respects a manual prefix", () => {
  const t = setUp();
  void t.ask("holder");
  void t.ask("old");
  t.clock.now += 60_000;
  void t.ask("new");
  t.queue.boost("new", true);
  expect(t.order()).toEqual(["new", "old"]);
  t.clock.now += SLOT_AGING_MS - 60_000;
  expect(t.order()).toEqual(["old", "new"]);
  t.queue.move(t.idOf("new"), t.idOf("old"));
  t.clock.now += SLOT_AGING_MS;
  expect(t.queue.boostUntil("new")).toBeUndefined();
  expect(t.order()).toEqual(["new", "old"]);
  t.queue.prioritize(t.idOf("old"));
  expect(t.order()).toEqual(["old", "new"]);
});

it("drains and skips paused and resource-blocked jobs even after moving them first", async () => {
  const t = setUp(2);
  t.queue.draining = true;
  void t.ask("hold", { resource: "port" });
  void t.ask("blocked", { resource: "port" });
  void t.ask("free");
  void t.ask("paused");
  t.queue.move(t.idOf("paused"), t.idOf("hold"));
  t.queue.pause(t.idOf("paused"), true);
  expect(t.queue.state().waiting.map(w => w.reason)).toEqual(["Paused; Draining", "Draining", "Draining", "Draining"]);
  expect(t.queue.state().held).toHaveLength(0);
  t.queue.draining = false;
  t.queue.pump();
  await t.settle();
  expect(t.granted).toEqual(["hold", "free"]);
  expect(t.order()).toEqual(["paused", "blocked"]);
  t.queue.pause(t.idOf("paused"), false);
  t.queue.release("free", t.idOf("free"));
  await t.settle();
  expect(t.granted.at(-1)).toBe("paused");
});
