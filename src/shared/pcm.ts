// The audio voice input sends for transcription: 16 kHz mono 16-bit little-endian PCM, as base64 so it
// goes over IPC and the sandbox's JSON alike. Kept free of DOM and Node APIs beyond btoa and atob.

/** The sample rate Whisper takes, and recordings are decoded to. */
export const SPEECH_SAMPLE_RATE = 16_000;

/** Samples from -1 to 1 as base64 of 16-bit PCM. Out-of-range samples are clipped. */
export function encodePcm16(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  // btoa takes a binary string; build it in chunks, since spreading a long array overflows the stack.
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The reverse of encodePcm16. Throws if `audio` isn't base64 of whole 16-bit samples. */
export function decodePcm16(audio: string): Float32Array {
  const binary = atob(audio);
  if (binary.length % 2) throw new Error("The recording isn't 16-bit audio.");
  const samples = new Float32Array(binary.length / 2);
  for (let i = 0; i < samples.length; i++) {
    const value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
    samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return samples;
}
