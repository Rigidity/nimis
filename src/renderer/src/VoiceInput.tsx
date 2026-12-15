import { LoaderCircle, Mic, Square } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { encodePcm16, SPEECH_SAMPLE_RATE } from "@shared/pcm";
import type { BackendEvent, SpeechContext, SpeechState } from "@shared/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { errorText, showError } from "./errors";
import { useModelState } from "./modelState";
import { player } from "./ReadAloud";
import { useNow } from "./time";
import {
  formatElapsed,
  HOLD_MS,
  insertTranscript,
  isSilent,
  isVoiceShortcut,
  MAX_RECORDING_MS,
  releasesVoiceShortcut,
  speechProgressText,
  voiceShortcutLabel,
} from "./voice";

type Phase = "idle" | "starting" | "recording" | "transcribing";

/** A recording in progress: the microphone, what it has recorded, and the meter reading it. */
interface Recording {
  cancelled: boolean;
  releasePlayback?: () => void;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  /** Settles when the recorder has stopped, whoever stopped it, with all it recorded in `chunks`. */
  stopped?: Promise<unknown>;
  chunks: Blob[];
  meter?: AudioContext;
  frame?: number;
  timeout?: number;
}

export const NO_MICROPHONE_API = "The microphone can't be used on this page: browsers only allow it over HTTPS. Open Nimis through its https:// address (tailscale serve) to dictate.";
const NOTHING_HEARD = "Nothing was heard. Check that the right microphone is selected in your system's sound settings.";

/**
 * The composer's microphone: click it (or press the shortcut) to start recording and again to stop,
 * or hold the shortcut and let go to stop. The recording is transcribed on this machine and handed to
 * `onText` for the draft, to edit before sending. Escape drops a recording. Shows nothing when voice
 * input is off in Settings. `context` (the thread or project it's for) lends its names to the
 * transcription, so they come out spelled right.
 */
export function VoiceInput({
  assistant,
  enabled,
  disabled,
  context,
  onText,
}: {
  assistant?: boolean;
  enabled: boolean;
  disabled?: boolean;
  context?: SpeechContext;
  onText: (text: string) => void;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [startedAt, setStartedAt] = useState(0);
  const speech = useSpeechState();
  const recording = useRef<Recording | null>(null);
  const transcribing = useRef(false);
  const mounted = useRef(true);
  const meterEl = useRef<HTMLSpanElement>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const contextRef = useRef(context);
  contextRef.current = context;

  /** Lets go of the microphone and stops the meter. Safe to call more than once. */
  const release = (r: Recording) => {
    r.stream?.getTracks().forEach((t) => t.stop());
    r.releasePlayback?.();
    r.releasePlayback = undefined;
    if (r.frame) cancelAnimationFrame(r.frame);
    if (r.timeout) clearTimeout(r.timeout);
    void r.meter?.close();
    r.meter = undefined;
    r.frame = undefined;
  };

  /** Back to idle, if `r` is still the recording in progress. */
  const reset = (r: Recording) => {
    if (recording.current !== r) return;
    recording.current = null;
    if (mounted.current) setPhase("idle");
  };

  const cancel = () => {
    const r = recording.current;
    if (!r) return;
    r.cancelled = true;
    if (r.recorder?.state === "recording") r.recorder.stop();
    release(r);
    reset(r);
  };

  const start = async () => {
    if (recording.current || transcribing.current) return;
    const r: Recording = { cancelled: false, chunks: [] };
    recording.current = r;
    setPhase("starting");
    // The model loads (or downloads, the first time) while you talk. This fails at once, without
    // recording, when there's nothing to run it with (whisper.cpp isn't installed).
    try {
      await window.nimis.prepareSpeech();
    } catch (err) {
      reset(r);
      if (!r.cancelled) showError(err);
      return;
    }
    if (r.cancelled) return;
    let stream: MediaStream;
    try {
      // Browsers only offer the microphone to secure pages: nimis opened over plain HTTP from another device has none.
      if (!navigator.mediaDevices?.getUserMedia) throw new Error(NO_MICROPHONE_API);
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      reset(r);
      if (!r.cancelled) showError(microphoneError(err));
      return;
    }
    r.stream = stream;
    if (r.cancelled) return release(r);
    try {
      const recorder = new MediaRecorder(stream);
      r.recorder = recorder;
      recorder.ondataavailable = (e) => {
        if (e.data.size) r.chunks.push(e.data);
      };
      r.stopped = new Promise((resolve) =>
        recorder.addEventListener(
          "stop",
          () => {
            resolve(undefined);
            // Still the recording in progress, so nothing here stopped it: the browser did, because the
            // microphone went away (unplugged, AirPods disconnected). Transcribe what it got.
            if (recording.current !== r) return;
            toast("The microphone stopped, so the recording ended there.");
            void stop();
          },
          { once: true },
        ),
      );
      if (assistant) r.releasePlayback = player.interruptForRecording();
      recorder.start();
      r.timeout = window.setTimeout(() => void stop(), MAX_RECORDING_MS);
      watchLevel(r, stream, meterEl);
    } catch (err) {
      cancel();
      showError(err);
      return;
    }
    setStartedAt(Date.now());
    setPhase("recording");
  };

  const stop = async () => {
    const r = recording.current;
    if (!r) return;
    // Let go before the microphone was ready (or allowed): there's nothing to transcribe.
    if (!r.recorder) return cancel();
    recording.current = null;
    transcribing.current = true;
    setPhase("transcribing");
    try {
      const recorder = r.recorder;
      if (recorder.state !== "inactive") recorder.stop();
      await r.stopped;
      release(r);
      const samples = await decodeRecording(new Blob(r.chunks, { type: recorder.mimeType }));
      if (!samples || isSilent(samples)) return void toast(NOTHING_HEARD);
      const text = await window.nimis.transcribe(encodePcm16(samples), contextRef.current);
      if (!text) return void toast(NOTHING_HEARD);
      // A composer that's gone (its thread closed) has no draft to add to.
      if (mounted.current) onTextRef.current(text);
    } catch (err) {
      showError(err);
    } finally {
      // Already let go of above, unless stopping threw first.
      release(r);
      transcribing.current = false;
      if (mounted.current) setPhase("idle");
    }
  };

  // Leaving the composer drops a recording and lets go of the microphone.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once
  }, []);

  // The shortcut: a press starts or stops; holding it, letting go stops (push to talk). Escape drops it.
  // Read through refs, so the listeners stay put (and a hold isn't forgotten) when these change.
  const actions = useRef({ start, stop, cancel });
  actions.current = { start, stop, cancel };
  const canStart = useRef(false);
  canStart.current = enabled && !disabled;
  /** When the shortcut went down to start a recording, while it's held. */
  const heldSince = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const letGo = () => {
      if (heldSince.current === null) return;
      const held = Date.now() - heldSince.current;
      heldSince.current = null;
      if (held >= HOLD_MS) void actions.current.stop();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && recording.current) {
        e.preventDefault();
        e.stopPropagation();
        heldSince.current = null;
        return actions.current.cancel();
      }
      if (!isVoiceShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (recording.current) {
        heldSince.current = null;
        void actions.current.stop();
      } else if (canStart.current && !transcribing.current && !document.querySelector("[role=alertdialog]")) {
        heldSince.current = Date.now();
        void actions.current.start();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (releasesVoiceShortcut(e)) letGo();
    };
    // Switching away while holding it lets go too: the key coming up happens elsewhere.
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", letGo);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", letGo);
    };
  }, [enabled]);

  if (!enabled) return null;
  const active = phase === "starting" || phase === "recording";
  // Only while it's wanted: the first recording waits on the model.
  const progress = phase === "idle" ? null : speechProgressText(speech);
  const shortcut = voiceShortcutLabel();
  return (
    <div className="flex items-center gap-1.5">
      {progress && <span className="text-xs whitespace-nowrap text-muted-foreground">{progress}</span>}
      {phase === "recording" && <Elapsed since={startedAt} />}
      <Tooltip>
        <TooltipTrigger asChild>
          <PromptInputButton
            className={cn("relative rounded-full", active ? "bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive" : "text-muted-foreground")}
            aria-label={active ? "Stop recording and transcribe" : phase === "transcribing" ? "Transcribing" : "Dictate"}
            aria-pressed={active}
            disabled={phase === "transcribing" || (!active && disabled)}
            onClick={() => void (active ? stop() : start())}
          >
            {phase === "transcribing" ? (
              <LoaderCircle className="animate-spin" />
            ) : active ? (
              <>
                {/* Grows with how loud the microphone is (see watchLevel). */}
                <span
                  ref={meterEl}
                  aria-hidden
                  className="absolute inset-0 rounded-full bg-destructive/20 transition-transform duration-75"
                  style={{ transform: "scale(calc(1 + var(--level, 0) * 0.6))" }}
                />
                <Square className="relative size-3 fill-current" />
              </>
            ) : (
              <Mic />
            )}
          </PromptInputButton>
        </TooltipTrigger>
        <TooltipContent>
          {active ? `Stop and transcribe (${shortcut}, or Esc to discard)` : phase === "transcribing" ? "Transcribing on this machine" : `Dictate (${shortcut}, or hold it to talk)`}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * What a composer gives VoiceInput: put the transcript in the draft where the caret is (in place of
 * any selection), then put the caret after it.
 */
export function insertIntoDraft(textarea: RefObject<HTMLTextAreaElement | null>, draft: string, setDraft: (value: string) => void) {
  return (text: string) => {
    const el = textarea.current;
    const { value, caret } = insertTranscript(draft, el?.selectionStart ?? draft.length, el?.selectionEnd ?? draft.length, text);
    // Put in now, so the caret can go after it.
    flushSync(() => setDraft(value));
    if (!el || el.disabled) return;
    el.focus();
    el.setSelectionRange(caret, caret);
  };
}

/** The speech model's state, as the backend reports it. */
export function useSpeechState(): SpeechState {
  return useModelState(readSpeechState, speechFromEvent, IDLE);
}

const IDLE: SpeechState = { status: "idle" };
const readSpeechState = () => window.nimis.speechState();
const speechFromEvent = (e: BackendEvent) => (e.type === "speech-updated" ? e.state : undefined);

/** How long the recording has been going, checked a few times a second so the seconds turn over on time. */
function Elapsed({ since }: { since: number }) {
  const now = useNow(true, 250);
  return <span className="font-mono text-xs text-destructive tabular-nums">{formatElapsed(now - since)}</span>;
}

/** Sets `--level` (0 to 1) on the meter element as the microphone's loudness changes, without re-rendering. */
function watchLevel(r: Recording, stream: MediaStream, meterEl: RefObject<HTMLSpanElement | null>): void {
  const meter = new AudioContext();
  r.meter = meter;
  const analyser = meter.createAnalyser();
  analyser.fftSize = 512;
  meter.createMediaStreamSource(stream).connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  const tick = () => {
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const s of data) sum += s * s;
    // Speech sits around an RMS of 0.02 to 0.2; spread that over the meter.
    const level = Math.min(1, Math.sqrt(sum / data.length) * 6);
    meterEl.current?.style.setProperty("--level", level.toFixed(2));
    r.frame = requestAnimationFrame(tick);
  };
  tick();
}

/** Smaller than this, a recording holds no audio, only its container's header. */
const EMPTY_RECORDING_BYTES = 1_000;

/** The recording as 16 kHz mono samples, the way Whisper takes it, or null if it holds no audio. */
async function decodeRecording(blob: Blob): Promise<Float32Array | null> {
  let audio: AudioBuffer;
  try {
    // decodeAudioData resamples to the context's rate.
    audio = await new OfflineAudioContext(1, 1, SPEECH_SAMPLE_RATE).decodeAudioData(await blob.arrayBuffer());
  } catch (err) {
    // Stopped before the microphone sent anything: there's only a header, which won't decode.
    if (blob.size < EMPTY_RECORDING_BYTES) return null;
    throw new Error(`The recording couldn't be read: ${errorText(err)}`);
  }
  if (audio.numberOfChannels === 1) return audio.getChannelData(0);
  const mono = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / audio.numberOfChannels;
  }
  return mono;
}

/** What to tell the user when the microphone can't be used. */
export function microphoneError(err: unknown): string {
  if (err instanceof Error && err.message === NO_MICROPHONE_API) return err.message;
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Nimis isn't allowed to use the microphone. Allow it in System Settings → Privacy & Security → Microphone, then try again.";
  }
  if (name === "NotFoundError") return "No microphone was found.";
  return `The microphone couldn't be started: ${errorText(err)}`;
}
