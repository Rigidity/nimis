import { describe, expect, it } from "vitest";
import { moveId } from "./reorder";

describe("moveId", () => {
  const ids = ["a", "b", "c", "d"];

  it("moves an item before or after another, in either direction", () => {
    expect(moveId(ids, "a", "c", "before")).toEqual(["b", "a", "c", "d"]);
    expect(moveId(ids, "a", "c", "after")).toEqual(["b", "c", "a", "d"]);
    expect(moveId(ids, "d", "a", "before")).toEqual(["d", "a", "b", "c"]);
    expect(moveId(ids, "d", "b", "after")).toEqual(["a", "b", "d", "c"]);
    expect(moveId(ids, "b", "d", "after")).toEqual(["a", "c", "d", "b"]);
  });

  it("leaves the order alone when dropped on itself or with an unknown id", () => {
    expect(moveId(ids, "b", "b", "after")).toBe(ids);
    expect(moveId(ids, "x", "b", "after")).toBe(ids);
    expect(moveId(ids, "b", "x", "before")).toBe(ids);
  });
});
