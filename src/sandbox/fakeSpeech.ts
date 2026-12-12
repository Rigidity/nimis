// The fake sandbox's voice input: no model to download, deterministic text. The first recording after
// the sandbox starts (or after the model is changed in Settings) pretends to download the model for
// about two seconds, so the progress shows; each transcription takes half a second and says how long
// the recording was, and what it was prompted with. With the "fail" problem (the sandbox's
// --speech-fail), every download fails halfway, as it would offline; with "missing" (--speech-missing),
// it acts as if whisper.cpp isn't installed.

import type { SpeechModel, SpeechState } from "@shared/types";
import { SPEECH_SAMPLE_RATE } from "@shared/pcm";
import { INSTALL_HINT, type SpeechEngine } from "../main/speech";

/** The size the fake download pretends to be, in bytes. */
const FAKE_MODEL_BYTES = 574_000_000;

export class FakeSpeech implements SpeechEngine {
  private current: SpeechState = { status: "idle" };
  private loading: { model: SpeechModel; done: Promise<void> } | null = null;

  constructor(
    private readonly emit: (state: SpeechState) => void,
    private readonly delays = { download: 2_000, transcribe: 500 },
    private readonly problem: "fail" | "missing" | null = null,
  ) {}

  state(): SpeechState {
    return this.problem === "missing" ? { status: "unavailable", error: INSTALL_HINT } : this.current;
  }

  prepare(model: SpeechModel): void {
    if (this.problem === "missing") throw new Error(INSTALL_HINT);
    void this.load(model);
  }

  async transcribe(model: SpeechModel, pcm: Float32Array, prompt = ""): Promise<string> {
    if (this.problem === "missing") throw new Error(INSTALL_HINT);
    await this.load(model);
    await sleep(this.delays.transcribe);
    const seconds = (pcm.length / SPEECH_SAMPLE_RATE).toFixed(1);
    const prompted = prompt ? `, prompted with "${prompt}"` : "";
    return `This is what you said, as the fake speech model heard it (${seconds} seconds of audio${prompted}).`;
  }

  close(): void {}

  private load(model: SpeechModel): Promise<void> {
    if (this.loading?.model === model) return this.loading.done;
    // Taken before the download starts, so its first progress counts as this model's.
    const loading: { model: SpeechModel; done: Promise<void> } = { model, done: Promise.resolve() };
    this.loading = loading;
    loading.done = (async () => {
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        if (this.problem === "fail" && i === steps / 2) {
          const error = "fetch failed (the fake sandbox's --speech-fail)";
          this.set({ status: "failed", model, error });
          // Tried again on the next use, like WhisperCppSpeech.
          if (this.loading === loading) this.loading = null;
          throw new Error(`The voice input model couldn't be loaded: ${error}`);
        }
        this.set({ status: "downloading", model, loaded: (FAKE_MODEL_BYTES * i) / steps, total: FAKE_MODEL_BYTES });
        await sleep(this.delays.download / steps);
      }
      this.set({ status: "ready", model });
    })();
    // prepare() doesn't wait on it; transcribe() reports the failure.
    loading.done.catch(() => {});
    return loading.done;
  }

  private set(state: SpeechState): void {
    // A model switched to meanwhile has taken over.
    if ("model" in state && state.model !== this.loading?.model) return;
    this.current = state;
    this.emit(state);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
