// Read aloud's speech: Kokoro, a small neural text-to-speech model, run on this machine by sherpa-onnx
// (the sherpa-onnx-node package, a prebuilt native addon). nimis downloads the model from
// sherpa-onnx's GitHub releases on first use or when auto-read is enabled, unpacks it into the models folder, and
// loads it in this process: sherpa-onnx loads and speaks on threads of its own, so the backend's event
// loop isn't held up. The model goes away after a while unused, and comes back on the next reading.
//
// sherpa-onnx 1.13 rather than 2.x: 2.x dropped espeak-ng, and silently skips any word that isn't in
// Kokoro's lexicon ("worktree", most identifiers), which is most of what a coding agent says.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { READ_ALOUD_VOICES, type ReadAloudState, type ReadAloudVoice } from "@shared/types";
import { download, errorMessage, removePartialDownloads, wavFile } from "./speech";

/** What speaks for Read aloud: Kokoro (KokoroReadAloud), or a stand-in in the fake sandbox. */
export interface ReadAloudEngine {
  state(): ReadAloudState;
  /** Starts loading the model (downloading it if needed), unless it's loaded or loading. */
  prepare(): void;
  /**
   * Speaks `text` with `voice`, loading the model first if needed, as a WAV file. A call for another
   * `reading` from the same page cancels that page's calls for other readings that are waiting or
   * being spoken (see NimisApi.readAloud and readingPage).
   */
  speak(text: string, voice: ReadAloudVoice, reading: string): Promise<Buffer>;
  /** Turned off globally. Cancel work and release the model, allowing a later re-enable. */
  reset(): void;
  /** Stops any work and frees the model. */
  close(): void;
}

/** A loaded model. */
export interface Tts {
  sampleRate: number;
  /** Speaks `text` as speaker `sid`. `keepGoing` is asked as it goes; once it says no, it stops early. */
  generate(text: string, sid: number, keepGoing: () => boolean): Promise<Float32Array>;
}

/** The model: Kokoro v1.0 (its English voices; the archive has others), full precision, which runs faster than the int8 one on Apple silicon. */
export const MODEL_NAME = "kokoro-multi-lang-v1_0";
const MODEL_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${MODEL_NAME}.tar.bz2`;

/** The longest text one call speaks. The renderer sends a sentence or a few at a time. */
export const MAX_SPEAK_CHARS = 2_000;

/** How long the model stays in memory after it was last used. */
const IDLE_MS = 10 * 60_000;

export const SUPERSEDED = "Read aloud moved on to another reading.";

/**
 * The page a reading is from: the part of its id before the first "/". Each page (the Mac's window,
 * a phone) plays its own readings, so one only replaces readings from the same page, never another
 * device's.
 */
export function readingPage(reading: string): string {
  const at = reading.indexOf("/");
  return at < 0 ? reading : reading.slice(0, at);
}

export interface KokoroReadAloudOptions {
  /**
   * Where the model is kept: a folder of Read aloud's own, since each engine clears what's left of
   * its own downloads cut short (`*.part`) from its folder.
   */
  modelsDir: string;
  emit: (state: ReadAloudState) => void;
  /** Where the model's archive is downloaded from. */
  modelUrl?: string;
  /** Loads the unpacked model in `dir`. sherpa-onnx by default. */
  loadModel?: (dir: string) => Promise<Tts>;
  idleMs?: number;
}

interface Loaded {
  ready: Promise<Tts>;
  abort: AbortController;
}

interface Job {
  text: string;
  sid: number;
  reading: string;
  cancelled: boolean;
  resolve: (wav: Buffer) => void;
  reject: (err: Error) => void;
}

export class KokoroReadAloud implements ReadAloudEngine {
  private current: ReadAloudState = { status: "idle" };
  private loaded: Loaded | null = null;
  private queue: Job[] = [];
  private running: Job | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private generating?: Promise<Float32Array>;
  private retiring?: Promise<void>;

  constructor(private readonly options: KokoroReadAloudOptions) {}

  state(): ReadAloudState {
    return this.current;
  }

  /** Whether the model is on disk, so speaking downloads nothing. */
  installed(): boolean {
    return existsSync(join(this.options.modelsDir, MODEL_NAME));
  }

  prepare(): void {
    if (this.closed) return;
    void this.load().ready.catch(() => {}); // Reported through the state; speak() rejects with it.
    this.touch();
  }

  speak(text: string, voice: ReadAloudVoice, reading: string): Promise<Buffer> {
    if (this.closed) return Promise.reject(new Error("Read aloud was stopped."));
    const sid = READ_ALOUD_VOICES.find((v) => v.value === voice)?.sid;
    if (sid === undefined) return Promise.reject(new Error(`"${voice}" isn't one of the voices Nimis offers.`));
    if (text.length > MAX_SPEAK_CHARS) return Promise.reject(new Error(`Read aloud speaks at most ${MAX_SPEAK_CHARS} characters at a time.`));
    // What's left of this page's other readings was stopped or replaced: don't make this one wait on it.
    const replaced = (j: Job) => j.reading !== reading && readingPage(j.reading) === readingPage(reading);
    for (const job of this.queue.filter(replaced)) job.reject(new Error(SUPERSEDED));
    this.queue = this.queue.filter((j) => !replaced(j));
    if (this.running && replaced(this.running)) this.running.cancelled = true;
    return new Promise<Buffer>((resolve, reject) => {
      this.queue.push({ text, sid, reading, cancelled: false, resolve, reject });
      void this.pump();
    });
  }

  close(): void {
    this.closed = true;
    this.reset();
  }

  reset(): void {
    for (const job of this.queue) job.reject(new Error("Read aloud was stopped."));
    this.queue = [];
    if (this.running) this.running.cancelled = true;
    // The old download/unpack still owns its temporary files until abort has settled.
    // Native loading and generation can still hold a whole model until they return.
    // Even a silent prepare after re-enable must wait, since it bypasses the speech queue.
    if (this.loaded) this.retiring = (this.generating ?? this.loaded.ready).then(() => {}, () => {});
    this.unload(new Error("Read aloud was stopped."));
    if (this.current.status === "failed") this.setState({ status: "idle" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Speaks the queued texts one at a time: the model speaks one thing at a time anyway. */
  private async pump(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = job;
    this.touch();
    try {
      const tts = await this.load().ready;
      if (job.cancelled) throw new Error(SUPERSEDED);
      this.generating = tts.generate(job.text, job.sid, () => !job.cancelled);
      const samples = await this.generating;
      if (job.cancelled) throw new Error(SUPERSEDED);
      job.resolve(wavFile(samples, tts.sampleRate));
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(errorMessage(err)));
    } finally {
      this.generating = undefined;
      this.running = null;
      this.touch();
      void this.pump();
    }
  }

  /** The model, loading it if it isn't (downloading it first if needed). */
  private load(): Loaded {
    if (this.loaded) return this.loaded;
    if (this.closed) throw new Error("Read aloud was stopped.");
    const abort = new AbortController();
    const retired = this.retiring;
    this.retiring = undefined;
    const loaded: Loaded = { abort, ready: retired ? retired.then(() => this.start(abort.signal)) : this.start(abort.signal) };
    this.loaded = loaded;
    loaded.ready.then(
      () => this.loaded === loaded && this.setState({ status: "ready" }),
      (err) => {
        if (this.loaded !== loaded) return;
        this.loaded = null; // The next use tries again.
        this.setState({ status: "failed", error: errorMessage(err) });
      },
    );
    return loaded;
  }

  private async start(signal: AbortSignal): Promise<Tts> {
    signal.throwIfAborted();
    const { modelsDir } = this.options;
    const dir = join(modelsDir, MODEL_NAME);
    this.setState({ status: "loading" });
    if (!this.installed()) {
      mkdirSync(modelsDir, { recursive: true });
      removePartialDownloads(modelsDir);
      const archive = join(modelsDir, `${MODEL_NAME}.tar.bz2`);
      if (!existsSync(archive)) {
        await download(this.options.modelUrl ?? MODEL_URL, archive, signal, (loaded, total) => {
          if (!signal.aborted) this.setState({ status: "downloading", loaded, total });
        });
      }
      signal.throwIfAborted();
      this.setState({ status: "loading" });
      await unpack(archive, dir, signal);
      rmSync(archive, { force: true });
    }
    signal.throwIfAborted();
    const tts = await (this.options.loadModel ?? loadSherpaModel)(dir);
    signal.throwIfAborted();
    return tts;
  }

  private unload(reason: Error): void {
    const loaded = this.loaded;
    if (!loaded) return;
    this.loaded = null;
    loaded.abort.abort(reason);
    this.setState({ status: "idle" });
  }

  /** Puts off unloading the model. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed || !this.loaded) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // Not while something waits on it, or while it's still downloading or loading: that would start it over.
      if (this.running || this.queue.length || this.current.status === "downloading" || this.current.status === "loading") return this.touch();
      this.unload(new Error("Read aloud was unloaded."));
    }, this.options.idleMs ?? IDLE_MS);
    this.idleTimer.unref();
  }

  private setState(state: ReadAloudState): void {
    this.current = state;
    this.options.emit(state);
  }
}

const execFileAsync = promisify(execFile);

/**
 * Unpacks the model's archive into `dir`, through a folder beside it renamed into place once it's
 * complete, so one cut short never passes for the model. The archive holds the model's folder.
 */
async function unpack(archive: string, dir: string, signal: AbortSignal): Promise<void> {
  const temp = `${dir}.unpacking`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try {
    await execFileAsync("tar", ["-xjf", archive, "-C", temp], { signal });
    const inner = join(temp, MODEL_NAME);
    if (!existsSync(join(inner, "model.onnx"))) throw new Error("the archive doesn't hold the model");
    renameSync(inner, dir);
  } catch (err) {
    // An archive that won't unpack is downloaded again next time.
    if (!signal.aborted) rmSync(archive, { force: true });
    throw new Error(`Read aloud's model couldn't be unpacked: ${errorMessage(err)}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The parts of sherpa-onnx-node used here (it has no types of its own). */
interface SherpaOfflineTts {
  sampleRate: number;
  generateAsync(request: { text: string; sid: number; speed: number; enableExternalBuffer: boolean; onProgress?: (info: { samples: Float32Array; progress: number }) => number }): Promise<{
    samples: Float32Array;
    sampleRate: number;
  }>;
}

/** Loads the unpacked model with sherpa-onnx, on its own threads. */
async function loadSherpaModel(dir: string): Promise<Tts> {
  let sherpa: { OfflineTts: { createAsync(config: unknown): Promise<SherpaOfflineTts> } };
  try {
    const mod = (await import("sherpa-onnx-node")) as { default?: typeof sherpa } & typeof sherpa;
    sherpa = mod.default ?? mod;
  } catch (err) {
    throw new Error(`Read aloud can't run on this computer: ${errorMessage(err)}`);
  }
  const tts = await sherpa.OfflineTts.createAsync({
    model: {
      kokoro: {
        model: join(dir, "model.onnx"),
        voices: join(dir, "voices.bin"),
        tokens: join(dir, "tokens.txt"),
        // Words missing from the lexicon are spelled out by espeak-ng, from this data.
        dataDir: join(dir, "espeak-ng-data"),
        lexicon: join(dir, "lexicon-us-en.txt"),
        lang: "en-us",
      },
      numThreads: 4,
      provider: "cpu",
      debug: false,
    },
    // One sentence at a time, so each comes back (and keepGoing is asked) as soon as it's spoken.
    maxNumSentences: 1,
  });
  return {
    sampleRate: tts.sampleRate,
    async generate(text, sid, keepGoing) {
      // Copied into a buffer of V8's own: Electron's memory cage refuses the external one sherpa-onnx
      // would hand back ("External buffers are not allowed"), though plain Node takes it.
      const audio = await tts.generateAsync({ text, sid, speed: 1, enableExternalBuffer: false, onProgress: () => (keepGoing() ? 1 : 0) });
      return audio.samples;
    },
  };
}
