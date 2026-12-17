// Voice input's logic, kept free of React so it can be tested: the push-to-talk shortcut, where the
// transcript goes in the draft, telling a silent recording, and how the model's progress reads.

import { insertAt } from "@shared/templates";
import type { SpeechState } from "@shared/types";
import { isMac, type ShortcutKey } from "./shortcuts";

/** How long the shortcut has to be held for letting go of it to stop the recording (push to talk). A shorter press toggles. */
export const HOLD_MS = 400;

/** The longest recording, in milliseconds; one still going then stops and is transcribed. */
export const MAX_RECORDING_MS = 10 * 60_000;

/** The dictation shortcut: ⌘⇧Space on a Mac, Ctrl+Shift+Space elsewhere. */
export function isVoiceShortcut(e: ShortcutKey & { code: string }, mac = isMac): boolean {
  if (e.isComposing || e.altKey || !e.shiftKey || e.code !== "Space") return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** Whether a key coming up ends holding the shortcut: its Space, or one of its modifiers. */
export function releasesVoiceShortcut(e: { key: string; code: string }, mac = isMac): boolean {
  return e.code === "Space" || e.key === "Shift" || e.key === (mac ? "Meta" : "Control");
}

/** How the shortcut is written in a tooltip. */
export function voiceShortcutLabel(mac = isMac): string {
  return mac ? "⌘⇧Space" : "Ctrl+Shift+Space";
}

/**
 * The draft with `text` in place of its selection (or at the caret), spaced from the words around it,
 * and where the caret goes after it.
 */
export function insertTranscript(draft: string, start: number, end: number, text: string): { value: string; caret: number } {
  const before = draft.slice(0, Math.min(start, end));
  const after = draft.slice(Math.max(start, end));
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? " " : "";
  const { draft: value, cursor } = insertAt(draft, start, end, lead + text + trail);
  return { value, caret: cursor - trail.length };
}

/**
 * Whether a recording is too quiet to hold speech. Whisper makes up words ("Thank you.") for silence,
 * so a silent recording isn't sent.
 */
export function isSilent(samples: Float32Array): boolean {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  return peak < 0.01;
}

/** What the composer says about the model while it isn't ready, or null when there's nothing to say. */
export function speechProgressText(state: SpeechState): string | null {
  if (state.status === "downloading") {
    const percent = state.total ? Math.floor((state.loaded / state.total) * 100) : 0;
    return `Downloading model, ${percent}% of ${Math.round(state.total / 1_000_000)} MB…`;
  }
  if (state.status === "loading") return "Loading model…";
  // Stopping tries again, and says why in a toast if it fails again.
  if (state.status === "failed") return "Model didn't load";
  return null;
}

/** A recording's length as "0:07". */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Claim before the first await, including model preparation and the microphone prompt.
// A cancelled request may release its stream after another recording has started.
let dictation: object | null = null;
export function dictating(): boolean {
  return dictation !== null;
}

export function claimDictation(recording: object): boolean {
  if (dictating()) return false;
  dictation = recording;
  return true;
}

export function releaseDictation(recording: object): void {
  if (dictation === recording) dictation = null;
}

// The global dictation shortcut runs in capture, before a dialog handles keys.
export function allowDictation(root: Pick<Document, "querySelector">): boolean {
  return !root.querySelector("[role=alertdialog], [data-private-threads]");
}

export type DictationPhase = "idle" | "starting" | "recording" | "transcribing";

export function voiceBusyMarker(phase: DictationPhase) {
  return phase === "idle" ? undefined : "";
}

export function allowPrivateDialog(conversation: string | null, root: Pick<Document, "querySelector">): boolean {
  return conversation === null && !dictating() && !root.querySelector("[data-voice-busy], [data-quick-capture]");
}
