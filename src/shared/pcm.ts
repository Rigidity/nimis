// The audio voice input sends for transcription: 16 kHz mono 16-bit little-endian PCM, as base64 so it
// goes over IPC and the sandbox's JSON alike. Kept free of DOM and Node APIs beyond btoa and atob.

/** The sample rate Whisper takes, and recordings are decoded to. */
export const SPEECH_SAMPLE_RATE = 16_000;

/** Samples from -1 to 1 as base64 of 16-bit PCM. Out-of-range samples are clipped. */
export function encodePcm16(samples: Float32Array): string {
  return toBase64(pcm16(samples));
}

/** Samples from -1 to 1 as 16-bit little-endian PCM. Out-of-range samples are clipped. */
export function pcm16(samples: Float32Array, into = new Uint8Array(samples.length * 2), at = 0): Uint8Array {
  const view = new DataView(into.buffer, into.byteOffset);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(at + i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  return into;
}

/** Mono samples as a 16-bit PCM WAV file, at `rate` samples a second. */
export function wavBytes(samples: Float32Array, rate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per sample frame
  view.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  return pcm16(samples, bytes, 44);
}

/** Bytes as base64. */
export function toBase64(bytes: Uint8Array): string {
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
