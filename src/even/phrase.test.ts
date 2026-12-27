import { expect, it } from "vitest";
import { phrase } from "./phrase";

it.each([
  [0.01, 0, 0.68, "Too quiet"],
  [0.045, 0.013, 0.68, "Background too loud"],
  [0.06, 0.001, 0.3, "Too short"],
  [0.06, 0.001, 2, "Too long"],
] as const)("explains a rejected teaching sample at gain %f with noise %f for %fs", (gain, noise, seconds, reason) => {
  const pcm = Float32Array.from({ length: 16000 * (1 + seconds) }, (_, i) =>
    noise * Math.sin(i * 0.07) + (i < seconds * 16000 ? gain * Math.sin(i * 0.2) : 0));
  expect(phrase(pcm, true)).toContain(reason);
});

it("rejects a saturated microphone", () => {
  expect(phrase(new Float32Array(32000).fill(1), true)).toContain("Too loud");
});
