import { describe, expect, it } from "vitest";
import { moveId, restoreProjectOrder } from "./reorder";

describe("moveId", () => {
  const ids = ["a", "b", "c", "d"];

  it("moves an item before or after another, in either direction", () => {
    expect(moveId(ids, "a", "c", "before")).toEqual(["b", "a", "c", "d"]);
    expect(moveId(ids, "a", "c", "after")).toEqual(["b", "c", "a", "d"]);
    expect(moveId(ids, "d", "a", "before")).toEqual(["d", "a", "b", "c"]);
    expect(moveId(ids, "d", "b", "after")).toEqual(["a", "b", "d", "c"]);
    expect(moveId(ids, "b", "d", "after")).toEqual(["a", "c", "d", "b"]);
  });

  it("returns the same array when the drop changes nothing", () => {
    expect(moveId(ids, "b", "b", "after")).toBe(ids);
    expect(moveId(ids, "b", "a", "after")).toBe(ids);
    expect(moveId(ids, "b", "c", "before")).toBe(ids);
    expect(moveId(ids, "x", "b", "after")).toBe(ids);
    expect(moveId(ids, "b", "x", "before")).toBe(ids);
  });
});

it("restores a failed reorder without undoing a collapse received during recovery", () => {
  const a = { id: "a", position: 1, createdAt: 0, collapsed: false };
  const b = { ...a, id: "b", position: 2 };
  const live = [{ ...b, position: 1 }, { ...a, position: 2, collapsed: true }];
  expect(restoreProjectOrder(live, [a, b])).toEqual([{ ...a, collapsed: true }, b]);
});
