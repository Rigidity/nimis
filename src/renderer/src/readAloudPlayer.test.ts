import { afterEach, describe, expect, it, vi } from "vitest";
import { browserReadingMusic, type PlayerAudio, type PlayerDeps, ReadAloudPlayer } from "./readAloudPlayer";

/** An audio element: events arrive a task later, as a browser's do. `blocked` refuses to play, as a phone does without a tap. */
class FakeAudio implements PlayerAudio {
  src = "";
  playbackRate = 1;
  muted = false;
  ended = false;
  paused = true;
  blocked = false;
  error: MediaError | null = null;
  fail() {
    this.error = { message: "decode failed" } as MediaError;
    this.fire("error");
  }
  played: string[] = [];
  private listeners = new Map<string, (() => void)[]>();

  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  private fire(type: string) {
    setTimeout(() => this.listeners.get(type)?.forEach((l) => l()), 0);
  }
  async play() {
    if (this.blocked && !this.src.startsWith("silence")) throw new DOMException("Blocked", "NotAllowedError");
    this.paused = false;
    this.ended = false;
    this.played.push(this.src);
    this.fire("play");
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.fire("pause");
  }
  /** Plays to the end, as the element does: paused, then ended. */
  finish() {
    this.paused = true;
    this.ended = true;
    this.fire("pause");
    this.fire("ended");
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function makePlayer(options: { storage?: PlayerDeps["storage"]; setReadingMusic?: PlayerDeps["setReadingMusic"]; fail?: (text: string) => boolean; speak?: PlayerDeps["speak"]; page?: string; mediaSession?: MediaSession } = {}) {
  const audio = new FakeAudio();
  const spoken: { text: string; reading: string }[] = [];
  const errors: unknown[] = [];
  const released: string[] = [];
  const music: boolean[] = [];
  const player = new ReadAloudPlayer({
    setReadingMusic: options.setReadingMusic ?? (async (active) => { music.push(active); }),
    storage: options.storage,
    page: options.page ?? "page",
    speak: options.speak ?? (async (text, _voice, reading) => {
      spoken.push({ text, reading });
      if (options.fail?.(text)) throw new Error(`couldn't speak ${text}`);
      return text;
    }),
    createAudio: () => audio,
    silence: "silence",
    audioUrl: (b64) => `url:${b64}`,
    releaseUrl: (url) => released.push(url),
    onError: (err) => errors.push(err),
    mediaSession: options.mediaSession,
  });
  return { player, audio, spoken, errors, released, music };
}

const reply = (seq: number, text: string) => ({ threadId: "t", seq, title: "Thread", text });
const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} is here and it is long enough to matter.`).join(" ");

describe("ReadAloudPlayer", () => {
  it("stops playback and clears queued replies when another tab disables auto-read", async () => {
    let value = "";
    const storage = { getItem: () => value, setItem: (_key: string, text: string) => { value = text; } };
    const { player, audio } = makePlayer({ storage });
    player.setPrefs({ autoRead: true });
    player.read(reply(1, "First reply."));
    player.read(reply(2, "Second reply."), { queue: true });
    await tick();
    expect(audio.paused).toBe(false);
    expect(player.getState().queued).toHaveLength(1);
    makePlayer({ storage }).player.setPrefs({ autoRead: false });
    player.refreshPrefs();
    expect(audio.paused).toBe(true);
    expect(player.getState()).toMatchObject({ reading: null, queued: [], prefs: { autoRead: false } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("says the titles of the PRs linked to the thread being read, and no other's", async () => {
    const { player, spoken } = makePlayer();
    const pr = (ref: string, title: string) => ({ kind: "github-pr", ref, title });
    player.setThreads([
      { id: "t", parentId: null, links: [pr("org/app#244", "Fix the audio")] },
      { id: "elsewhere", parentId: null, links: [pr("other/x#245", "Not this one")] },
    ]);
    player.read(reply(1, "PR #244 and PR #245 are open."));
    await tick();
    expect(spoken[0]!.text).toBe("pull request 244, Fix the audio, and pull request 245 are open.");
    player.stop();
  });

  it("interrupts the current reply and holds existing and arriving replies through recording", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Second."), { queue: true });
    await tick();
    expect(audio.paused).toBe(false);
    const release = player.interruptForRecording();
    expect(audio.paused).toBe(true);
    player.read(reply(3, "Third."), { queue: true });
    player.togglePause();
    await tick();
    expect(audio.played).toEqual(["url:First."]);
    expect(player.getState().queued.map((r) => r.seq)).toEqual([3]);
    release();
    await tick();
    expect(audio.played).toEqual(["url:First.", "url:Second."]);
    player.skip(1);
    await tick();
    expect(audio.played.at(-1)).toBe("url:Third.");
  });

  it("silences external play even before the play event and until the last recording ends", async () => {
    const { player, audio } = makePlayer();
    const release = player.interruptForRecording();
    player.read(reply(1, "First."), { queue: true });
    await tick();
    const finish = player.interruptForRecording();
    release();
    await audio.play();
    expect(audio.muted).toBe(true);
    await tick();
    expect(audio.paused).toBe(true);
    finish();
    expect(audio.muted).toBe(false);
    expect(audio.paused).toBe(false);
  });

  it("holds auto-read from idle and respects Stop during capture", async () => {
    const { player, audio } = makePlayer();
    const release = player.interruptForRecording();
    player.read(reply(1, "First."), { queue: true });
    await tick();
    player.stop();
    release();
    await tick();
    expect(audio.played).toEqual([]);
    expect(player.getState().reading).toBeNull();
  });

  it("doesn't resume a user pause or replay an interrupted load", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, "First."), { queue: true });
    player.togglePause();
    const release = player.interruptForRecording();
    release();
    await tick();
    expect(player.getState()).toMatchObject({ paused: true, reading: { seq: 1 } });
    player.read(reply(2, "Second."), { queue: true });
    player.skip(1);
    player.togglePause();
    const finish = player.interruptForRecording();
    finish();
    await tick();
    expect(audio.played).toEqual([]);
    expect(player.getState().reading).toBeNull();
  });

  it("requests a temporary browser interruption through the queue and restores the previous type", () => {
    const session = { type: "playback" };
    const { player } = makePlayer({ setReadingMusic: browserReadingMusic(session) });
    player.read(reply(1, "First."));
    player.read(reply(2, "Second."), { queue: true });
    expect(session.type).toBe("transient-solo");
    player.skip(1);
    expect(session.type).toBe("transient-solo");
    player.keepOnly(new Set());
    expect(session.type).toBe("playback");
    expect(browserReadingMusic(undefined)).toBeUndefined();
  });

  it("doesn't start speech if cancelled while waiting for music to pause", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const changes: boolean[] = [];
    const { player, audio } = makePlayer({ setReadingMusic: async (active) => {
      changes.push(active);
      if (active) await pending;
    } });
    player.read(reply(1, "Hello."), { queue: true });
    await tick();
    expect(audio.played).toEqual([]);
    player.stop();
    finish();
    await tick();
    expect(changes).toEqual([true, false]);
    expect(audio.played).toEqual([]);
  });

  it("only plays once when Back reloads the first piece before it arrives", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, "First."), { queue: true });
    player.skip(-1);
    await tick();
    expect(audio.played).toEqual(["url:First."]);
  });

  it("ignores a late play rejection after Back replays the same URL", async () => {
    vi.useFakeTimers();
    const { player, audio, errors, music } = makePlayer();
    let abort!: () => void;
    vi.spyOn(audio, "play").mockImplementationOnce(() => new Promise<void>((_, reject) => {
      abort = () => reject(new DOMException("Interrupted", "AbortError"));
    }));
    player.read(reply(1, "First."), { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    player.read(reply(2, "Second."), { queue: true });
    player.skip(-1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.played).toEqual(["url:First."]);
    abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(player.getState()).toMatchObject({ reading: { seq: 1 }, queued: [{ seq: 2 }], paused: false });
    expect(errors).toEqual([]);
    expect(music).toEqual([true]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(750);
    expect(audio.src).toBe("url:Second.");
    audio.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(music).toEqual([true, false]);
  });

  it("holds music across replacements, skips and queued readings until the last ends", async () => {
    vi.useFakeTimers();
    const { player, audio, music } = makePlayer();
    player.read(reply(1, long));
    await vi.advanceTimersByTimeAsync(1);
    player.skip(1);
    player.read(reply(2, "Replacement."));
    player.read(reply(3, "Queued."), { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(750);
    expect(music).toEqual([true]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(1);
    player.stop();
    expect(music).toEqual([true, false]);
  });

  it("restores on a media error", async () => {
    const { player, audio, errors, music } = makePlayer();
    player.read(reply(1, "Hello."));
    await tick();
    audio.fail();
    await tick();
    expect(errors).toHaveLength(1);
    expect(music).toEqual([true, false]);
  });

  it("asks for the pieces after the first along with it, not once it's back", async () => {
    let resolve!: (v: string) => void;
    const asked: string[] = [];
    const { player } = makePlayer({ speak: (text?: string) => (asked.push(text!), new Promise((r) => (resolve = r))) } as never);
    player.read(reply(1, long));
    // In order: the Mac speaks them in the order asked.
    expect(asked).toEqual(player.getState().reading!.pieces.slice(0, 3));
    resolve("x");
  });

  it("plays a reply piece by piece, speaking ahead, then stops", async () => {
    const { player, audio, spoken } = makePlayer();
    player.read(reply(1, long));
    await tick();
    const { reading } = player.getState();
    expect(reading?.pieces.length).toBeGreaterThan(2);
    expect(audio.src).toBe(`url:${reading!.pieces[0]}`);
    // The next two are spoken while the first plays.
    expect(spoken.map((s) => s.text)).toEqual(reading!.pieces.slice(0, 3));
    for (let i = 1; i < reading!.pieces.length; i++) {
      audio.finish();
      await tick();
      expect(player.getState().index).toBe(i);
      expect(audio.src).toBe(`url:${reading!.pieces[i]}`);
      expect(player.getState().paused).toBe(false);
    }
    audio.finish();
    await tick();
    expect(player.getState().reading).toBeNull();
  });

  it("pauses and resumes, and follows a pause from outside (the lock screen)", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, long));
    await tick();
    player.togglePause();
    expect(audio.paused).toBe(true);
    await tick();
    expect(player.getState().paused).toBe(true);
    player.togglePause();
    await tick();
    expect(audio.paused).toBe(false);
    expect(player.getState().paused).toBe(false);
    audio.pause(); // Headphones taken out.
    await tick();
    expect(player.getState().paused).toBe(true);
  });

  it("doesn't take the pause before a skip for the user's", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, long));
    await tick();
    player.skip(1);
    await tick();
    expect(player.getState().index).toBe(1);
    expect(player.getState().paused).toBe(false);
    expect(audio.paused).toBe(false);
    player.skip(-5);
    await tick();
    expect(player.getState().index).toBe(0);
  });

  it("bounds retained audio and reuses the queued WAV across Back and a thread switch", async () => {
    vi.useFakeTimers();
    const { player, spoken, released, audio } = makePlayer();
    player.read(reply(1, Array.from({ length: 12 }, (_, i) => `Paragraph ${i}.`).join("\n\n")), { queue: true });
    player.read(reply(2, "Next."), { queue: true });
    for (let i = 0; i < 12; i++) {
      if (i) player.skip(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(spoken.length - released.length).toBeLessThanOrEqual(6);
      if (i < 9) expect(spoken.some(({ text }) => text === "Next.")).toBe(false);
    }
    expect(released).toHaveLength(9);
    player.skip(-1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe("url:Paragraph 10.");
    player.read({ ...reply(3, "Replacement."), threadId: "u" });
    await vi.advanceTimersByTimeAsync(1);
    player.skip(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe("url:Next.");
    expect(spoken.filter(({ text }) => text === "Next.")).toHaveLength(1);
    player.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(released).toHaveLength(14);
  });

  it("overlaps simulated synthesis with playback and leaves exactly the reply gap", async () => {
    vi.useFakeTimers();
    const { player, audio, music } = makePlayer({
      speak: (text) => new Promise((resolve) => setTimeout(() => resolve(text), 1200)),
    });
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Second."), { queue: true });
    await vi.advanceTimersByTimeAsync(1200 + 2000);
    expect(audio.played).toEqual(["url:First."]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(749);
    expect(audio.played).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.played).toEqual(["url:First.", "url:Second."]);
    expect(music).toEqual([true]);
  });

  it("waits for active lookahead to settle and only prepares the first piece of the queue head", async () => {
    const calls: string[] = [];
    let finish!: () => void;
    const { player, audio } = makePlayer({ speak: async (text) => {
      calls.push(text);
      if (text === "Last.") await new Promise<void>((resolve) => (finish = resolve));
      return text;
    } });
    player.read(reply(1, "First.\n\nLast."), { queue: true });
    player.read(reply(2, long), { queue: true });
    player.read(reply(3, "Third."), { queue: true });
    await tick();
    expect(calls).toEqual(["First.", "Last."]);
    finish();
    await tick();
    expect(calls).toEqual(["First.", "Last.", player.getState().queued[0]!.pieces[0]]);
    expect(audio.played).toEqual(["url:First."]);
  });

  it.each(["skip", "manual"])("shares pending speech on %s and Back", async (action) => {
    let finish!: () => void;
    const speak = vi.fn(async (text: string) => {
      if (text === "Next.") await new Promise<void>((resolve) => (finish = resolve));
      return text;
    });
    const { player, audio } = makePlayer({ speak });
    player.read(reply(1, "First."), { queue: true });
    await tick();
    player.read(reply(2, "Next."), { queue: true });
    const id = player.getState().queued[0]!.id;
    expect(speak).toHaveBeenLastCalledWith("Next.", "af_heart", id);
    if (action === "skip") player.skip(1);
    else player.read(reply(2, "Next."));
    player.skip(-1);
    finish();
    await tick();
    expect(speak).toHaveBeenCalledTimes(2);
    expect(audio.played).toEqual(["url:First.", "url:Next."]);
  });

  it("discards removed threads and old voices even if they finish after promotion", async () => {
    const stale: (() => void)[] = [];
    const { player, audio, errors } = makePlayer({ speak: async (text, voice) => {
      if (text !== "First." && voice !== "af_bella") await new Promise<void>((resolve) => stale.push(resolve));
      return text + voice;
    } });
    player.read(reply(1, "First."), { queue: true });
    player.read({ ...reply(2, "Gone."), threadId: "u" }, { queue: true });
    player.read(reply(3, "Third."), { queue: true });
    await tick();
    player.keepOnly(new Set(["t"]));
    player.setPrefs({ voice: "af_bella" });
    player.skip(1);
    await tick();
    expect(stale).toHaveLength(2);
    stale.forEach((finish) => finish());
    await tick();
    expect(audio.played).toEqual(["url:First.af_heart", "url:Third.af_bella"]);
    expect(errors).toEqual([]);
  });

  it("supersedes old voice requests on the serial speaker and promotes the latest id", async () => {
    const pending: { id: string; voice: string; resolve: (text: string) => void; reject: () => void }[] = [];
    const { player, audio, errors } = makePlayer({ speak: async (text, voice, id) => {
      if (text === "First.") return text;
      // Like the Mac, only different reading ids from this page supersede pending jobs.
      while (pending.length && pending[0]!.id !== id) pending.shift()!.reject();
      return new Promise<string>((resolve, reject) => pending.push({ id, voice, resolve, reject }));
    } });
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Next."), { queue: true });
    await tick();
    const original = pending[0]!.id;
    player.setPrefs({ voice: "af_bella" });
    player.setPrefs({ voice: "af_heart" });
    player.skip(1);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).not.toBe(original);
    expect(pending[0]).toMatchObject({ id: player.getState().reading!.id, voice: "af_heart" });
    pending.shift()!.resolve("Next.");
    await tick();
    expect(audio.played).toEqual(["url:First.", "url:Next."]);
    expect(errors).toEqual([]);
  });

  it("retries a promoted prefetch before its lookahead even across Back", async () => {
    const calls: string[] = [];
    let fail!: () => void;
    const { player, audio, errors, music } = makePlayer({ speak: async (text) => {
      calls.push(text);
      if (calls.length === 2) await new Promise<void>((_, reject) => (fail = () => reject(new Error("late"))));
      return text;
    } });
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Next.\n\nMiddle.\n\nLast."), { queue: true });
    await tick();
    player.skip(1);
    player.skip(-1);
    fail();
    await tick();
    expect(calls).toEqual(["First.", "Next.", "Next.", "Middle.", "Last."]);
    expect(audio.played).toEqual(["url:First.", "url:Next."]);
    expect(errors).toEqual([]);
    expect(music).toEqual([true]);
  });

  it("retries a failed prefetch only on demand", async () => {
    let attempts = 0;
    const { player, audio, errors } = makePlayer({ fail: (text) => text === "Next." && ++attempts === 1 });
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Next."), { queue: true });
    await tick();
    player.skip(-1);
    await tick();
    expect(attempts).toBe(1);
    expect(errors).toEqual([]);
    player.skip(1);
    await tick();
    expect(attempts).toBe(2);
    expect(audio.src).toBe("url:Next.");
  });

  it.each(["stop", "skip"])("doesn't retry a pending prefetch that fails after promotion and %s", async (action) => {
    let fail!: () => void;
    const speak = vi.fn(async (text: string) => {
      if (text === "Next.") await new Promise<void>((_, reject) => (fail = () => reject(new Error("late"))));
      return text;
    });
    const { player, audio, errors, released } = makePlayer({ speak });
    player.read(reply(1, "First."), { queue: true });
    player.read(reply(2, "Next.\n\nLast."), { queue: true });
    await tick();
    player.skip(1);
    if (action === "stop") player.stop();
    else player.skip(1);
    fail();
    await tick();
    expect(speak.mock.calls.filter(([text]) => text === "Next.")).toHaveLength(1);
    expect(audio.played).toEqual(action === "stop" ? ["url:First."] : ["url:First.", "url:Last."]);
    expect(released).toEqual(["url:First."]);
    expect(errors).toEqual([]);
  });

  it("queues auto-read's replies behind the one being read, once each", async () => {
    vi.useFakeTimers();
    const { player, audio } = makePlayer();
    player.read(reply(1, "First."));
    await vi.advanceTimersByTimeAsync(1);
    player.read(reply(2, "Second."), { queue: true });
    player.read(reply(2, "Second."), { queue: true });
    player.read(reply(1, "First."), { queue: true });
    expect(player.getState().queued.map((r) => r.seq)).toEqual([2]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(749);
    expect(player.getState().reading?.seq).toBe(1);
    expect(audio.played).toEqual(["silence", "url:First."]);
    await vi.advanceTimersByTimeAsync(1);
    expect(player.getState().reading?.seq).toBe(2);
    expect(audio.src).toBe("url:Second.");
  });

  async function inGap() {
    vi.useFakeTimers();
    const setup = makePlayer();
    const { player, audio } = setup;
    player.read(reply(1, "First."), { queue: true });
    player.read({ ...reply(2, "Second."), threadId: "u" }, { queue: true });
    player.read(reply(3, "Third."), { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(100);
    return setup;
  }

  it("cancels the gap and restores music on stop", async () => {
    const { player, audio, music } = await inGap();
    player.stop();
    expect(music).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.played).toEqual(["url:First."]);
    expect(player.getState().queued).toEqual([]);
  });

  it("skips immediately during a gap without advancing twice", async () => {
    const { player, audio, music } = await inGap();
    player.skip(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe("url:Second.");
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.played).toEqual(["url:First.", "url:Second."]);
    expect(music).toEqual([true]);
  });

  it("leaves a manual reading in another thread alone when the old gap expires", async () => {
    const { player, audio, music } = await inGap();
    player.read({ ...reply(4, "Replacement."), threadId: "v" });
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe("url:Replacement.");
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.played).toEqual(["url:First.", "url:Replacement."]);
    expect(player.getState().queued.map((r) => r.seq)).toEqual([2, 3]);
    expect(music).toEqual([true]);
  });

  it("uses the remaining queue after a thread disappears during the gap", async () => {
    const { player, audio } = await inGap();
    player.keepOnly(new Set(["t"]));
    await vi.advanceTimersByTimeAsync(650);
    expect(audio.played).toEqual(["url:First.", "url:Third."]);
  });

  it("restores music if the last queued thread disappears during a paused gap", async () => {
    vi.useFakeTimers();
    const { player, audio, music } = makePlayer();
    player.read(reply(1, "First."), { queue: true });
    player.read({ ...reply(2, "Second."), threadId: "u" }, { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(100);
    player.togglePause();
    player.keepOnly(new Set(["t"]));
    expect(player.getState().reading).toBeNull();
    expect(music).toEqual([true, false]);
  });

  it("keeps playback paused when the finished thread disappears during a gap", async () => {
    const { player, audio, music } = await inGap();
    player.togglePause();
    player.keepOnly(new Set(["u"]));
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.getState()).toMatchObject({ reading: { seq: 2 }, paused: true });
    expect(audio.played).toEqual(["url:First."]);
    player.togglePause();
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.played).toEqual(["url:First.", "url:Second."]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(music).toEqual([true, false]);
  });

  it("removes a manually selected reply from the waiting queue during a gap", async () => {
    const { player, audio, music } = await inGap();
    player.read({ ...reply(2, "Second."), threadId: "u" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.getState().queued.map((r) => r.seq)).toEqual([3]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(750);
    expect(audio.played).toEqual(["url:First.", "url:Second.", "url:Third."]);
    audio.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(music).toEqual([true, false]);
  });

  it("holds a paused gap until Play and then advances immediately", async () => {
    const { player, audio } = await inGap();
    player.togglePause();
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.played).toEqual(["url:First."]);
    player.togglePause();
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.played).toEqual(["url:First.", "url:Second."]);
  });

  it("plays Markdown continuously within a paragraph, then waits 300 ms between paragraphs and 750 ms between replies", async () => {
    vi.useFakeTimers();
    const { player, audio, music } = makePlayer();
    player.read(reply(1, "**Fix\nready**. Again.\n\n*Again.*"), { queue: true });
    player.read(reply(2, "**[PR #42](https://github.com/org/repo/pull/42)** merged."), { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.played).toEqual(["url:Fix ready.", "url:Again."]);

    audio.finish();
    await vi.advanceTimersByTimeAsync(299);
    expect(player.getState().index).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.played).toEqual(["url:Fix ready.", "url:Again.", "url:Again."]);

    audio.finish();
    await vi.advanceTimersByTimeAsync(749);
    expect(audio.played).toHaveLength(3);
    expect(music).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.src).toBe("url:pull request 42 merged.");
    audio.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(player.getState().reading).toBeNull();
    expect(music).toEqual([true, false]);
  });

  it("cancels a Markdown paragraph pause and the queued reply on manual stop", async () => {
    vi.useFakeTimers();
    const { player, audio, music } = makePlayer();
    player.read(reply(1, "## Summary\n\n- **First** step"), { queue: true });
    player.read(reply(2, "[Next](https://example.com)"), { queue: true });
    await vi.advanceTimersByTimeAsync(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(150);
    expect(music).toEqual([true]);
    player.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(audio.played).toEqual(["url:Summary."]);
    expect(player.getState()).toMatchObject({ reading: null, queued: [] });
    expect(music).toEqual([true, false]);
  });

  it("reads a queued reply at once when nothing's being read", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(3, "Hello."), { queue: true });
    await tick();
    expect(audio.src).toBe("url:Hello.");
  });

  it("waits for Play when the page isn't allowed to play without a tap", async () => {
    const { player, audio, music } = makePlayer();
    audio.blocked = true;
    player.read(reply(3, "Hello."), { queue: true });
    await tick();
    expect(player.getState()).toMatchObject({ paused: true, loading: false });
    expect(music).toEqual([true, false]);
    audio.blocked = false;
    player.togglePause();
    await tick();
    expect(audio.played).toContain("url:Hello.");
    expect(music).toEqual([true, false, true]);
  });

  it("plays silence on a tap first, to be allowed to play later", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, "Hi."));
    expect(audio.played[0]).toBe("silence");
    await tick();
    expect(audio.played).toEqual(["silence", "url:Hi."]);
  });

  it("replaces what's being read, and lets go of its pieces", async () => {
    const { player, spoken, released } = makePlayer();
    player.read(reply(1, long));
    await tick();
    const first = player.getState().reading!.id;
    player.read(reply(2, "Other."));
    await tick();
    expect(player.getState().reading?.seq).toBe(2);
    expect(spoken.at(-1)).toEqual({ text: "Other.", reading: expect.not.stringMatching(first) });
    expect(released.length).toBe(3);
  });

  it("reports a piece that couldn't be spoken, and stops", async () => {
    const { player, errors, music } = makePlayer({ fail: () => true });
    player.read(reply(1, "Hi."));
    await tick();
    expect(errors).toHaveLength(1);
    expect(player.getState().reading).toBeNull();
    expect(music).toEqual([true, false]);
  });

  it("ignores a failure for a reading that was stopped meanwhile", async () => {
    let fail!: (err: Error) => void;
    // The first piece hangs, then fails after the reading's stopped.
    const { player, errors, music } = makePlayer({ speak: () => new Promise((_, reject) => (fail = reject)) });
    player.read(reply(1, "Hi."));
    player.stop();
    fail(new Error("late"));
    await tick();
    expect(errors).toEqual([]);
    expect(music).toEqual([true, false]);
  });

  it("applies the speed to what's playing, and keeps it", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, long));
    await tick();
    player.setPrefs({ rate: 1.5 });
    expect(audio.playbackRate).toBe(1.5);
    player.skip(1);
    await tick();
    expect(audio.playbackRate).toBe(1.5);
  });

  it("doesn't play a piece that arrives while paused", async () => {
    let resolve!: (v: string) => void;
    const { player, audio } = makePlayer({ speak: () => new Promise((r) => (resolve = r)) });
    player.read(reply(1, "Hi."));
    player.togglePause();
    resolve("Hi.");
    await tick();
    expect(audio.src).toBe("url:Hi.");
    expect(audio.played).toEqual(["silence"]);
    player.togglePause();
    await tick();
    expect(audio.played).toEqual(["silence", "url:Hi."]);
  });

  it("keeps the lock screen's state in step with every pause and play, and answers its controls", async () => {
    const handlers = new Map<string, () => void>();
    const session = { playbackState: "none", metadata: null, setActionHandler: (action: string, h: () => void) => handlers.set(action, h) } as unknown as MediaSession;
    const { player, audio } = makePlayer({ mediaSession: session });
    player.read(reply(1, long));
    await tick();
    expect(session.playbackState).toBe("playing");
    player.togglePause();
    expect(session.playbackState).toBe("paused");
    handlers.get("play")!();
    await tick();
    expect(session.playbackState).toBe("playing");
    audio.pause(); // A call takes the audio.
    await tick();
    expect(session.playbackState).toBe("paused");
    handlers.get("play")!();
    await tick();
    expect([session.playbackState, audio.paused]).toEqual(["playing", false]);
    handlers.get("pause")!();
    expect([session.playbackState, audio.paused]).toEqual(["paused", true]);
    handlers.get("play")!();
    handlers.get("nexttrack")!();
    await tick();
    expect(player.getState().index).toBe(1);
    handlers.get("previoustrack")!();
    await tick();
    expect(player.getState().index).toBe(0);
    handlers.get("stop")!();
    expect([session.playbackState, player.getState().reading]).toEqual(["none", null]);
  });

  it("names each reading after its page, so the Mac only replaces this page's", async () => {
    const { player, spoken } = makePlayer({ page: "phone" });
    player.read(reply(1, "Hi."));
    await tick();
    expect(spoken[0]!.reading).toMatch(/^phone\//);
  });

  it("stops reading a thread that's gone, and drops its replies waiting", async () => {
    const { player, audio } = makePlayer();
    player.read(reply(1, "First."));
    player.read({ ...reply(2, "Other thread."), threadId: "u" }, { queue: true });
    player.read(reply(3, "Third."), { queue: true });
    await tick();
    player.keepOnly(new Set(["u"]));
    await tick();
    expect(player.getState().reading?.threadId).toBe("u");
    expect(player.getState().queued).toEqual([]);
    expect(audio.src).toBe("url:Other thread.");
    player.keepOnly(new Set());
    expect(player.getState().reading).toBeNull();
    // The voice sample is no thread's, and stays.
    player.read({ ...reply(-1, "Sample."), threadId: "" });
    player.keepOnly(new Set());
    expect(player.getState().reading?.threadId).toBe("");
  });
});

it("redacts lock-screen text independently of speech and cancels only automatic playback on focus", async () => {
  const session = { setActionHandler: () => {} } as unknown as MediaSession;
  vi.stubGlobal("MediaMetadata", class { constructor(data: object) { Object.assign(this, data); } });
  const { player } = makePlayer({ mediaSession: session });
  try {
    player.setPreviews(true);
    player.read(reply(1, "Manual."));
    player.read(reply(2, "Automatic."), { queue: true });
    await tick();
    expect(session.metadata).toMatchObject({ title: "Manual." });
    player.setPreviews(false);
    expect(session.metadata).toEqual({ title: "Nimis" });
    player.keepOnly(new Set(["t"]), new Set());
    expect(player.getState().reading?.seq).toBe(1);
    expect(player.getState().queued).toEqual([]);
    player.stop();
    player.read(reply(3, "Automatic."), { queue: true });
    player.keepOnly(new Set(["t"]), new Set());
    expect(player.getState().reading).toBeNull();
  } finally {
    player.stop();
    vi.unstubAllGlobals();
  }
});
