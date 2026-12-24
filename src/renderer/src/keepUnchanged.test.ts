import { expect, it } from "vitest";
import { keepUnchanged } from "./keepUnchanged";

const make = () => ({
  online: true,
  error: undefined as string | undefined,
  threads: [{ id: "a", title: "A", links: [{ ref: "x#1" }] }, { id: "b", title: "B", links: [] as { ref: string }[] }],
  tasks: { a: { subagents: 1 } } as Record<string, { subagents: number }>,
  names: ["one", "two"],
});

it("gives back the old value when nothing changed", () => {
  const old = make();
  expect(keepUnchanged(old, make())).toBe(old);
});

it("keeps everything but what changed", () => {
  const old = make();
  const next = make();
  next.threads[1].title = "Renamed";
  const kept = keepUnchanged(old, next);
  expect(kept).not.toBe(old);
  expect(kept.threads[1]).toEqual({ id: "b", title: "Renamed", links: [] });
  expect(kept.threads[0]).toBe(old.threads[0]);
  expect(kept.tasks).toBe(old.tasks);
  expect(old).toEqual(make());
});

it("matches items by id when some are added, removed or moved", () => {
  const old = make();
  const next = make();
  next.threads = [next.threads[1], { id: "c", title: "C", links: [] }, next.threads[0]];
  const kept = keepUnchanged(old, next);
  expect(kept.threads.map((t) => t.id)).toEqual(["b", "c", "a"]);
  expect(kept.threads[0]).toBe(old.threads[1]);
  expect(kept.threads[2]).toBe(old.threads[0]);
  expect(keepUnchanged(old, { ...make(), threads: make().threads.slice(0, 1) }).threads).toHaveLength(1);
});

it("matches items that share an id by position, as linked Macs do", () => {
  const peers = () => ["x", "y", "z"].map((device) => ({ id: "this-mac", device, threads: [{ id: `${device}1`, title: "T" }] }));
  const old = peers();
  expect(keepUnchanged(old, peers())).toBe(old);
  const next = peers();
  next[1].threads[0].title = "Renamed";
  const kept = keepUnchanged(old, next);
  expect(kept[0]).toBe(old[0]);
  expect(kept[1]).toEqual({ id: "this-mac", device: "y", threads: [{ id: "y1", title: "Renamed" }] });
  expect(kept[2]).toBe(old[2]);
});

it("changes neither value, even where they share parts", () => {
  const freeze = (v: unknown): void => { if (typeof v === "object" && v) Object.values(Object.freeze(v)).forEach(freeze); };
  const old = { first: make(), peers: [make(), make()] };
  old.peers[1].threads[0].title = "Other";
  const next = { first: old.peers[1], peers: [old.peers[1], { ...make(), online: false }] };
  freeze(old);
  freeze(next);
  const kept = keepUnchanged(old, next);
  expect(kept).toStrictEqual(next);
  expect(kept.first.threads[1]).toBe(old.first.threads[1]);
});

it("tells every kind of difference apart", () => {
  const changes: ((s: ReturnType<typeof make>) => void)[] = [
    (s) => (s.online = false),
    (s) => (s.error = "Offline"),
    (s) => delete (s as Partial<typeof s>).error,
    (s) => delete s.tasks.a,
    (s) => (s.tasks.b = { subagents: 0 }),
    (s) => s.names.reverse(),
    (s) => s.names.push("two"),
    (s) => (s.threads[0].links = []),
    (s) => ((s as { tasks: unknown }).tasks = []),
    (s) => ((s as { names: unknown }).names = { 0: "one", 1: "two" }),
    (s) => ((s as { threads: unknown }).threads = null),
  ];
  for (const change of changes) {
    const [old, next, want] = [make(), make(), make()];
    change(next);
    change(want);
    const kept = keepUnchanged(old, next);
    expect(kept).toStrictEqual(want);
    expect(kept).not.toBe(old);
  }
  const old = make();
  expect(keepUnchanged(undefined, old)).toBe(old);
  expect(keepUnchanged(old, undefined)).toBeUndefined();
});
