// Hands-free conversation's ears: finding where speech starts and ends in a stream of microphone audio
// (voice activity detection), and bringing that audio down to the 16 kHz Whisper takes. Kept free of
// DOM and Node APIs, so any device that can deliver audio samples can use it, and it can be tested.
//
// It goes by loudness against a noise floor it learns as it listens, rather than a model: that's
// enough to tell when someone is talking near the microphone, costs nothing, and needs no download.
// While the assistant is speaking (`guarded`), it takes louder and longer speech to count, so the
// assistant's own voice coming back through the speakers doesn't interrupt it.

import { SPEECH_SAMPLE_RATE } from "./pcm";

/** The length of the frames loudness is measured over: 20 ms, at 16 kHz. */
const FRAME_MS = 20;
const FRAME_SAMPLES = (SPEECH_SAMPLE_RATE * FRAME_MS) / 1000;

export interface VoiceActivityOptions {
  /** How quiet it has to stay for that long for an utterance to be over. */
  endSilenceMs: number;
  /** How much audio from before speech was noticed is kept, so the first syllable isn't cut. */
  preRollMs: number;
  /** An utterance with less loud audio than this is dropped as a cough, a click or a door. */
  minSpeechMs: number;
  /** An utterance this long is cut off there and handed on, so one that never goes quiet still gets sent. */
  maxUtteranceMs: number;
  /** How loud speech must be over the noise floor (as a multiple of it), and at the least, to count. */
  startRatio: number;
  minLevel: number;
  /** The same while guarded (the assistant is speaking): louder, and held for longer. */
  guardedRatio: number;
  guardedMinLevel: number;
  /** How many of the last few frames must be loud to start an utterance, normally and while guarded. */
  startFrames: number;
  guardedStartFrames: number;
}

const DEFAULT_VOICE_ACTIVITY: VoiceActivityOptions = {
  endSilenceMs: 800,
  preRollMs: 400,
  minSpeechMs: 200,
  maxUtteranceMs: 30_000,
  startRatio: 3.5,
  minLevel: 0.012,
  guardedRatio: 6,
  guardedMinLevel: 0.05,
  startFrames: 4,
  guardedStartFrames: 12,
};

export type VoiceActivityEvent =
  /** Someone started talking. */
  | { type: "start" }
  /** They stopped: what they said, as 16 kHz samples, pre-roll included. */
  | { type: "end"; pcm: Float32Array }
  /** What sounded like the start of speech was too short to be any. */
  | { type: "discard" };

/** The loudness (RMS) of `samples`. */
export function rms(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** Loudness (RMS) on a meter, from 0 to 1. Speech sits around an RMS of 0.02 to 0.2; spread that over it. */
export function meterLevel(loudness: number): number {
  return Math.min(1, loudness * 6);
}

/** Finds utterances in 16 kHz audio pushed to it in chunks of any size. */
export class VoiceActivity {
  private readonly options: VoiceActivityOptions;
  /** Samples not yet making up a whole frame. */
  private partial = new Float32Array(FRAME_SAMPLES);
  private partialLength = 0;
  /** The noise floor: how loud the room is when nobody's talking. */
  private floor = 0.005;
  /** Recent frames, before speech was noticed, as the pre-roll. */
  private recent: Float32Array[] = [];
  /** Whether each of the last few frames was loud. */
  private loud: boolean[] = [];
  /** The utterance going on, if one is. */
  private utterance: { frames: Float32Array[]; loudFrames: number; quietFrames: number } | null = null;
  private guarded = false;
  /** The last frame's loudness, from 0 to 1, for a meter. */
  level = 0;

  constructor(options: Partial<VoiceActivityOptions> = {}) {
    this.options = { ...DEFAULT_VOICE_ACTIVITY, ...options };
  }

  /** Whether someone is talking (an utterance has started and not ended). */
  get speaking(): boolean {
    return this.utterance !== null;
  }

  /** True while an utterance or a potential onset is crossing a permission boundary.
   * Check before dropping quiet pre-roll so a phrase in progress isn't split. */
  get detectingSpeech(): boolean {
    return this.speaking || this.loud.includes(true) ||
      (this.partialLength > 0 && rms(this.partial.subarray(0, this.partialLength)) >= this.threshold());
  }

  private threshold(): number {
    const o = this.options;
    return this.guarded ? Math.max(this.floor * o.guardedRatio, o.guardedMinLevel) : Math.max(this.floor * o.startRatio, o.minLevel);
  }

  /**
   * Takes louder, longer speech to start an utterance, while the assistant is speaking. An utterance
   * already going on carries on.
   */
  setGuarded(guarded: boolean): void {
    if (guarded === this.guarded) return;
    this.guarded = guarded;
    this.loud = [];
  }

  /** Forget the utterance, retaining the learnt floor unless a pause was measured separately. */
  reset(floor = this.floor): void {
    this.floor = Math.min(0.05, Math.max(0.001, floor));
    this.utterance = null;
    this.recent = [];
    this.loud = [];
    this.partialLength = 0;
  }

  push(samples: Float32Array): VoiceActivityEvent[] {
    const events: VoiceActivityEvent[] = [];
    let at = 0;
    while (at < samples.length) {
      const take = Math.min(FRAME_SAMPLES - this.partialLength, samples.length - at);
      this.partial.set(samples.subarray(at, at + take), this.partialLength);
      this.partialLength += take;
      at += take;
      if (this.partialLength < FRAME_SAMPLES) break;
      const frame = this.partial;
      this.partial = new Float32Array(FRAME_SAMPLES);
      this.partialLength = 0;
      const event = this.frame(frame);
      if (event) events.push(event);
    }
    return events;
  }

  private frame(frame: Float32Array): VoiceActivityEvent | null {
    const o = this.options;
    const level = rms(frame);
    this.level = meterLevel(level);
    const threshold = this.threshold();
    const u = this.utterance;
    if (u) {
      u.frames.push(frame);
      // Speech trails off quieter than it starts: a lower bar to keep going than to start.
      if (level >= threshold * 0.6) {
        u.loudFrames++;
        u.quietFrames = 0;
      } else u.quietFrames++;
      const long = u.frames.length * FRAME_MS >= o.maxUtteranceMs;
      if (u.quietFrames * FRAME_MS < o.endSilenceMs && !long) return null;
      this.utterance = null;
      this.recent = [];
      this.loud = [];
      if (u.loudFrames * FRAME_MS < o.minSpeechMs) return { type: "discard" };
      return { type: "end", pcm: concat(u.frames) };
    }
    // Learnt only between utterances, and not from the assistant's own voice: quick to come down,
    // slow to go up, so speech that hasn't been noticed yet doesn't raise it much.
    if (!this.guarded) this.floor = Math.min(0.05, Math.max(0.001, level < this.floor ? this.floor * 0.9 + level * 0.1 : this.floor * 0.995 + level * 0.005));
    this.recent.push(frame);
    if (this.recent.length > o.preRollMs / FRAME_MS) this.recent.shift();
    const needed = this.guarded ? o.guardedStartFrames : o.startFrames;
    this.loud.push(level >= threshold);
    // One quiet frame among them (between syllables) still counts.
    const window = needed + 1;
    if (this.loud.length > window) this.loud.shift();
    if (this.loud.filter(Boolean).length < needed) return null;
    this.utterance = { frames: this.recent, loudFrames: needed, quietFrames: 0 };
    this.recent = [];
    this.loud = [];
    return { type: "start" };
  }
}

function concat(frames: Float32Array[]): Float32Array {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

/**
 * Brings audio at the microphone's rate down to 16 kHz as it arrives, averaging the samples each new
 * one stands for (which also filters out what 16 kHz can't hold). Keeps what's left over between chunks.
 */
export class Downsampler {
  private readonly ratio: number;
  private carry = new Float32Array(0);
  /** Where the next output sample starts, in the carried samples. */
  private position = 0;

  constructor(fromRate: number, toRate = SPEECH_SAMPLE_RATE) {
    if (fromRate < toRate) throw new Error(`The microphone's rate (${fromRate} Hz) is below ${toRate} Hz.`);
    this.ratio = fromRate / toRate;
  }

  push(chunk: Float32Array): Float32Array {
    if (this.ratio === 1) return chunk.slice();
    const input = new Float32Array(this.carry.length + chunk.length);
    input.set(this.carry);
    input.set(chunk, this.carry.length);
    // One spare, in case rounding lets one more fit than the division says.
    const out = new Float32Array(Math.max(0, Math.floor((input.length - this.position) / this.ratio)) + 1);
    let count = 0;
    while (this.position + this.ratio <= input.length) {
      const from = Math.floor(this.position);
      const to = Math.floor(this.position + this.ratio);
      let sum = 0;
      for (let i = from; i < to; i++) sum += input[i]!;
      out[count++] = sum / (to - from);
      this.position += this.ratio;
    }
    const keep = Math.floor(this.position);
    this.carry = input.slice(keep);
    this.position -= keep;
    return out.subarray(0, count);
  }
}
