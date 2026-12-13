// Voice input's transcription: Whisper, run on this machine by whisper.cpp's `whisper-server` (on a Mac,
// on the GPU through Metal). The user installs whisper.cpp (`brew install whisper-cpp`); nimis
// downloads the model from Hugging Face the first time it's used, into the models folder, then starts
// the server on a local port with the model loaded and sends it each recording. The server, and the
// model in memory with it, goes away after a while unused, and comes back on the next recording.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SPEECH_SAMPLE_RATE } from "@shared/pcm";
import type { SpeechModel, SpeechState } from "@shared/types";
import { findCommand } from "./commands";

/** What transcribes voice input: whisper.cpp (WhisperCppSpeech), or a stand-in in the fake sandbox. */
export interface SpeechEngine {
  state(): SpeechState;
  /** Starts loading `model` (downloading it if needed), unless it's loaded or loading. Throws if there's nothing to run it with. */
  prepare(model: SpeechModel): void;
  /** Transcribes 16 kHz mono samples with `model`, loading it first if needed. `prompt` is text that helps Whisper spell what's said. */
  transcribe(model: SpeechModel, pcm: Float32Array, prompt?: string): Promise<string>;
  /** Stops any work and frees the model. */
  close(): void;
}

/** Each model's file in whisper.cpp's Hugging Face repository, and the language it's told to expect ("auto" to detect it). */
const SPEECH_MODEL_FILES: Record<SpeechModel, { file: string; language: string }> = {
  turbo: { file: "ggml-large-v3-turbo-q5_0.bin", language: "en" },
  "turbo-any": { file: "ggml-large-v3-turbo-q5_0.bin", language: "auto" },
  "base.en": { file: "ggml-base.en.bin", language: "en" },
};

const MODELS_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";

export const INSTALL_HINT = "Voice input needs whisper.cpp. Install it by running brew install whisper-cpp in Terminal, then try again.";

/** How long the model stays in memory after it was last used. */
const IDLE_MS = 10 * 60_000;
/** How long a server asked to stop may take before it's killed. */
const STOP_GRACE_MS = 3_000;
/** How long the server may take to load the model and start answering. */
const START_TIMEOUT_MS = 2 * 60_000;
/** The file the running server's pid is kept in, under the models folder, so one left behind by a crash is stopped next time. */
const PID_FILE = "whisper-server.pid";

/** The server running one model. */
interface Loaded {
  model: SpeechModel;
  /** Resolves with the server's port once it answers; rejects if the model can't be downloaded or loaded. */
  ready: Promise<number>;
  process?: ChildProcess;
  abort: AbortController;
  /** Transcriptions waiting on it. */
  pending: number;
}

export interface WhisperCppSpeechOptions {
  /** Where downloaded models are kept. */
  modelsDir: string;
  emit: (state: SpeechState) => void;
  /** whisper-server's path, or null when it isn't installed. Looked for on the PATH and in Homebrew's folders by default. */
  findServer?: () => string | null;
  /** Where models are downloaded from. */
  modelsUrl?: string;
  idleMs?: number;
}

export class WhisperCppSpeech implements SpeechEngine {
  private current: SpeechState = { status: "idle" };
  private loaded: Loaded | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Set by close(): nothing starts a server after it, such as a call already on its way when nimis quits. */
  private closed = false;
  private readonly findServer: () => string | null;

  constructor(private readonly options: WhisperCppSpeechOptions) {
    this.findServer = options.findServer ?? (() => findCommand("whisper-server"));
    // One left behind by a crash would otherwise hold its model in memory until voice input is next used.
    stopLeftoverServer(options.modelsDir);
  }

  state(): SpeechState {
    // Looked for each time nothing's running, so installing whisper.cpp takes effect without a restart.
    if (!this.loaded && !this.findServer()) return { status: "unavailable", error: INSTALL_HINT };
    return this.current;
  }

  prepare(model: SpeechModel): void {
    void this.load(model).ready.catch(() => {}); // Reported through the state; transcribe() rejects with it.
    this.touch();
  }

  async transcribe(model: SpeechModel, pcm: Float32Array, prompt = ""): Promise<string> {
    const loaded = this.load(model);
    loaded.pending++;
    this.touch();
    try {
      const port = await loaded.ready;
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wavFile(pcm))], { type: "audio/wav" }), "recording.wav");
      form.append("response_format", "json");
      form.append("temperature", "0");
      if (prompt) form.append("prompt", prompt);
      let res: Response;
      try {
        res = await fetch(`http://127.0.0.1:${port}/inference`, { method: "POST", body: form, signal: loaded.abort.signal });
      } catch (err) {
        if (loaded.abort.signal.aborted) throw new Error(String(loaded.abort.signal.reason?.message ?? "Voice input was stopped."));
        throw new Error(`Transcription failed: ${errorMessage(err)}`);
      }
      const body = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      if (!res.ok || typeof body.text !== "string") throw new Error(`Transcription failed: ${body.error ?? `whisper-server answered ${res.status}`}`);
      return body.text.trim();
    } finally {
      loaded.pending--;
      this.touch();
    }
  }

  close(): void {
    this.closed = true;
    this.unload(new Error("Voice input was stopped."));
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** The server for `model`, started if it isn't running (replacing one for another model). Throws if whisper.cpp isn't installed. */
  private load(model: SpeechModel): Loaded {
    if (this.loaded?.model === model) return this.loaded;
    if (this.closed) throw new Error("Voice input was stopped.");
    const server = this.findServer();
    // Reported by state(), which looks again each time, rather than kept: it ends when whisper.cpp is installed.
    if (!server) throw new Error(INSTALL_HINT);
    this.unload(new Error("The voice input model was changed in Settings."));
    const loaded: Loaded = { model, abort: new AbortController(), pending: 0, ready: Promise.resolve(0) };
    this.loaded = loaded;
    loaded.ready = this.start(loaded, server);
    loaded.ready.then(
      () => this.loaded === loaded && this.setState({ status: "ready", model }),
      (err) => {
        if (this.loaded !== loaded) return;
        this.unload(err);
        this.setState({ status: "failed", model, error: errorMessage(err) });
      },
    );
    return loaded;
  }

  /** Downloads the model if needed, then starts the server and waits for it to answer. Resolves with its port. */
  private async start(loaded: Loaded, server: string): Promise<number> {
    const { model, abort } = loaded;
    const { modelsDir } = this.options;
    const { file, language } = SPEECH_MODEL_FILES[model];
    this.setState({ status: "loading", model });
    mkdirSync(modelsDir, { recursive: true });
    removePartialDownloads(modelsDir);
    const path = join(modelsDir, file);
    if (!existsSync(path)) {
      await download(`${this.options.modelsUrl ?? MODELS_URL}/${file}`, path, abort.signal, (bytes, total) => {
        if (this.loaded === loaded) this.setState({ status: "downloading", model, loaded: bytes, total });
      });
      if (this.loaded === loaded) this.setState({ status: "loading", model });
    }
    abort.signal.throwIfAborted();
    const port = await freePort();
    // Stopped while that was found: unload() had no process to kill, so don't start one.
    abort.signal.throwIfAborted();
    const child = spawn(server, ["--model", path, "--host", "127.0.0.1", "--port", String(port), "--language", language, "--no-timestamps"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    loaded.process = child;
    const pidFile = join(modelsDir, PID_FILE);
    if (child.pid) {
      const pid = String(child.pid);
      writeFileSync(pidFile, pid);
      // Kept until it has really exited, so one that outlives nimis is still found next time.
      child.once("exit", () => {
        if (readText(pidFile) === pid) rmSync(pidFile, { force: true });
      });
    }
    // Kept for the error, if it fails to start: whisper.cpp says why on stderr.
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    const exited = new Promise<never>((_, reject) => {
      child.once("error", (err) => reject(new Error(`whisper-server couldn't be started: ${err.message}`)));
      child.once("exit", (code, signal) => {
        const last = stderr.trim().split("\n").filter(Boolean).at(-1);
        reject(new Error(`whisper-server stopped (${signal ?? `exit code ${code}`})${last ? `: ${last}` : ""}`));
      });
    });
    // Once it's up, a server that stops is reported, and the next recording starts it again.
    exited.catch((err) => {
      if (this.loaded !== loaded || abort.signal.aborted) return;
      this.unload(err);
      this.setState({ status: "failed", model, error: errorMessage(err) });
    });
    await Promise.race([exited, waitForServer(port, abort.signal)]);
    return port;
  }

  /** Stops the server (or the download), failing whatever was waiting on it with `reason`. */
  private unload(reason: Error): void {
    const loaded = this.loaded;
    if (!loaded) return;
    this.loaded = null;
    loaded.abort.abort(reason);
    const child = loaded.process;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      // One that ignores being asked (whisper-server can, just as it starts listening) is made to.
      setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"), STOP_GRACE_MS).unref();
    }
    this.setState({ status: "idle" });
  }

  /** Puts off unloading the model. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Not while something waits on it, or while it's still downloading or loading: that would start it over.
      if (this.loaded?.pending || this.current.status === "downloading" || this.current.status === "loading") return this.touch();
      this.unload(new Error("Voice input was unloaded."));
    }, this.options.idleMs ?? IDLE_MS);
    this.idleTimer.unref();
  }

  private setState(state: SpeechState): void {
    this.current = state;
    this.options.emit(state);
  }
}

/**
 * Downloads `url` to `path`, through a `.part` file renamed into place once it's complete, so a download
 * cut short never passes for a model. Reports the bytes so far as they arrive, once per whole percent.
 */
export async function download(url: string, path: string, signal: AbortSignal, progress: (loaded: number, total: number) => void): Promise<void> {
  const part = `${path}.part`;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) throw new Error(`downloading ${url} failed (${res.status})`);
    const total = Number(res.headers.get("content-length")) || 0;
    let loaded = 0;
    let lastPercent = -1;
    progress(0, total);
    const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
    body.on("data", (chunk: Buffer) => {
      loaded += chunk.length;
      const percent = total ? Math.floor((loaded / total) * 100) : 0;
      if (percent !== lastPercent) {
        lastPercent = percent;
        progress(loaded, total);
      }
    });
    await pipeline(body, createWriteStream(part), { signal });
    if (total && statSync(part).size !== total) throw new Error(`the download of ${url} was cut short`);
    renameSync(part, path);
  } catch (err) {
    rmSync(part, { force: true });
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("The download was stopped.");
    throw new Error(`The speech model couldn't be downloaded: ${errorMessage(err)}`);
  }
}

/** Deletes downloads cut short (`*.part`) in `dir`. */
export function removePartialDownloads(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // Nothing downloaded yet.
  }
  for (const name of names) if (name.endsWith(".part")) rmSync(join(dir, name), { force: true });
}

/**
 * Stops a whisper-server nimis started and didn't get to stop (it crashed, or was killed), which would
 * otherwise hold its model in memory for good. Only one that's still whisper-server: the pid may since
 * have gone to another process.
 */
function stopLeftoverServer(modelsDir: string): void {
  const file = join(modelsDir, PID_FILE);
  const text = readText(file);
  if (text === null) return;
  const pid = Number(text);
  rmSync(file, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    const name = execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).trim();
    if (name.endsWith("whisper-server")) process.kill(pid);
  } catch {
    // Not running.
  }
}

/** A port nothing is listening on, from the OS. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Waits until the server on `port` answers, which it does once the model is loaded. */
async function waitForServer(port: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("whisper-server didn't start in time");
}

/** Mono samples (16 kHz unless `rate` says otherwise) as a 16-bit WAV file, which whisper-server reads without ffmpeg and every browser plays. */
export function wavFile(samples: Float32Array, rate = SPEECH_SAMPLE_RATE): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    data.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); // bytes per second
  header.writeUInt16LE(2, 32); // bytes per sample frame
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** A file's text, or null if it can't be read. */
function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
