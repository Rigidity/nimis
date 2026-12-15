import { describe, expect, it } from "vitest";
import type { Thread, ThreadGroup } from "@shared/types";
import { groupThreads, shownGroup } from "./groupView";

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
