import { describe, expect, it } from "vitest";
import { alignAnimations } from "./animationSync";

const anim = (animationName: string, iterations: number, playState: AnimationPlayState = "running") => ({
  animationName,
  playState,
  startTime: 1234 as number | null,
  effect: { getTiming: () => ({ iterations }) },
});

describe("alignAnimations", () => {
  it("starts endless animations of that name at the timeline's origin", () => {
    const spin = anim("spin", Infinity);
    const other = anim("pulse", Infinity);
    alignAnimations([spin, other], "spin");
    expect(spin.startTime).toBe(0);
    expect(other.startTime).toBe(1234);
  });

  it("leaves one-off animations, like a menu opening, alone", () => {
    const enter = anim("enter", 1);
    alignAnimations([enter], "enter");
    expect(enter.startTime).toBe(1234);
  });

  it("leaves paused animations alone", () => {
    const paused = anim("spin", Infinity, "paused");
    alignAnimations([paused], "spin");
    expect(paused.startTime).toBe(1234);
  });
});
