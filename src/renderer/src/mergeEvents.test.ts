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

  function setup() {
    let events: StoredEvent[] = [];
    const loads: { held: EventsHeld; resolve: (answer: StoredEvent[] | EventsAnswer) => void; reject: (err: unknown) => void }[] = [];
    const host = {
      getEvents: ((_id: string, held: EventsHeld) => new Promise((resolve, reject) => loads.push({ held, resolve, reject }))) as NimisApi["getEvents"],
      setEvents: (es: StoredEvent[]) => (events = es),
      loaded: vi.fn(),
      missing: vi.fn(),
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
    expect(t.host.onError).toHaveBeenCalledOnce();
    expect(t.seqs()).toEqual([1, 2, 3]);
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
});
