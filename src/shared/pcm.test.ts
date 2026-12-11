import { describe, expect, it } from "vitest";
import { decodePcm16, encodePcm16 } from "./pcm";

describe("PCM for transcription", () => {
  it("survives the trip to the backend to within a 16-bit step", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.123456]);
    const back = decodePcm16(encodePcm16(samples));
    expect(back).toHaveLength(samples.length);
    for (let i = 0; i < samples.length; i++) expect(back[i]).toBeCloseTo(samples[i]!, 4);
  });

  it("clips samples out of range", () => {
    expect([...decodePcm16(encodePcm16(new Float32Array([2, -3])))]).toEqual([0x7fff / 0x8000, -1]);
  });

  it("encodes long recordings", () => {
    // A minute at 16 kHz: more bytes than one String.fromCharCode call can take.
    const minute = new Float32Array(16_000 * 60).map((_, i) => Math.sin(i / 10));
    expect(decodePcm16(encodePcm16(minute))).toHaveLength(minute.length);
  });

  it("refuses audio that isn't whole 16-bit samples", () => {
    expect(() => decodePcm16(btoa("abc"))).toThrow(/16-bit/);
  });
});
