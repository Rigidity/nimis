import { describe, expect, it, vi } from "vitest";
import type { BackendEvent, EventsAnswer, EventsHeld, NimisApi, StoredEvent } from "@shared/types";
import { mergeEvents, timelineSync } from "./mergeEvents";

const ev = (seq: number) => ({ seq, threadId: "t", at: seq, event: { kind: "user", text: String(seq) } }) as unknown as StoredEvent;
const seqs = (es: StoredEvent[]) => es.map((e) => e.seq);

describe("mergeEvents", () => {
  it("adds what the snapshot lacks, once, in order", () => {
    // After a resync: the page had 1-2, the snapshot has 1-4 (3 and 4 were missed), and 5 arrived while it loaded.
    expect(seqs(mergeEvents([ev(1), ev(2), ev(3), ev(4)], [ev(1), ev(2), ev(5), ev(5)]))).toEqual([1, 2, 3, 4, 5]);
    // An event that arrived live before the snapshot was taken is in both.
    expect(seqs(mergeEvents([ev(1), ev(2)], [ev(2)]))).toEqual([1, 2]);
    expect(seqs(mergeEvents([ev(2), ev(3)], [ev(1)]))).toEqual([1, 2, 3]);
  });

  it("keeps what the page has when the snapshot failed to load", () => {
    expect(seqs(mergeEvents([], [ev(1), ev(2), ev(3)]))).toEqual([1, 2, 3]);
  });
});

describe("timelineSync", () => {
  const event = (seq: number, threadId = "t") => ({ type: "thread-event", event: { ...ev(seq), threadId } }) as BackendEvent;

  function setup(leaveOutOldOutput = false) {
    let events: StoredEvent[] = [];
    const loads: { held: EventsHeld; resolve: (answer: StoredEvent[] | EventsAnswer) => void; reject: (err: unknown) => void }[] = [];
    const host = {
      getEvents: ((_id: string, held: EventsHeld) => new Promise((resolve, reject) => loads.push({ held, resolve, reject }))) as NimisApi["getEvents"],
      leaveOutOldOutput,
      toolOutput: vi.fn(async (_id: string, seq: number, toolId: string) => `${toolId} of ${seq}`),
      setEvents: (es: StoredEvent[]) => (events = es),
      loaded: vi.fn(),
      missing: vi.fn(),
      gaps: vi.fn(),
      onError: vi.fn(),
    };
    const sync = timelineSync("t", host);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    return { sync, host, loads, settle, events: () => events, seqs: () => seqs(events) };
  }

  it("holds events that arrive while it loads, then adds them after the snapshot", async () => {
    const t = setup();
    t.sync.load();
    t.sync.onEvent(event(3));
    t.sync.onEvent(event(9, "other"));
    expect(t.seqs()).toEqual([]);
    t.loads[0].resolve([ev(1), ev(2), ev(3)]);
    await t.settle();
    expect(t.seqs()).toEqual([1, 2, 3]);
    expect(t.host.loaded).toHaveBeenCalledOnce();
    t.sync.onEvent(event(4));
    expect(t.seqs()).toEqual([1, 2, 3, 4]);
  });

  it("after a resync, adds what was missed and what arrived while reloading", async () => {
    const t = setup();
    t.sync.load();
    t.loads[0].resolve([ev(1)]);
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    t.sync.onEvent(event(4)); // arrives while the reload is in flight
    t.loads[1].resolve([ev(1), ev(2), ev(3)]); // 2 and 3 were missed; the snapshot predates 4
    await t.settle();
    expect(t.seqs()).toEqual([1, 2, 3, 4]);
  });

  it("keeps what the page has when a reload fails", async () => {
    const t = setup();
    t.sync.load();
    t.loads[0].resolve([ev(1), ev(2)]);
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    t.sync.onEvent(event(3));
    t.loads[1].reject(new Error("offline"));
    await t.settle();
    expect(t.seqs()).toEqual([1, 2, 3]);
  });

  describe("after losing touch", () => {
    const offline = new Error("offline");
    async function open() {
      const t = setup();
      t.sync.load();
      t.loads[0].resolve({ version: "a", events: [ev(1), ev(2)] });
      await t.settle();
      return t;
    }

    it("says where events may be missing once catching up fails, until a load brings them", async () => {
      const t = await open();
      t.sync.onEvent({ type: "resync" });
      t.sync.onEvent(event(5));
      expect(t.host.gaps).toHaveBeenLastCalledWith([], null);
      t.loads[1].reject(offline);
      await t.settle();
      expect(t.host.gaps).toHaveBeenLastCalledWith([2], offline);
      // The page says so in place, not in a toast.
      expect(t.host.onError).not.toHaveBeenCalled();
      // Trying again fails too: the same place, with the new reason.
      const busy = new Error("busy");
      void t.sync.load();
      expect(t.loads[2].held).toEqual({ version: "a", seq: 5, count: 3 });
      t.loads[2].reject(busy);
      await t.settle();
      expect(t.host.gaps).toHaveBeenLastCalledWith([2], busy);
      void t.sync.load();
      t.loads[3].resolve({ version: "a", events: [1, 2, 3, 4, 5].map(ev) });
      await t.settle();
      expect(t.host.gaps.mock.lastCall![0]).toEqual([]);
      expect(t.seqs()).toEqual([1, 2, 3, 4, 5]);
    });

    it("marks each place it lost touch, once", async () => {
      const t = await open();
      const drop = async () => {
        t.sync.onEvent({ type: "resync" });
        t.loads.at(-1)!.reject(offline);
        await t.settle();
      };
      await drop();
      await drop();
      expect(t.host.gaps).toHaveBeenLastCalledWith([2], offline);
      t.sync.onEvent(event(5));
      await drop();
      expect(t.host.gaps).toHaveBeenLastCalledWith([2, 5], offline);
    });

    it("isn't caught up by a load asked for before that", async () => {
      const t = await open();
      void t.sync.load();
      t.sync.onEvent({ type: "resync" });
      t.sync.onEvent(event(6));
      t.loads[2].reject(offline);
      await t.settle();
      // It has 3, which came before the page lost touch or after: 4 and 5 may be missing either way.
      t.loads[1].resolve({ version: "a", events: [ev(3)] });
      await t.settle();
      expect(t.host.gaps).toHaveBeenLastCalledWith([3], offline);
      expect(t.seqs()).toEqual([1, 2, 3, 6]);
    });

    it("isn't said when only the load for tool output failed", async () => {
      const t = setup(true);
      t.sync.load();
      t.loads[0].resolve({ version: "a", events: [ev(1)] });
      await t.settle();
      t.sync.loadAll();
      t.loads[1].reject(offline);
      await t.settle();
      expect(t.host.onError).toHaveBeenCalledWith(offline);
      expect(t.host.gaps.mock.lastCall![0]).toEqual([]);
    });
  });

  it("says the history is missing when the first load fails, until one arrives", async () => {
    const t = setup();
    const offline = new Error("offline");
    t.sync.load();
    t.sync.onEvent(event(3));
    t.loads[0].reject(offline);
    await t.settle();
    expect(t.host.missing).toHaveBeenLastCalledWith(offline);
    expect(t.host.onError).not.toHaveBeenCalled();
    // What arrived live still shows, so an approval can be answered.
    expect(t.host.loaded).toHaveBeenCalledOnce();
    expect(t.seqs()).toEqual([3]);
    t.sync.load();
    t.loads[1].resolve([ev(1), ev(2), ev(3)]);
    await t.settle();
    expect(t.host.missing).toHaveBeenLastCalledWith(null);
    expect(t.seqs()).toEqual([1, 2, 3]);
  });

  it("gives each event once, in order, when a resync overlaps the first load", async () => {
    const t = setup();
    t.sync.load();
    t.sync.onEvent({ type: "resync" });
    t.sync.onEvent(event(3));
    t.loads[1].resolve([ev(1), ev(2)]); // the resync's load finishes first
    await t.settle();
    expect(t.seqs()).toEqual([1, 2]);
    t.sync.onEvent(event(4));
    t.loads[0].resolve([ev(1)]); // the older snapshot, last
    await t.settle();
    expect(t.seqs()).toEqual([1, 2, 3, 4]);
  });

  it("does nothing once cancelled (the thread was closed)", async () => {
    const t = setup();
    t.sync.load();
    t.sync.cancel();
    t.loads[0].resolve([ev(1)]);
    await t.settle();
    expect(t.seqs()).toEqual([]);
    expect(t.host.loaded).not.toHaveBeenCalled();
  });

  it("says what it has when it loads again, and takes only the rest", async () => {
    const t = setup();
    t.sync.load();
    expect(t.loads[0].held).toEqual({ version: null, seq: 0, count: 0 });
    t.loads[0].resolve({ version: "a", events: [ev(1), ev(3)] });
    await t.settle();
    t.sync.onEvent(event(4));
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[1].held).toEqual({ version: "a", seq: 4, count: 3 });
    t.sync.onEvent(event(6));
    t.loads[1].resolve({ version: "a", events: [ev(5), ev(6)] });
    await t.settle();
    expect(t.seqs()).toEqual([1, 3, 4, 5, 6]);
  });

  it("ignores an answer that arrives after a later load's", async () => {
    const t = setup();
    const changed = { ...ev(1), event: { ...ev(1).event, requeued: true } } as StoredEvent;
    t.sync.load();
    t.sync.onEvent({ type: "resync" });
    t.loads[1].resolve({ version: "b", events: [changed, ev(2)] });
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    t.loads[0].resolve({ version: "a", events: [ev(1)] }); // From before event 1 changed.
    await t.settle();
    expect(t.loads[2].held).toEqual({ version: "b", seq: 2, count: 2 });
    t.sync.onEvent(event(4));
    t.loads[2].resolve({ version: "b", events: [ev(3)] });
    await t.settle();
    expect(t.events()).toEqual([changed, ev(2), ev(3), ev(4)]);
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[3].held).toEqual({ version: "b", seq: 4, count: 4 });
  });

  it("doesn't trust its copy when an answer it asked for with another one arrives", async () => {
    const t = setup();
    const changed = { ...ev(1), event: { ...ev(1).event, requeued: true } } as StoredEvent;
    t.sync.load();
    t.sync.onEvent({ type: "resync" });
    // Nimis answered the second first, then event 1 changed.
    t.loads[0].resolve({ version: "b", events: [changed] });
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    t.loads[1].resolve({ version: "a", events: [ev(1)] });
    await t.settle();
    t.loads[2].resolve({ version: "b", events: [] });
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[3].held.version).toBeNull();
  });

  it("uses an earlier load's answer when the later one failed", async () => {
    const t = setup();
    t.sync.load();
    t.sync.onEvent({ type: "resync" });
    t.loads[1].reject(new Error("offline"));
    await t.settle();
    t.loads[0].resolve({ version: "a", events: [ev(1), ev(2)] });
    await t.settle();
    expect(t.seqs()).toEqual([1, 2]);
  });

  it("never replaces output it has with a left-out one, however loads and fetches overlap", async () => {
    const t = setup();
    /** An event with the output of two calls, a and b; null for one left out. */
    const output = (seq: number, ...texts: (string | null)[]) => ({ ...ev(seq), event: { kind: "tool-results", results: texts.map((text, i) => ({ toolId: "ab"[i], isError: false, ...(text === null ? { text: "", leftOut: true } : { text }) })) } }) as StoredEvent;
    const old = () => [output(1, null, null), output(2, null, null)];
    t.sync.load();
    t.loads[0].resolve({ version: "a", events: old() });
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    t.sync.onEvent({ type: "resync" });
    t.sync.onEvent({ type: "thread-event", event: output(3, "live", "live") } as BackendEvent);
    await t.sync.loadOutput(1, "b"); // While both load.
    await t.sync.loadOutput(2, "c"); // Not one of its calls.
    const shown = [output(1, null, "b of 1"), output(2, null, null), output(3, "live", "live")];
    for (const load of [t.loads[1], t.loads[2]]) {
      load.resolve({ version: "b", events: [...old(), output(3, null, null)] });
      await t.settle();
      expect(t.events()).toEqual(shown);
    }
    let answer!: (text: string) => void;
    t.host.toolOutput.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const late = t.sync.loadOutput(2, "a");
    await t.settle();
    t.sync.cancel();
    answer("too late");
    await late;
    expect(t.events()).toEqual(shown);
    t.host.toolOutput.mockClear();
    await t.sync.loadOutput(2, "a");
    expect(t.host.toolOutput).not.toHaveBeenCalled();
  });

  it("loads all output at once when every card shows it, keeping the thread meanwhile and if that fails", async () => {
    const t = setup(true);
    const output = (text: string | null) => ({ ...ev(1), event: { kind: "tool-results", results: [{ toolId: "a", isError: false, ...(text === null ? { text: "", leftOut: true } : { text }) }] } }) as StoredEvent;
    t.sync.load();
    t.loads[0].resolve({ version: "a", events: [output(null), ev(2)] });
    await t.settle();
    // The cards open first, in the same change.
    let card = t.sync.loadOutput(1, "a").then(() => "shown", (err: Error) => err.message);
    t.sync.loadAll();
    await t.settle();
    expect(t.host.toolOutput).not.toHaveBeenCalled();
    expect(t.loads[1].held).toEqual({ version: null, seq: 2, count: 2 });
    t.loads[1].reject(new Error("offline"));
    expect(await card).toBe("offline");
    expect(t.events()).toEqual([output(null), ev(2)]);
    // The next load still brings all of it, unless a card has fetched it by then.
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[2].held).toEqual({ version: null, seq: 2, count: 2 });
    t.loads[2].reject(new Error("offline"));
    await t.settle();
    await t.sync.loadOutput(1, "a");
    expect(t.events()).toEqual([output("a of 1"), ev(2)]);
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[3].held).toEqual({ version: "a", seq: 2, count: 2 });

    const u = setup(true);
    u.sync.load();
    u.loads[0].resolve({ version: "a", events: [output(null)] });
    await u.settle();
    card = u.sync.loadOutput(1, "a").then(() => "shown");
    u.sync.loadAll();
    u.sync.loadAll();
    u.loads[1].resolve({ version: "a", events: [output("all")] });
    expect(await card).toBe("shown");
    expect(u.loads).toHaveLength(2);
    expect(u.events()).toEqual([output("all")]);
    expect(u.host.toolOutput).not.toHaveBeenCalled();
  });

  it.each(["answered first", "answered after the full one failed"])("gets all output though the stream drops meanwhile, with that load %s", async (order) => {
    const t = setup(true);
    const output = (text: string | null) => ({ ...ev(1), event: { kind: "tool-results", results: [{ toolId: "a", isError: false, ...(text === null ? { text: "", leftOut: true } : { text }) }] } }) as StoredEvent;
    // The setting arrives while the first load is under way.
    t.sync.load();
    t.sync.loadAll();
    t.loads[0].resolve({ version: "a", events: [output(null)] });
    await t.settle();
    t.sync.onEvent({ type: "resync" });
    expect(t.loads[2].held.version).toBeNull();
    if (order === "answered first") {
      t.loads[2].resolve({ version: "a", events: [output("all"), ev(2)] });
      await t.settle();
      t.loads[1].resolve({ version: "a", events: [output("all")] });
    } else {
      t.loads[1].reject(new Error("offline"));
      await t.settle();
      t.loads[2].resolve({ version: "a", events: [output("all"), ev(2)] });
    }
    await t.settle();
    expect(t.events()).toEqual([output("all"), ev(2)]);
  });

  it("says a thread's history is missing when both its first load and the one for all output fail, then gets all of it", async () => {
    const t = setup(true);
    t.sync.load();
    t.sync.loadAll();
    t.loads[0].reject(new Error("offline"));
    t.loads[1].reject(new Error("still offline"));
    await t.settle();
    expect(t.host.missing.mock.calls).toEqual([[new Error("offline")], [new Error("still offline")]]);
    expect(t.host.onError).not.toHaveBeenCalled();
    const { leaveOutOldOutput: before } = t.loads[0].held;
    void t.sync.load(); // Try again.
    expect([before, t.loads[2].held]).toEqual([true, { version: null, seq: 0, count: 0 }]);
    t.loads[2].resolve({ version: "a", events: [ev(1)] });
    await t.settle();
    expect(t.host.missing).toHaveBeenLastCalledWith(null);
    expect(t.seqs()).toEqual([1]);
    // From then on, a failure leaves what's shown, and says where it may lack some.
    t.sync.onEvent({ type: "resync" });
    t.loads[3].reject(new Error("offline again"));
    await t.settle();
    expect(t.host.gaps).toHaveBeenLastCalledWith([1], new Error("offline again"));
    expect(t.host.onError).not.toHaveBeenCalled();
    expect(t.host.missing).toHaveBeenLastCalledWith(null);
    expect(t.seqs()).toEqual([1]);
  });
});
