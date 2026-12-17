import { describe, expect, it } from "vitest";
import type { Project, Thread, ThreadStatus } from "@shared/types";
import { ancestorIds, descendants, nestThreads, projectLabels, sidebarGroups, rollUp, threadsToSettle, unsettledDescendants } from "./threadTree";

function thread(id: string, parentId: string | null = null, extra: Partial<Thread> = {}): Thread {
  return { id, parentId, status: "idle" as ThreadStatus, settledAt: null, title: id, ...extra } as Thread;
}

const ids = (nodes: ReturnType<typeof nestThreads>): unknown => nodes.map((n) => (n.children.length ? { [n.thread.id]: ids(n.children) } : n.thread.id));

it("distinguishes duplicate project names even with a shared parent name", () => {
  const projects = [
    { id: "a", name: "api", path: "/work/client/api" },
    { id: "b", name: "api", path: "/personal/client/api" },
    { id: "c", name: "docs", path: "/personal/docs" },
  ] as Project[];
  expect([...projectLabels(projects).values()]).toEqual(["work/client/api", "personal/client/api", "docs"]);
});

it("keeps generated labels distinct from custom project names", () => {
  const projects = [
    { id: "a", name: "api", path: "/team/work/api" },
    { id: "b", name: "api", path: "/personal/api" },
    { id: "c", name: "work/api", path: "/custom" },
  ] as Project[];
  expect([...projectLabels(projects).values()]).toEqual(["team/work/api", "personal/api", "work/api"]);
});

describe("sidebarGroups", () => {
  const projects = [{ id: "a", collapsed: true }, { id: "b" }] as Project[];
  const row = (id: string, projectId: string, createdAt: number, extra: Partial<Thread> = {}) =>
    thread(id, null, { projectId, createdAt, snoozedUntil: null, ...extra });

  it("interleaves projects and children by completion, ignoring folds, streaming updates and the pinned assistant", () => {
    const threads = [
      row("parent", "a", 1, { updatedAt: 10, status: "running" }),
      row("other", "b", 3),
      row("child", "a", 2, { parentId: "parent", activityAt: 4 }),
      row("assistant", "a", 5, { assistant: true }),
    ];
    const recent = sidebarGroups(projects, threads, true);
    expect(recent).toHaveLength(1);
    expect(ids(recent[0].active)).toEqual(["child", "other", "parent"]);
    const [folded] = sidebarGroups(projects, threads, false);
    expect(folded.active).toEqual([]);
    expect(folded.activeThreads.map((t) => t.id)).toEqual(["parent", "child"]);
    const expanded = projects.map((p) => ({ ...p, collapsed: false }));
    expect(sidebarGroups(expanded, threads, false).map((g) => ids(g.active))).toEqual([[{ parent: ["child"] }], ["other"]]);
  });

  it("breaks ties by manual order and keeps snoozed and settled work in their own lists", () => {
    const [group] = sidebarGroups(projects, [
      row("b", "b", 2), row("a", "a", 1, { activityAt: 2 }),
      row("later", "b", 3, { snoozedUntil: 9 }), row("soon", "a", 4, { snoozedUntil: 8 }),
      row("old", "a", 5, { settledAt: 6 }), row("new", "b", 6, { settledAt: 7 }),
    ], true);
    expect(ids(group.active)).toEqual(["a", "b"]);
    expect(group.snoozed.map((t) => t.id)).toEqual(["soon", "later"]);
    expect(group.settled.map((t) => t.id)).toEqual(["new", "old"]);
  });
});

describe("nestThreads", () => {
  it("nests threads under the thread that started them, keeping the order at each level", () => {
    const threads = [thread("a"), thread("c1", "a"), thread("b"), thread("g", "c2"), thread("c2", "a")];
    expect(ids(nestThreads(threads))).toEqual([{ a: ["c1", { c2: ["g"] }] }, "b"]);
  });

  it("leaves a thread at the top level when the thread that started it isn't in the group", () => {
    // Settled, snoozed, in another project, or deleted: the child shows on its own.
    expect(ids(nestThreads([thread("c", "gone"), thread("d", "c")]))).toEqual([{ c: ["d"] }]);
  });

  it("doesn't lose threads that form a loop", () => {
    expect(ids(nestThreads([thread("x", "y"), thread("y", "x"), thread("self", "self")]))).toEqual(["x", "y", "self"]);
  });
});

describe("descendants", () => {
  it("lists every nested thread, parents first", () => {
    const [root] = nestThreads([thread("a"), thread("b", "a"), thread("c", "b"), thread("d", "a")]);
    expect(descendants(root).map((t) => t.id)).toEqual(["b", "c", "d"]);
  });
});

describe("ancestorIds", () => {
  it("lists the threads that started a thread, nearest first, stopping at a loop or a missing thread", () => {
    const threads = [thread("a"), thread("b", "a"), thread("c", "b"), thread("x", "y"), thread("y", "x"), thread("orphan", "gone")];
    expect(ancestorIds("c", threads)).toEqual(["b", "a"]);
    expect(ancestorIds("a", threads)).toEqual([]);
    expect(ancestorIds("x", threads)).toEqual(["y"]);
    expect(ancestorIds("orphan", threads)).toEqual(["gone"]);
    // A loop further up the chain, which the opened thread isn't part of, ends too.
    const loop = [thread("a", "b"), thread("b", "a"), thread("c", "a")];
    expect(ancestorIds("c", loop)).toEqual(["a", "b"]);
  });
});

describe("rollUp", () => {
  it("counts the threads working and those waiting on the user", () => {
    const threads = [
      thread("run", null, { status: "running" }),
      thread("setup", null, { status: "setting-up" }),
      thread("subs", null, { status: "idle" }),
      thread("approval", null, { status: "awaiting-approval" }),
      thread("seen", null, { status: "idle" }),
    ];
    const waiting = (t: Thread) => t.id === "approval";
    expect(rollUp(threads, waiting, { subs: { subagents: 1, otherTasks: 0 } })).toEqual({ text: "3 working, 1 needs you", needsYou: 1 });
    expect(rollUp([threads[3], { ...threads[3], id: "x" }], () => true, {})).toEqual({ text: "2 need you", needsYou: 2 });
    expect(rollUp([threads[4]], () => false, {})).toBeNull();
  });
});

describe("unsettledDescendants", () => {
  it("offers the unsettled threads it started, at any depth, but not ones still being set up", () => {
    const threads = [
      thread("p"),
      thread("a", "p"),
      thread("done", "p", { settledAt: 1 }),
      thread("deep", "done"),
      thread("setup", "p", { status: "creating" }),
      thread("other"),
    ];
    expect(unsettledDescendants(threads[0], threads).map((t) => t.id)).toEqual(["a", "deep"]);
    expect(unsettledDescendants(threads[5], threads)).toEqual([]);
  });
});

describe("threadsToSettle", () => {
  it("settles only the thread, or it and the threads it started, as the user answered", () => {
    const threads = [thread("p"), thread("a", "p"), thread("b", "a")];
    expect(threadsToSettle(threads[0], threads, false).map((t) => t.id)).toEqual(["p"]);
    expect(threadsToSettle(threads[0], threads, true).map((t) => t.id)).toEqual(["p", "a", "b"]);
  });
});
