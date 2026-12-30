import { expect, it } from "vitest";
import { phrase } from "./phrase";

it.each([
  [0.01, 0, 0.68, "Too quiet"],
  [0.045, 0.013, 0.68, "Voice unclear"],
  [0.4, 0.05, 0.68, "Mic level high"],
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

it("rejects a brief peak over a weak phrase on an elevated baseline", () => {
  const pcm = Float32Array.from({ length: 32000 }, (_, i) =>
    0.028 * Math.sin(i * 0.07) + (i < 320 ? 0.3 : i < 12000 ? 0.09 : 0) * Math.sin(i * 0.2));
  expect(phrase(pcm, true)).toContain("Voice unclear");
});
