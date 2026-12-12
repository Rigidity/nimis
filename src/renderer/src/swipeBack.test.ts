import { describe, expect, it } from "vitest";
import { isBackSwipe } from "./swipeBack";

describe("isBackSwipe", () => {
  it("takes a long swipe to the right", () => {
    expect(isBackSwipe({ x: 20, y: 400 }, { x: 200, y: 430 })).toBe(true);
  });

  it("ignores a short one", () => {
    expect(isBackSwipe({ x: 20, y: 400 }, { x: 80, y: 400 })).toBe(false);
  });

  it("ignores a swipe to the left", () => {
    expect(isBackSwipe({ x: 300, y: 400 }, { x: 50, y: 400 })).toBe(false);
  });

  it("ignores a scroll that drifts sideways", () => {
    expect(isBackSwipe({ x: 20, y: 600 }, { x: 140, y: 300 })).toBe(false);
  });
});
