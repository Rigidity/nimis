// The fake sandbox's Read aloud: no model to download, and a soft tone in place of speech, as long as
// the text would take to say (about 15 characters a second), so the player has something to play,
// pause and skip through. The first reading after the sandbox starts pretends to download the model
// for about two seconds, so the progress shows; each text then takes a quarter of a second. With
// --read-aloud-fail, every download fails halfway, as it would offline.

import type { ReadAloudState, ReadAloudVoice } from "@shared/types";
import { type ReadAloudEngine, readingPage, SUPERSEDED } from "../main/readAloud";
import { wavFile } from "../main/speech";

const FAKE_MODEL_BYTES = 350_000_000;
const RATE = 24_000;

export class FakeReadAloud implements ReadAloudEngine {
  private current: ReadAloudState = { status: "idle" };
  private generation = 0;
  private loading: Promise<void> | null = null;
  /** The reading each page's last call was for; a call for another cancels that page's ones still waiting. */
  private readings = new Map<string, string>();

  constructor(
    private readonly emit: (state: ReadAloudState) => void,
    private readonly delays = { download: 2_000, speak: 250 },
    private readonly fail = false,
  ) {}

  state(): ReadAloudState {
    return this.current;
  }

  prepare(): void {
    void this.load().catch(() => {});
  }

  async speak(text: string, _voice: ReadAloudVoice, reading: string): Promise<Buffer> {
    const page = readingPage(reading);
    this.readings.set(page, reading);
    await this.load();
    await sleep(this.delays.speak);
    if (this.readings.get(page) !== reading) throw new Error(SUPERSEDED);
    return wavFile(tone(Math.min(30, Math.max(0.5, text.length / 15))), RATE);
  }

  reset(): void {
    this.generation++;
    this.readings.clear();
    this.loading = null;
    this.set({ status: "idle" });
  }

  close(): void {
    this.reset();
  }

  private load(): Promise<void> {
    if (this.loading) return this.loading;
    const generation = this.generation;
    const loading = (async () => {
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        if (this.generation !== generation) return;
        if (this.fail && i === steps / 2) {
          const error = "fetch failed (the fake sandbox's --read-aloud-fail)";
          this.set({ status: "failed", error });
          this.loading = null; // Tried again next time, like KokoroReadAloud.
          throw new Error(`Read aloud's model couldn't be downloaded: ${error}`);
        }
        this.set({ status: "downloading", loaded: (FAKE_MODEL_BYTES * i) / steps, total: FAKE_MODEL_BYTES });
        await sleep(this.delays.download / steps);
      }
      if (this.generation === generation) this.set({ status: "ready" });
    })();
    this.loading = loading;
    loading.catch(() => {});
    return loading;
  }

  private set(state: ReadAloudState): void {
    this.current = state;
    this.emit(state);
  }
}

/** `seconds` of a quiet 220 Hz tone that fades in and out, so it doesn't click. */
function tone(seconds: number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  const fade = RATE * 0.05;
  for (let i = 0; i < samples.length; i++) {
    const edge = Math.min(1, i / fade, (samples.length - i) / fade);
    samples[i] = 0.05 * edge * Math.sin((2 * Math.PI * 220 * i) / RATE);
  }
  return samples;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
