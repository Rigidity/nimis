// Hands-free conversation in a browser (the Mac's window, or a phone's): the microphone and speakers
// it hears and speaks through (see VoiceConversation in src/shared/voiceConversation.ts), and which
// thread, if any, this page is in a conversation with.

import { Downsampler } from "@shared/voiceActivity";
import type { AudioInput, AudioOutput } from "@shared/voiceConversation";
import { openMicrophone, wavUrl } from "./audio";

/**
 * The thread this page is in a conversation with, if any: auto-read leaves its replies to the
 * conversation, and its composer hides dictation meanwhile.
 */
let active: string | null = null;

// Page-local, just like the conversation. Browsing old replies never starts a model call.
let latestBrief: { threadId: string; seq: number; text: string } | undefined;
export function setConversationBrief(threadId: string, seq: number, text: string): void {
  latestBrief = { threadId, seq, text };
  for (const listener of listeners) listener();
}

export function conversationBrief(threadId: string, key: string): string | undefined {
  return latestBrief?.threadId === threadId && key === `${latestBrief.seq}.0` ? latestBrief.text : undefined;
}

const listeners = new Set<() => void>();

export function conversationThread(): string | null {
  return active;
}

export function setConversationThread(threadId: string | null): void {
  if (threadId === active) return;
  active = threadId;
  for (const listener of listeners) listener();
}

export function subscribeConversationThread(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Reading ids for a page's conversations (see NimisApi.readAloud): under the page's own prefix, apart
 * from its Read aloud player's, and numbered per conversation, so a new conversation's readings replace
 * what an earlier one left waiting rather than queue behind it. Each call is for a new conversation.
 */
export function conversationReadings(page: string): () => (key: string) => string {
  let conversations = 0;
  return () => {
    const id = ++conversations;
    return (key) => `${page}/${id}-${key}`;
  };
}

/** Audio samples per callback: about 40 ms at 48 kHz. */
const BUFFER_SIZE = 2048;

/**
 * The microphone, as 16 kHz samples. Call prime() from the tap that starts the conversation, before
 * anything is awaited: a phone only lets audio start from a tap.
 */
export class BrowserMicrophone implements AudioInput {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stopping = false;

  prime(): void {
    this.context ??= new AudioContext();
    void this.context.resume().catch(() => {});
  }

  async start(onAudio: (pcm: Float32Array) => void, onLost: (reason: string) => void): Promise<void> {
    this.stopping = false;
    const stream = await openMicrophone({ autoGainControl: true });
    this.stream = stream;
    const context = (this.context ??= new AudioContext());
    await context.resume();
    // Taken away by something else (a call, Siri, the phone's screen locking): it isn't listening any
    // more, so say so and end, rather than show "Listening" while it hears nothing.
    const lost = () => !this.stopping && onLost("The microphone was taken away, so the conversation ended.");
    context.addEventListener("statechange", () => context.state !== "running" && lost());
    const source = context.createMediaStreamSource(stream);
    // A ScriptProcessorNode rather than an AudioWorklet: a worklet's module has to come from a URL,
    // which the page's Content-Security-Policy keeps to the app's own files, and this is enough for 16 kHz.
    const processor = context.createScriptProcessor(BUFFER_SIZE, 1, 1);
    const down = new Downsampler(context.sampleRate);
    processor.onaudioprocess = (e) => onAudio(down.push(e.inputBuffer.getChannelData(0)));
    source.connect(processor);
    // Connected to the speakers only so the browser runs it; it writes nothing, so they get silence.
    processor.connect(context.destination);
    this.source = source;
    this.processor = processor;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => !this.stopping && onLost("The microphone stopped, so the conversation ended."), { once: true });
      track.addEventListener("mute", lost, { once: true });
    }
  }

  stop(): void {
    this.stopping = true;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source?.disconnect();
    this.processor?.disconnect();
    if (this.processor) this.processor.onaudioprocess = null;
    void this.context?.close().catch(() => {});
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.context = null;
  }
}

/** The speakers: an audio element of its own. Call prime() from the tap that starts the conversation. */
export class BrowserSpeaker implements AudioOutput {
  private readonly audio = new Audio();
  private finish: (() => void) | null = null;
  private url: string | null = null;

  /** `silence` is a moment of silence, played by prime() so a phone lets the page play audio later. */
  constructor(
    private readonly silence: string,
    private readonly rate: () => number,
  ) {
    this.audio.preload = "auto";
    const done = () => {
      const finish = this.finish;
      this.finish = null;
      finish?.();
    };
    this.audio.addEventListener("ended", done);
    // Paused from outside (a call, headphones taken out): what was being said is over.
    this.audio.addEventListener("pause", () => !this.audio.ended && done());
  }

  prime(): void {
    this.audio.src = this.silence;
    void this.audio.play().catch(() => {});
  }

  async play(wav: string): Promise<void> {
    this.release();
    this.url = wavUrl(wav);
    this.audio.src = this.url;
    this.audio.playbackRate = this.rate();
    const finished = new Promise<void>((resolve, reject) => {
      this.finish = resolve;
      this.audio.addEventListener(
        "error",
        () => {
          if (this.finish !== resolve) return;
          this.finish = null;
          reject(new Error(this.audio.error?.message || "Couldn't play the reply."));
        },
        { once: true },
      );
    });
    try {
      await this.audio.play();
    } catch (err) {
      this.finish = null;
      throw err;
    }
    await finished;
  }

  stop(): void {
    this.audio.pause();
    const finish = this.finish;
    this.finish = null;
    finish?.();
    this.release();
  }

  private release(): void {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }
}
