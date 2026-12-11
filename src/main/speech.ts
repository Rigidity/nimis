// Voice input's transcription: Whisper, through transformers.js, on this machine. The model is
// downloaded from Hugging Face the first time it's used, into the models folder, and runs in a worker
// thread (speechWorker.ts) so the backend's event loop isn't held up while it works. The worker, and
// the model in memory with it, goes away after a while unused, and comes back on the next recording.

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { SpeechState, VoiceModel } from "@shared/types";
import type { SpeechWorkerData, SpeechWorkerMessage, SpeechWorkerRequest } from "./speechWorker";

/** A speech model to load: any but "off", which api.ts refuses before it gets here. */
export type SpeechModel = Exclude<VoiceModel, "off">;

/** What transcribes voice input: Whisper (WhisperSpeech), or a stand-in in the fake sandbox. */
export interface SpeechEngine {
  state(): SpeechState;
  /** Starts loading `model` (downloading it if needed), unless it's loaded or loading. */
  prepare(model: SpeechModel): void;
  /** Transcribes 16 kHz mono samples with `model`, loading it first if needed. */
  transcribe(model: SpeechModel, pcm: Float32Array): Promise<string>;
  /** Stops any work and frees the model. */
  close(): void;
}

/** How long the model stays in memory after it was last used. */
const IDLE_MS = 10 * 60_000;

/** The worker running one model, and the transcriptions waiting on it. */
interface Loaded {
  model: SpeechModel;
  worker: Worker;
  pending: Map<number, { resolve: (text: string) => void; reject: (err: Error) => void }>;
}

export interface WhisperSpeechOptions {
  /** speechWorker's built file: a path, or a file: URL. */
  workerFile: string | URL;
  /** Where downloaded models are kept. */
  modelsDir: string;
  emit: (state: SpeechState) => void;
  idleMs?: number;
}

export class WhisperSpeech implements SpeechEngine {
  private current: SpeechState = { status: "idle" };
  private loaded: Loaded | null = null;
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: WhisperSpeechOptions) {}

  state(): SpeechState {
    return this.current;
  }

  prepare(model: SpeechModel): void {
    this.load(model);
    this.touch();
  }

  async transcribe(model: SpeechModel, pcm: Float32Array): Promise<string> {
    const loaded = this.load(model);
    const id = this.nextId++;
    const done = new Promise<string>((resolve, reject) => loaded.pending.set(id, { resolve, reject }));
    loaded.worker.postMessage({ id, pcm } satisfies SpeechWorkerRequest, [pcm.buffer as ArrayBuffer]);
    this.touch();
    try {
      return await done;
    } finally {
      this.touch();
    }
  }

  close(): void {
    this.unload(new Error("Voice input was stopped."));
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** The worker for `model`, started if it isn't running (replacing one for another model). */
  private load(model: SpeechModel): Loaded {
    if (this.loaded?.model === model) return this.loaded;
    this.unload(new Error("The voice input model was changed in Settings."));
    // A download cut short (nimis quit, the model changed) leaves its partial file behind.
    removePartialDownloads(this.options.modelsDir);
    const worker = new Worker(this.options.workerFile, {
      workerData: { repo: `onnx-community/${model}`, cacheDir: this.options.modelsDir } satisfies SpeechWorkerData,
    });
    // Only a transcription waiting on it keeps nimis from quitting.
    worker.unref();
    const loaded: Loaded = { model, worker, pending: new Map() };
    this.loaded = loaded;
    this.setState({ status: "loading", model });
    const fail = (error: string) => {
      if (this.loaded !== loaded) return;
      this.unload(new Error(`The voice input model couldn't be loaded: ${error}`));
      this.setState({ status: "failed", model, error });
    };
    worker.on("message", (m: SpeechWorkerMessage) => {
      if (this.loaded !== loaded) return;
      switch (m.type) {
        case "progress":
          // Once it's all downloaded, it's loaded from disk.
          if (m.loaded < m.total) this.setState({ status: "downloading", model, loaded: m.loaded, total: m.total });
          else this.setState({ status: "loading", model });
          break;
        case "ready":
          this.setState({ status: "ready", model });
          break;
        case "load-failed":
          fail(m.error);
          break;
        case "result":
        case "error": {
          const waiting = loaded.pending.get(m.id);
          loaded.pending.delete(m.id);
          if (m.type === "result") waiting?.resolve(m.text);
          else waiting?.reject(new Error(`Transcription failed: ${m.error}`));
          if (!loaded.pending.size) worker.unref();
          break;
        }
      }
    });
    worker.on("error", (err) => fail(err.message));
    worker.on("exit", (code) => fail(`its worker stopped (exit code ${code})`));
    return loaded;
  }

  /** Stops the worker, failing whatever was waiting on it with `reason`. */
  private unload(reason: Error): void {
    const loaded = this.loaded;
    if (!loaded) return;
    this.loaded = null;
    for (const { reject } of loaded.pending.values()) reject(reason);
    void loaded.worker.terminate();
    this.setState({ status: "idle" });
  }

  /** Puts off unloading the model, and keeps nimis running while a transcription waits. */
  private touch(): void {
    if (this.loaded?.pending.size) this.loaded.worker.ref();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Not while something waits on it, or while it's still downloading or loading: that would start it over.
      if (this.loaded?.pending.size || this.current.status === "downloading" || this.current.status === "loading") return this.touch();
      this.unload(new Error("Voice input was unloaded."));
    }, this.options.idleMs ?? IDLE_MS);
    this.idleTimer.unref();
  }

  private setState(state: SpeechState): void {
    this.current = state;
    this.options.emit(state);
  }
}

/** Deletes the temporary files transformers.js downloads into (`<file>.tmp.<pid>.<random>`) under `dir`. */
export function removePartialDownloads(dir: string): void {
  let entries;
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return; // Nothing downloaded yet.
  }
  for (const entry of entries) {
    if (entry.isFile() && /\.tmp\.\d+\.[0-9a-z]+$/.test(entry.name)) rmSync(join(entry.parentPath, entry.name), { force: true });
  }
}
