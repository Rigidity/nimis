import { describe, expect, it } from "vitest";
import type { Thread, ThreadGroup } from "@shared/types";
import { dropChange, groupThreads, shownGroup } from "./groupView";

const thread = (id: string, groupId: string | null) => ({ id, groupId }) as Thread;
const group = (id: string) => ({ id, projectId: "p", name: id, position: 0, collapsed: false, createdAt: 0 }) as ThreadGroup;

describe("groupThreads", () => {
  it("splits threads among the groups in their order, keeping each one's order", () => {
    const threads = [thread("a", "g2"), thread("b", null), thread("c", "g1"), thread("d", "g2")];
    const out = groupThreads(threads, [group("g1"), group("g2"), group("empty")]);
    expect(out.ungrouped.map((t) => t.id)).toEqual(["b"]);
    expect(out.groups.map(({ group: g, threads: ts }) => [g.id, ts.map((t) => t.id)])).toEqual([
      ["g1", ["c"]],
      ["g2", ["a", "d"]],
      ["empty", []],
    ]);
  });

  it("counts a thread whose group is gone as ungrouped", () => {
    const out = groupThreads([thread("a", "deleted")], [group("g1")]);
    expect(out.ungrouped.map((t) => t.id)).toEqual(["a"]);
    expect(shownGroup(thread("a", "deleted"), [group("g1")])).toBeNull();
    expect(shownGroup(thread("a", "g1"), [group("g1")])).toBe("g1");
  });
});

describe("dropChange", () => {
  // Threads a and b are ungrouped, c and d are in g1; groups g1 and g2.
  const groups: Record<string, string | null> = { a: null, b: null, c: "g1", d: "g1" };
  const groupOf = (id: string) => groups[id] ?? null;
  const threads = ["a", "b", "c", "d"];
  const drag = (id: string) => ({ kind: "thread" as const, id, projectId: "p" });

  it("reorders a thread among its own group's threads without regrouping it", () => {
    expect(dropChange(drag("d"), "c", "before", threads, groupOf)).toEqual({ order: ["a", "b", "d", "c"], group: undefined });
  });

  it("moves a thread into the group of the thread it's dropped beside, or out of any", () => {
    expect(dropChange(drag("a"), "c", "after", threads, groupOf)).toEqual({ order: ["b", "c", "a", "d"], group: "g1" });
    // Already next to it in the order: only its group changes.
    expect(dropChange(drag("b"), "c", "before", threads, groupOf)).toEqual({ order: null, group: "g1" });
    expect(dropChange(drag("c"), "b", "after", threads, groupOf)).toEqual({ order: null, group: null });
  });

  it("puts a thread dropped on a group's header into it, unless it's there already", () => {
    expect(dropChange(drag("a"), "g2", "into", threads, groupOf)).toEqual({ order: null, group: "g2" });
    expect(dropChange(drag("c"), "g1", "into", threads, groupOf)).toBeNull();
  });

  it("changes nothing when dropped in its own place", () => {
    expect(dropChange(drag("c"), "c", "after", threads, groupOf)).toBeNull();
    expect(dropChange(drag("c"), "d", "before", threads, groupOf)).toBeNull();
  });

  it("only ever reorders groups and projects", () => {
    const group = { kind: "group" as const, id: "g2", projectId: "p" };
    expect(dropChange(group, "g1", "before", ["g1", "g2"], groupOf)).toEqual({ order: ["g2", "g1"] });
    expect(dropChange(group, "g1", "after", ["g1", "g2"], groupOf)).toBeNull();
    expect(dropChange({ kind: "project", id: "p2" }, "p1", "before", ["p1", "p2"], groupOf)).toEqual({ order: ["p2", "p1"] });
  });
});
