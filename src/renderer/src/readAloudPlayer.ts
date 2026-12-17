// Read aloud's player: one audio element for the page, playing a reply piece by piece as the Mac
// speaks each (see speakable.ts for the pieces, src/main/readAloud.ts for the speaking). Plain audio,
// rather than the browser's own speech, so a phone keeps playing with its screen locked, and its lock
// screen and headphones can pause it and skip through it (the Media Session API). Kept free of React,
// and given what it plays through, so it can be unit tested.

import type { ReadAloudVoice } from "@shared/types";
import { loadReadAloudPrefs, type ReadAloudPrefs, saveReadAloudPrefs } from "./readAloudView";
import { type SpeechContext, type SpeechThread, speechContext, toSpeech } from "@shared/speakable";

/** A reply being read. */
export interface Reading {
  automatic?: boolean;
  /** Unique to this time it's read, so the Mac can tell a new reading from what's left of an old one. */
  id: string;
  threadId: string;
  seq: number;
  /** The thread's title, which the lock screen shows. */
  title: string;
  pieces: string[];
  /** Indices of pieces that follow a blank line in the speakable text. */
  paragraphStarts: Set<number>;
}

export interface PlayerState {
  /** What's being read, or null when nothing is. */
  reading: Reading | null;
  /** The piece of it being read. */
  index: number;
  /** Waiting for the Mac to speak the piece. */
  loading: boolean;
  /** Paused by the user (or by something else that took the audio, such as a call). */
  paused: boolean;
  /** Replies waiting to be read after this one (auto-read's, when one arrives mid-reading). */
  queued: Reading[];
  prefs: ReadAloudPrefs;
}

/** The parts of an audio element the player uses. */
export interface PlayerAudio {
  src: string;
  playbackRate: number;
  muted: boolean;
  readonly error?: MediaError | null;
  readonly ended: boolean;
  readonly paused: boolean;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: "error" | "ended" | "pause" | "play", listener: () => void): void;
}

export interface PlayerDeps {
  /** This page's id, unique to it: the Mac only lets a reading replace this page's others, not another device's. */
  page: string;
  /** Speaks a piece on the Mac: base64 of a WAV file (NimisApi.readAloud). */
  speak(text: string, voice: ReadAloudVoice, reading: string): Promise<string>;
  createAudio(): PlayerAudio;
  /** A moment of silence to play, played on a tap so a phone lets the page play audio later without one. */
  silence: string;
  /** An address the audio element can play a WAV file from, and its release. */
  audioUrl(base64: string): string;
  releaseUrl(url: string): void;
  storage?: Pick<Storage, "getItem" | "setItem">;
  /** The lock screen's and headphones' controls, where the browser has them. */
  mediaSession?: MediaSession;
  setReadingMusic?(active: boolean): Promise<void>;
  onError(err: unknown): void;
}

// Browsers decide which other apps to interrupt and resume. Preserve the prior session
// type across the queue, including the initial tap that unlocks playback.
export function browserReadingMusic(session?: { type: string }): PlayerDeps["setReadingMusic"] {
  if (!session) return;
  let priorType: string;
  return async (active) => {
    if (active) {
      priorType = session.type;
      session.type = "transient-solo";
    } else if (session.type === "transient-solo") {
      session.type = priorType;
    }
  };
}

/** How many pieces ahead of the one playing are spoken, so each is ready before the one before it ends. */
const LOOKAHEAD = 2;
const READING_GAP_MS = 750;
const PARAGRAPH_GAP_MS = 300;

export class ReadAloudPlayer {
  private state: PlayerState;
  private readonly listeners = new Set<() => void>();
  private audio: PlayerAudio | null = null;
  /** The current reading's pieces, spoken or being spoken, by index. */
  private urls = new Map<number, Promise<string>>();
  private readonly ready = new Set<number>();
  /** Only the queue head's first WAV. No object URL until it becomes active. */
  private prefetch?: { reading: Reading; wav?: Promise<string> };
  /** The address the audio element is playing a piece from, to tell its events from the silence's. */
  private playing: string | null = null;
  private unlocked = false;
  private count = 0;
  private recordings = 0;
  /** The threads, whose linked PRs replies are spoken with the titles of (see setThreads). */
  private threads: readonly SpeechThread[] = [];
  private resumeAfterRecording = false;
  /** Back can restart the same index and URL. Only the latest load or play may update state. */
  private generation = 0;
  private gap: ReturnType<typeof setTimeout> | undefined;
  private music: Promise<void> | null = null;

  private interruptMusic(): void {
    this.music ??= this.deps.setReadingMusic?.(true).catch(console.warn) ?? null;
  }

  private restoreMusic(): void {
    if (!this.music) return;
    this.music = null;
    void this.deps.setReadingMusic?.(false).catch(console.warn);
  }

  constructor(private readonly deps: PlayerDeps) {
    this.state = { reading: null, index: 0, loading: false, paused: false, queued: [], prefs: loadReadAloudPrefs(deps.storage) };
  }

  getState = (): PlayerState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setPrefs(patch: Partial<ReadAloudPrefs>): void {
    const prefs = { ...this.state.prefs, ...patch };
    if (this.deps.storage && !saveReadAloudPrefs(this.deps.storage, prefs)) {
      this.deps.onError(new Error("This device couldn't save your voice settings. Changes apply until this page closes."));
    }
    this.applyPrefs(prefs);
  }

  refreshPrefs(): void {
    const prefs = loadReadAloudPrefs(this.deps.storage);
    this.applyPrefs(prefs);
  }

  private applyPrefs(prefs: ReadAloudPrefs): void {
    if (this.state.prefs.autoRead && !prefs.autoRead) this.stop();
    if (this.audio) this.audio.playbackRate = prefs.rate;
    const head = this.prefetch?.reading;
    if (head && prefs.voice !== this.state.prefs.voice) {
      // A new id lets the Mac cancel the old voice instead of queuing behind it.
      this.set({ prefs, queued: [{ ...head, id: this.readingId(head) }, ...this.state.queued.slice(1)] });
    } else {
      this.set({ prefs });
    }
  }

  /**
   * Lets this page play audio later without a tap (auto-read's), which a phone allows once it has
   * played some on one. Call it from a tap or click.
   */
  unlock(): void {
    if (this.unlocked) return;
    const audio = this.element();
    if (this.playing !== null) return; // Already playing: unlocked by that.
    audio.src = this.deps.silence;
    void audio.play().then(
      () => (this.unlocked = true),
      () => {},
    );
  }

  private readingId({ threadId, seq }: Pick<Reading, "threadId" | "seq">): string {
    return `${this.deps.page}/${threadId}:${seq}:${++this.count}`;
  }

  /**
   * Reads a reply: at once, in place of whatever's being read, or (`queue`, for auto-read) after it
   * and what's already waiting. Call it from a tap or click unless it's queued.
   */
  read(reply: { threadId: string; seq: number; title: string; text: string }, { queue = false } = {}): void {
    // Only the PRs of the threads this one is about, so a number can't take another project's title.
    const { pieces, paragraphStarts } = toSpeech(reply.text, this.speechContext(reply.threadId));
    if (!pieces.length) return;
    const reading: Reading = {
      id: this.readingId(reply),
      automatic: queue,
      threadId: reply.threadId,
      seq: reply.seq,
      title: reply.title,
      pieces,
      paragraphStarts,
    };
    const same = (r: Reading) => r.threadId === reply.threadId && r.seq === reply.seq;
    if (queue && this.state.reading) {
      if (!same(this.state.reading) && !this.state.queued.some(same)) this.set({ queued: [...this.state.queued, reading] });
      return;
    }
    this.interruptMusic();
    if (!queue) this.unlock();
    // A manual selection can promote the same request, including while it's in flight.
    const head = this.prefetch?.reading;
    if (head && same(head) && head.pieces[0] === pieces[0]) reading.id = head.id;
    this.start(reading, this.state.queued.filter((r) => !same(r)));
  }

  /** What speech knows for a reply in `threadId`: the titles of its threads' linked PRs (see setThreads). */
  speechContext(threadId: string): SpeechContext {
    return speechContext(this.threads, threadId);
  }

  /** The threads as they are now, for later readings to say linked PRs' titles (see read). */
  setThreads(threads: readonly SpeechThread[]): void {
    this.threads = threads;
  }

  /** Whether the reply at `seq` in `threadId` is being read. */
  isReading(threadId: string, seq: number): boolean {
    return this.state.reading?.threadId === threadId && this.state.reading.seq === seq;
  }

  /** End the interrupted reply, holding the queue (including new arrivals) until capture ends. */
  interruptForRecording(): () => void {
    if (++this.recordings === 1) {
      // External playback can start before the element delivers its play event.
      if (this.audio) this.audio.muted = true;
      if (this.state.reading && !this.state.paused) this.next();
    }
    return () => {
      if (--this.recordings) return;
      if (this.audio) {
        this.audio.pause();
        this.audio.muted = false;
      }
      if (this.resumeAfterRecording) {
        this.resumeAfterRecording = false;
        this.togglePause();
      }
    };
  }

  togglePause(): void {
    if (!this.state.reading) return;
    if (this.state.paused) {
      if (this.recordings) return;
      this.set({ paused: false });
      if (this.state.loading) return;
      if (this.playing) void this.playAudio();
      else this.skip(1); // Paused between pieces. Resume immediately.
    } else {
      this.cancelGap();
      this.set({ paused: true });
      this.audio?.pause();
    }
  }

  /** Moves `delta` pieces on (or back), within the reading. Past the end goes on to the next reading. */
  skip(delta: number): void {
    const reading = this.state.reading;
    if (!reading) return;
    const index = this.state.index + delta;
    if (index >= reading.pieces.length) return this.next();
    void this.playPiece(Math.max(0, index));
  }

  /** Stops reading, and drops what was waiting. */
  stop(): void {
    this.resumeAfterRecording = false;
    this.clear();
    this.restoreMusic();
    this.set({ reading: null, index: 0, loading: false, paused: false, queued: [] });
  }

  /**
   * Drops the threads that are gone, all but `threadIds`: stops reading one, and drops what of them
   * was waiting. The voice sample, which is no thread's (threadId ""), stays.
   */
  keepOnly(threadIds: ReadonlySet<string>, automatic = threadIds): void {
    const gone = (r: Reading) => r.threadId !== "" && !(r.automatic ? automatic : threadIds).has(r.threadId);
    const { reading, index, loading } = this.state;
    const queued = this.state.queued.filter((r) => !gone(r));
    // The last piece already ended and the queue emptied during its gap (possibly paused).
    if (reading && !queued.length && index + 1 === reading.pieces.length && !loading && !this.playing) return this.stop();
    if (reading && gone(reading)) return this.next(queued);
    if (queued.length !== this.state.queued.length) this.set({ queued });
  }

  private start(reading: Reading, queued: Reading[], paused = false): void {
    const wav = this.prefetch?.reading.id === reading.id ? this.prefetch.wav : undefined;
    this.clear();
    if (this.recordings && !paused) {
      this.resumeAfterRecording = true;
      paused = true;
    }
    this.set({ reading, index: 0, loading: true, paused, queued });
    void this.playPiece(0, wav);
  }

  /** On to the next reading waiting, or done. */
  private next(queued = this.state.queued): void {
    const [following, ...rest] = queued;
    if (following) this.start(following, rest, this.state.paused);
    else this.stop();
  }

  private cancelGap(): void {
    clearTimeout(this.gap);
    this.gap = undefined;
  }

  private ended(): void {
    const { reading, index, queued, paused } = this.state;
    if (!reading) return;
    this.playing = null;
    const last = index + 1 === reading.pieces.length;
    if (last && !queued.length) return this.stop();
    if (paused) return;
    const delay = last ? READING_GAP_MS : reading.paragraphStarts.has(index + 1) ? PARAGRAPH_GAP_MS : 0;
    if (!delay) return this.skip(1);
    // Leave the queue live until the gap ends so Skip and thread removal still work.
    const generation = ++this.generation;
    this.gap = setTimeout(() => {
      if (generation === this.generation && !this.state.paused) this.skip(1);
    }, delay);
  }

  private async playPiece(index: number, wav?: Promise<string>): Promise<void> {
    this.cancelGap();
    const generation = ++this.generation;
    const reading = this.state.reading!;
    this.audio?.pause();
    this.playing = null;
    this.set({ index, loading: true });
    this.trim();
    // A promoted request might still need a retry. Keep that retry ahead of
    // lookahead on the serial speaker, including when Back restarts piece zero.
    const defer = index === 0 && (wav !== undefined || this.urls.has(0));
    const current = this.piece(reading, index, wav);
    const lookAhead = () => {
      for (let i = index + 1; i <= index + LOOKAHEAD && i < reading.pieces.length; i++) void this.piece(reading, i).catch(() => {});
    };
    if (!defer) lookAhead();
    let url: string;
    try {
      url = await current;
      if (defer && generation === this.generation) lookAhead();
      if (this.music) await this.music;
    } catch (err) {
      // A reading that was stopped or replaced meanwhile doesn't matter any more.
      if (generation === this.generation) {
        this.stop();
        this.deps.onError(err);
      }
      return;
    }
    if (generation !== this.generation) return;
    const audio = this.element();
    this.playing = url;
    audio.src = url;
    audio.playbackRate = this.state.prefs.rate;
    this.set({ loading: false });
    if (!this.state.paused) await this.playAudio();
  }

  private async playAudio(): Promise<void> {
    const generation = ++this.generation;
    this.interruptMusic();
    try {
      await this.element().play();
      if (generation === this.generation) this.unlocked = true;
    } catch (err) {
      if (generation !== this.generation || this.state.paused) return;
      // Not allowed without a tap (auto-read, on a phone that hasn't played anything yet): wait for Play.
      if (err instanceof Error && err.name === "NotAllowedError") {
        this.restoreMusic();
        this.set({ paused: true });
      } else {
        this.stop();
        this.deps.onError(err);
      }
    }
  }

  private prefetchNext(): void {
    const { reading, queued: [head], index, loading, prefs } = this.state;
    if (this.prefetch || !head || !reading || loading) return;
    // A different reading id cancels this page's outstanding work on the Mac. Wait for
    // all requests to settle and every remaining piece to be ready, even after a skip.
    if (this.ready.size !== this.urls.size || reading.pieces.length > index + LOOKAHEAD + 1) return;
    for (let i = index; i < reading.pieces.length; i++) if (!this.ready.has(i)) return;
    const wav = this.deps.speak(head.pieces[0]!, prefs.voice, head.id);
    this.prefetch = { reading: head, wav };
    // Remember the attempt without retrying on every state change. On promotion a
    // known failure requests piece zero normally, ahead of its own lookahead.
    wav.catch(() => {
      if (this.prefetch?.wav === wav) this.prefetch.wav = undefined;
    });
  }

  /** Keep a short Back buffer as well as the lookahead. Leave pending requests shareable. */
  private trim(): void {
    for (const index of this.ready) {
      if (Math.abs(index - this.state.index) <= LOOKAHEAD) continue;
      this.ready.delete(index);
      void this.urls.get(index)!.then((url) => this.deps.releaseUrl(url));
      this.urls.delete(index);
    }
  }

  /** The piece at `index`, spoken (or being spoken) by the Mac, as an address to play. */
  private piece(reading: Reading, index: number, wav?: Promise<string>): Promise<string> {
    const cached = this.urls.get(index);
    if (cached) return cached;
    const speak = () => this.deps.speak(reading.pieces[index]!, this.state.prefs.voice, reading.id);
    // A speculative failure (including cancellation by Back) gets one normal attempt
    // on promotion. Never restart synthesis for a reading that's since been replaced.
    const source = wav?.catch((err) => {
      if (reading !== this.state.reading || index !== this.state.index) throw err;
      return speak();
    }) ?? speak();
    const url = source.then((data) => this.deps.audioUrl(data));
    this.urls.set(index, url);
    url.then(() => {
      if (this.urls.get(index) !== url) return;
      this.ready.add(index);
      this.trim();
      this.prefetchNext();
    }, () => {
      if (this.urls.get(index) !== url) return;
      this.urls.delete(index);
      this.prefetchNext();
    });
    return url;
  }

  /** Stops the audio and lets go of the current reading's pieces. */
  private clear(): void {
    this.cancelGap();
    this.generation++;
    this.audio?.pause();
    this.playing = null;
    for (const url of this.urls.values()) url.then((u) => this.deps.releaseUrl(u), () => {});
    this.urls = new Map();
    this.ready.clear();
  }

  private element(): PlayerAudio {
    if (this.audio) return this.audio;
    const audio = this.deps.createAudio();
    audio.muted = this.recordings > 0;
    // Each only for a piece's own playing, not the silence unlock() plays.
    const ours = () => this.playing !== null && audio.src === this.playing;
    audio.addEventListener("ended", () => ours() && audio.ended && this.ended());
    audio.addEventListener("error", () => {
      if (!ours() || !audio.error) return;
      const error = audio.error;
      this.stop();
      this.deps.onError(new Error(error.message || "Couldn't play read aloud audio."));
    });
    // Paused or played from outside (the lock screen, headphones, a call taking the audio). Not the
    // pause before a skip: by the time its event arrives, the next piece is playing.
    audio.addEventListener("pause", () => ours() && audio.paused && !audio.ended && !this.state.paused && this.set({ paused: true }));
    audio.addEventListener("play", () => {
      if (audio.paused) return;
      if (this.recordings) audio.pause();
      else if (ours() && this.state.paused) this.set({ paused: false });
    });
    const session = this.deps.mediaSession;
    if (session) {
      const handle = (action: MediaSessionAction, handler: () => void) => {
        try {
          session.setActionHandler(action, handler);
        } catch {
          // Not supported here.
        }
      };
      handle("play", () => this.state.paused && this.togglePause());
      handle("pause", () => !this.state.paused && this.togglePause());
      handle("stop", () => this.stop());
      handle("previoustrack", () => this.skip(-1));
      handle("nexttrack", () => this.skip(1));
    }
    this.audio = audio;
    return audio;
  }

  private previews = false;
  setPreviews(enabled: boolean) {
    this.previews = enabled;
    this.updateSession();
  }

  /** What the lock screen shows: the piece being read, from which thread. */
  private updateSession(): void {
    const session = this.deps.mediaSession;
    if (!session) return;
    const { reading, index, paused } = this.state;
    session.playbackState = !reading ? "none" : paused ? "paused" : "playing";
    if (typeof MediaMetadata === "undefined") return;
    session.metadata = !this.previews && reading ? new MediaMetadata({ title: "Nimis" }) : reading ? new MediaMetadata({ title: reading.pieces[index] ?? reading.title, artist: reading.title, album: "Nimis" }) : null;
  }

  private set(patch: Partial<PlayerState>): void {
    const before = this.state;
    this.state = { ...before, ...patch };
    if (this.prefetch?.reading !== this.state.queued[0]) this.prefetch = undefined;
    this.prefetchNext();
    // The lock screen follows every change, a pause from anywhere included, or it would offer Pause on paused audio.
    if (this.state.reading !== before.reading || this.state.index !== before.index || this.state.paused !== before.paused) this.updateSession();
    for (const listener of this.listeners) listener();
  }
}
