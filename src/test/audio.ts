// Made-up audio for voice tests: a tone standing in for speech, and quiet noise for a room.

import { SPEECH_SAMPLE_RATE } from "@shared/pcm";

/** `seconds` of a 220 Hz tone at `amplitude`, standing in for speech, at `rate`. */
export function tone(seconds: number, amplitude: number, rate = SPEECH_SAMPLE_RATE): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / rate);
  return out;
}

/** `seconds` of quiet noise at about `amplitude`, standing in for a room. */
export function room(seconds: number, amplitude = 0.002): Float32Array {
  const out = new Float32Array(Math.round(seconds * SPEECH_SAMPLE_RATE));
  let seed = 1;
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 16807) % 2147483647;
    out[i] = amplitude * ((seed / 2147483647) * 2 - 1);
  }
  return out;
}
