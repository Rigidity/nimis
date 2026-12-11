// The worker thread voice input transcribes in (see speech.ts). Whisper blocks the thread it runs on
// for up to a second at a time, so it runs here rather than in the backend's event loop.
//
// workerData names the model and the folder models are kept in. The worker loads the model as it
// starts (downloading it the first time), says how that goes, then answers transcription requests.

import { parentPort, workerData } from "node:worker_threads";

/** What the worker is started with. */
export interface SpeechWorkerData {
  /** The Hugging Face repository the model comes from, like "onnx-community/whisper-base.en". */
  repo: string;
  /** Where downloaded models are kept. */
  cacheDir: string;
}

/** A request from speech.ts. */
export type SpeechWorkerRequest = { id: number; pcm: Float32Array };

/** What the worker reports. */
export type SpeechWorkerMessage =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready" }
  | { type: "load-failed"; error: string }
  | { type: "result"; id: number; text: string }
  | { type: "error"; id: number; error: string };

const port = parentPort!;
const { repo, cacheDir } = workerData as SpeechWorkerData;
const post = (message: SpeechWorkerMessage) => port.postMessage(message);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

type Transcriber = (audio: Float32Array, options: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>;

async function load(): Promise<Transcriber> {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  // Only what's downloaded into cacheDir, never a "models" folder that happens to sit beside the package.
  env.allowLocalModels = false;
  // Progress comes for every few kilobytes; pass it on once per whole percent.
  let lastPercent = -1;
  const transcriber = await pipeline("automatic-speech-recognition", repo, {
    dtype: "q8",
    progress_callback: (info) => {
      if (info.status !== "progress_total" || !info.total) return;
      const percent = Math.floor((info.loaded / info.total) * 100);
      if (percent === lastPercent) return;
      lastPercent = percent;
      post({ type: "progress", loaded: info.loaded, total: info.total });
    },
  });
  return transcriber as unknown as Transcriber;
}

const ready = load();
ready.then(
  () => post({ type: "ready" }),
  (err) => post({ type: "load-failed", error: message(err) }),
);

// One at a time, in the order they came: Whisper isn't meant to run twice at once on one model.
let queue = Promise.resolve();
port.on("message", ({ id, pcm }: SpeechWorkerRequest) => {
  queue = queue.then(async () => {
    try {
      const transcriber = await ready;
      // Longer than Whisper's 30-second window is read in overlapping chunks.
      const output = await transcriber(pcm, { chunk_length_s: 30, stride_length_s: 5 });
      const text = (Array.isArray(output) ? output.map((o) => o.text).join(" ") : output.text).trim();
      post({ type: "result", id, text });
    } catch (err) {
      post({ type: "error", id, error: message(err) });
    }
  });
});
