// The page's audio helpers shared by voice input, Read aloud and conversations: opening the
// microphone (with its errors worded for the user), a moment of silence, and WAV data as a playable URL.

import { toBase64, wavBytes } from "@shared/pcm";
import { errorText } from "./errors";
import { viaHttp } from "./httpBridge";

const NO_MICROPHONE_API = "The microphone can't be used on this page: browsers only allow it over HTTPS. Open Nimis through its https:// address (tailscale serve) to use your voice.";

/**
 * The microphone, with echo cancellation and noise suppression. Rejects with an error worded for the
 * user when it can't be had (not allowed, none, or a page that isn't secure).
 */
export async function openMicrophone(audio: MediaTrackConstraints = {}): Promise<MediaStream> {
  // Browsers only offer the microphone to secure pages: nimis opened over plain HTTP from another device has none.
  if (!navigator.mediaDevices?.getUserMedia) throw new Error(NO_MICROPHONE_API);
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, ...audio } });
  } catch (err) {
    throw new Error(microphoneError(err));
  }
}

/** What to tell the user when the microphone can't be used. */
function microphoneError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    // The microphone is this device's, whichever computer runs Nimis.
    // An iPad calls itself a Mac, but has a touchscreen.
    if (navigator.platform.startsWith("Mac") && !navigator.maxTouchPoints) return "Nimis isn't allowed to use the microphone. Allow it in System Settings → Privacy & Security → Microphone, then try again.";
    if (viaHttp()) return "Nimis isn't allowed to use the microphone. Allow it for this site in your browser's settings, then try again.";
    // Linux Mint has no microphone permission for apps like this one.
    return "Nimis can't use the microphone. Check that the right one is selected under Input in your Sound settings, then try again.";
  }
  if (name === "NotFoundError") return "No microphone was found.";
  return `The microphone couldn't be started: ${errorText(err)}`;
}

/** A tenth of a second of silence, at 8 kHz, played on a tap so a phone lets the page play audio later without one. */
export const SILENCE = `data:audio/wav;base64,${toBase64(wavBytes(new Float32Array(800), 8_000))}`;

/** Base64 of a WAV file as an address an audio element can play, to be released with URL.revokeObjectURL. */
export function wavUrl(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
}
