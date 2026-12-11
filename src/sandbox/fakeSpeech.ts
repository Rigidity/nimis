// The fake sandbox's voice input: no model to download, deterministic text. The first recording after
// the sandbox starts (or after the model is changed in Settings) pretends to download the model for
// about two seconds, so the progress shows; each transcription takes half a second and says how long
// the recording was.

import type { SpeechState, VoiceModel } from "@shared/types";
import { SPEECH_SAMPLE_RATE } from "@shared/pcm";
import type { SpeechEngine } from "../main/speech";

/** The size the fake download pretends to be, in bytes. */
const FAKE_MODEL_BYTES = 77_000_000;

export class FakeSpeech implements SpeechEngine {
  private current: SpeechState = { status: "idle" };
  private loading: { model: VoiceModel; done: Promise<void> } | null = null;

  constructor(
    private readonly emit: (state: SpeechState) => void,
    private readonly delays = { download: 2_000, transcribe: 500 },
  ) {}

  state(): SpeechState {
    return this.current;
  }

  prepare(model: VoiceModel): void {
    if (model === "off") throw new Error("Voice input is off in Settings.");
    void this.load(model);
  }

  async transcribe(model: VoiceModel, pcm: Float32Array): Promise<string> {
    await this.load(model);
    await sleep(this.delays.transcribe);
    const seconds = (pcm.length / SPEECH_SAMPLE_RATE).toFixed(1);
    return `This is what you said, as the fake speech model heard it (${seconds} seconds of audio).`;
  }

  close(): void {}

  private load(model: VoiceModel): Promise<void> {
    if (model === "off") return Promise.reject(new Error("Voice input is off in Settings."));
    if (this.loading?.model === model) return this.loading.done;
    // Taken before the download starts, so its first progress counts as this model's.
    const loading: { model: VoiceModel; done: Promise<void> } = { model, done: Promise.resolve() };
    this.loading = loading;
    loading.done = (async () => {
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        this.set({ status: "downloading", model, loaded: (FAKE_MODEL_BYTES * i) / steps, total: FAKE_MODEL_BYTES });
        await sleep(this.delays.download / steps);
      }
      this.set({ status: "ready", model });
    })();
    return loading.done;
  }

  private set(state: SpeechState): void {
    // A model switched to meanwhile has taken over.
    if (state.status !== "idle" && state.model !== this.loading?.model) return;
    this.current = state;
    this.emit(state);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
