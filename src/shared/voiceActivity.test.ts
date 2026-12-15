import { describe, expect, it } from "vitest";
import { SPEECH_SAMPLE_RATE } from "./pcm";
import { room, tone } from "../test/audio";
import { Downsampler, rms, VoiceActivity, type VoiceActivityEvent } from "./voiceActivity";

/** Pushes `audio` in browser-sized chunks, as a microphone would. */
function feed(vad: VoiceActivity, ...audio: Float32Array[]): VoiceActivityEvent[] {
  const events: VoiceActivityEvent[] = [];
  for (const a of audio) for (let i = 0; i < a.length; i += 1365) events.push(...vad.push(a.subarray(i, i + 1365)));
  return events;
}

describe("VoiceActivity", () => {
  it("finds an utterance between quiet stretches, with the pre-roll before it", () => {
    const vad = new VoiceActivity();
    const events = feed(vad, room(1), tone(1, 0.1), room(1));
    expect(events.map((e) => e.type)).toEqual(["start", "end"]);
    const end = events[1] as { type: "end"; pcm: Float32Array };
    // The second of speech, up to 0.4 s before it, and the 0.7 s of quiet that ended it.
    const seconds = end.pcm.length / SPEECH_SAMPLE_RATE;
    expect(seconds).toBeGreaterThan(1.6);
    expect(seconds).toBeLessThan(2.2);
    expect(vad.speaking).toBe(false);
  });

  it("is speaking from the start until the end", () => {
    const vad = new VoiceActivity();
    feed(vad, room(0.5), tone(0.3, 0.1));
    expect(vad.speaking).toBe(true);
    feed(vad, room(1));
    expect(vad.speaking).toBe(false);
  });

  it("doesn't end at a short pause mid-sentence", () => {
    const vad = new VoiceActivity();
    const events = feed(vad, room(0.5), tone(0.5, 0.1), room(0.3), tone(0.5, 0.1), room(1));
    expect(events.map((e) => e.type)).toEqual(["start", "end"]);
  });

  it("drops a click too short to be speech", () => {
    const vad = new VoiceActivity();
    expect(feed(vad, room(0.5), tone(0.1, 0.2), room(1)).map((e) => e.type)).toEqual(["start", "discard"]);
  });

  it("ignores steady background noise, however loud, once it has learnt it", () => {
    const vad = new VoiceActivity();
    // A fan: quiet enough to start under the bar, then learnt as the floor as it slowly rises.
    expect(feed(vad, room(1, 0.01), room(3, 0.015), room(3, 0.02))).toEqual([]);
  });

  it("cuts off an utterance that never goes quiet", () => {
    const vad = new VoiceActivity({ maxUtteranceMs: 2_000 });
    const events = feed(vad, room(0.5), tone(3, 0.1));
    // Sent at two seconds; the talking that goes on is the next utterance.
    expect(events.map((e) => e.type)).toEqual(["start", "end", "start"]);
    expect((events[1] as { pcm: Float32Array }).pcm.length / SPEECH_SAMPLE_RATE).toBeCloseTo(2, 1);
  });

  it("takes louder, longer speech to start while guarded", () => {
    const quiet = new VoiceActivity();
    quiet.setGuarded(true);
    // An echo of the assistant's voice: speech-loud for a normal start, but under the guarded bar.
    expect(feed(quiet, room(0.5), tone(1, 0.03), room(1))).toEqual([]);
    const brief = new VoiceActivity();
    brief.setGuarded(true);
    // Loud, but over before the guarded start's quarter of a second.
    expect(feed(brief, room(0.5), tone(0.15, 0.2), room(1))).toEqual([]);
    const talking = new VoiceActivity();
    talking.setGuarded(true);
    expect(feed(talking, room(0.5), tone(1, 0.2), room(1)).map((e) => e.type)).toEqual(["start", "end"]);
  });

  it("forgets an utterance on reset", () => {
    const vad = new VoiceActivity();
    feed(vad, room(0.5), tone(0.5, 0.1));
    vad.reset();
    expect(vad.speaking).toBe(false);
    expect(feed(vad, room(1))).toEqual([]);
  });
});

describe("Downsampler", () => {
  it("brings 48 kHz down to 16 kHz across chunks of any size", () => {
    const down = new Downsampler(48_000);
    const input = tone(1, 0.5, 48_000);
    const parts: Float32Array[] = [];
    for (let i = 0; i < input.length; i += 1000) parts.push(down.push(input.subarray(i, i + 1000)));
    const total = parts.reduce((n, p) => n + p.length, 0);
    expect(total).toBe(16_000);
    // The tone comes through at about the same loudness.
    const out = new Float32Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    expect(rms(out)).toBeCloseTo(rms(input), 1);
  });

  it("handles a rate that isn't a multiple of 16 kHz", () => {
    const down = new Downsampler(44_100);
    let total = 0;
    const input = tone(2, 0.5, 44_100);
    for (let i = 0; i < input.length; i += 512) total += down.push(input.subarray(i, i + 512)).length;
    expect(Math.abs(total - 32_000)).toBeLessThanOrEqual(1);
  });

  it("passes 16 kHz through and refuses lower rates", () => {
    expect(new Downsampler(16_000).push(new Float32Array([0.1, 0.2]))).toEqual(new Float32Array([0.1, 0.2]));
    expect(() => new Downsampler(8_000)).toThrow();
  });
});
