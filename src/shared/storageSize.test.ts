import { describe, expect, it } from "vitest";
import type { StorageSize } from "./types";
import { addSizes, NO_SIZE } from "./storageSize";

describe("addSizes", () => {
  it("adds the bytes, keeps any flag one has, and says when the oldest was measured", () => {
    const a: StorageSize = { bytes: 10, buildBytes: 4, measuring: true, partial: false, failed: false, measuredAt: 2000 };
    const b: StorageSize = { bytes: 5, buildBytes: 0, measuring: false, partial: true, failed: true, measuredAt: 1000 };
    expect(addSizes([a, b, { ...NO_SIZE }])).toEqual({ bytes: 15, buildBytes: 4, measuring: true, partial: true, failed: true, measuredAt: 1000 });
    expect(addSizes([])).toEqual(NO_SIZE);
  });
});
