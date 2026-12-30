import { rms } from "../shared/voiceActivity";

// Speaker-dependent templates, made on this phone. Compare isolated utterances
// so "Hey Nimis" inside a longer conversation can't open the microphone path.
export type Phrase = Float32Array[];

const window = Float32Array.from({ length: 320 }, (_, i) => Math.sin(Math.PI * i / 320) ** 2);
const coefficients = Float32Array.from({ length: 60 }, (_, i) => 2 * Math.cos(2 * Math.PI * (i + 1) / 160));

// Goertzel power in adjacent bands, log-scaled and centered for volume changes.
function spectrum(frame: Float32Array): Float32Array {
  const bands = new Float32Array(20);
  const input = frame.map((x, i) => x * window[i]);
  for (let k = 0; k < coefficients.length; k++) {
    const c = coefficients[k];
    let a = 0, b = 0;
    for (let i = 0; i < input.length; i++) {
      const next = input[i] + c * a - b;
      b = a;
      a = next;
    }
    bands[Math.floor(k / 3)] += a * a + b * b - c * a * b;
  }
  const floor = Math.max(1e-8, Math.max(...bands) * 0.0001);
  let mean = 0;
  for (let i = 0; i < bands.length; i++) mean += (bands[i] = Math.log(bands[i] + floor)) / bands.length;
  for (let i = 0; i < bands.length; i++) bands[i] -= mean;
  const norm = Math.hypot(...bands) || 1;
  return bands.map(x => x / norm);
}

// Above the usual quiet-room level, require sustained contrast as well
// as a clear peak. Keep a ceiling even for loud voices.
export const MAX_TEACHING_FLOOR = 0.03;

export function phrase(pcm: Float32Array, teaching = false): Phrase | string {
  const levels = Array.from({ length: Math.floor(pcm.length / 320) }, (_, i) => rms(pcm.subarray(i * 320, i * 320 + 320)));
  const peak = Math.max(0, ...levels);
  // Speech detection leaves a half-second pause. Estimate the room level from
  // its last 300 ms so a low-gain mic or steady fan doesn't set the boundaries.
  const floor = rms(pcm.subarray(-4800));
  if (teaching) {
    if (peak < 0.008) return "Too quiet. Speak a little louder.";
    if (peak > 0.95) return "Too loud. Speak more softly.";
    if (floor > MAX_TEACHING_FLOOR) return "Mic level high during pause. Try a quieter spot.";
    if (peak < floor * 6 || (floor > 0.015 && levels.filter(v => v >= floor * 6).length < 10)) {
      return "Voice unclear. Speak up, then pause.";
    }
  }
  const threshold = Math.max(0.0025, peak * 0.04, floor * 2.5);
  const first = levels.findIndex(v => v >= threshold);
  const end = levels.findLastIndex(v => v >= threshold) + 1;
  if (first < 0 || end - first < 17) return "Too short. Say the full phrase slowly.";
  if (end - first > 95) return "Too long. Say only the phrase and pause.";
  const result = [];
  for (let i = first; i < end; i++) result.push(spectrum(pcm.subarray(i * 320, i * 320 + 320)));
  return result;
}

// Dynamic time warping with a penalty for stretching a sound. Require a
// similar duration too, so one syllable can't stand in for several.
export function distance(a: Phrase, b: Phrase): number {
  if (Math.max(a.length, b.length) > 1.55 * Math.min(a.length, b.length)) return Infinity;
  let costs = new Float32Array(b.length + 1).fill(Infinity);
  costs[0] = 0;
  for (const x of a) {
    const row = new Float32Array(costs.length);
    row[0] = Infinity;
    for (let i = 0; i < b.length; i++) {
      let dot = 0;
      for (let k = 0; k < x.length; k++) dot += x[k] * b[i][k];
      row[i + 1] = 1 - dot + Math.min(costs[i], 0.2 + Math.min(costs[i + 1], row[i]));
    }
    costs = row;
  }
  return costs[b.length] / Math.max(a.length, b.length);
}
