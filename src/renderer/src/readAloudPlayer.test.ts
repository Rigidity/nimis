import { afterEach, describe, expect, it, vi } from "vitest";
import { browserReadingMusic, type PlayerAudio, type PlayerDeps, ReadAloudPlayer } from "./readAloudPlayer";

/** An audio element: events arrive a task later, as a browser's do. `blocked` refuses to play, as a phone does without a tap. */
class FakeAudio implements PlayerAudio {
  src = "";
  playbackRate = 1;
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

function makePlayer(options: { setReadingMusic?: PlayerDeps["setReadingMusic"]; fail?: (text: string) => boolean; speak?: () => Promise<string>; page?: string; mediaSession?: MediaSession } = {}) {
  const audio = new FakeAudio();
  const spoken: { text: string; reading: string }[] = [];
  const errors: unknown[] = [];
  const released: string[] = [];
  const music: boolean[] = [];
  const player = new ReadAloudPlayer({
    setReadingMusic: options.setReadingMusic ?? (async (active) => { music.push(active); }),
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
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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
