import { autoReadAllowed } from "@shared/attention";
import { LoaderCircle, Pause, Play, SkipBack, SkipForward, Square, Volume2, VolumeX, X } from "lucide-react";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { type BackendEvent, type NimisApi, READ_ALOUD_VOICES, type ReadAloudState, type ReadAloudVoice, type Settings, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { SILENCE, wavUrl } from "./audio";
import { conversationThread } from "./conversation";
import { showError } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { browserReadingMusic, type PlayerState, ReadAloudPlayer } from "./readAloudPlayer";
import { useModelState } from "./modelState";
import { PREFS_KEY, READ_ALOUD_RATES, repliesToRead, type SeenReplies, type TurnReply } from "./readAloudView";

/** The page's player, playing through an audio element and speaking through window.nimis. */
export const player = new ReadAloudPlayer({
  // Not crypto.randomUUID(): a phone on the Mac's Tailscale address over plain HTTP isn't a secure context, which it needs.
  page: Math.random().toString(36).slice(2),
  speak: (text, voice, reading) => window.nimis.readAloud(text, voice, reading),
  createAudio: () => {
    const audio = new Audio();
    audio.preload = "auto";
    return audio;
  },
  silence: SILENCE,
  audioUrl: wavUrl,
  releaseUrl: (url) => URL.revokeObjectURL(url),
  storage: globalThis.localStorage,
  mediaSession: "mediaSession" in navigator ? navigator.mediaSession : undefined,
  setReadingMusic: globalThis.window?.setReadingMusic ?? browserReadingMusic((navigator as Navigator & { audioSession?: { type: string } }).audioSession),
  onError: showError,
});

globalThis.window?.addEventListener("pagehide", () => player.stop());
globalThis.window?.addEventListener("storage", event => {
  if (event.key === PREFS_KEY || event.key === null) player.refreshPrefs();
});

export function usePlayer(): PlayerState {
  return useSyncExternalStore(player.subscribe, player.getState);
}

// Each page with auto-read on refreshes the same ten-minute idle timer. A closed, suspended
// or disconnected page can't pin Kokoro forever, and no page needs to know about the others.
export function keepReadAloudWarm(api: Pick<NimisApi, "prepareReadAloud" | "onEvent">, page: EventTarget): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const prepare = (renew: boolean) => {
    // Best effort: the connection may be down or Settings may have just turned reading off.
    // Model failures are shown in Settings, and reading will try again.
    void api.prepareReadAloud(renew).catch(() => {});
  };
  const start = () => {
    if (timer !== undefined) return;
    prepare(false);
    timer = setInterval(() => prepare(true), 3 * 60_000);
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const off = api.onEvent((event) => {
    // React can batch an off/on pair into a single render with the same final value.
    if (timer !== undefined && (event.type === "resync" || (event.type === "read-aloud-enabled" && event.enabled))) prepare(true);
  });
  start();
  page.addEventListener("pagehide", stop);
  page.addEventListener("pageshow", start);
  return () => {
    stop();
    off();
    page.removeEventListener("pagehide", stop);
    page.removeEventListener("pageshow", start);
  };
}

const autoReadEnabled = () => player.getState().prefs.autoRead;

/**
 * For the app's root, whatever's on screen: stops reading threads that are gone (deleted, or their
 * project removed) and drops their replies waiting, and stops reading altogether once Read aloud is
 * turned off in Settings.
 */
export function useReadAloudCleanup(threads: readonly Thread[], settings: Settings | null): void {
  useEffect(() => {
    player.setPreviews(settings?.alertPreview === true);
    player.keepOnly(new Set(threads.map(t => t.id)), new Set(threads.filter(t => autoReadAllowed(settings, t)).map(t => t.id)));
    // Replies name PRs by number; the threads' links know their titles.
    player.setThreads(threads);
  }, [threads, settings]);
  const autoRead = useSyncExternalStore(player.subscribe, autoReadEnabled);
  const warm = settings?.readAloud === true && autoRead;
  useEffect(() => {
    if (warm) return keepReadAloudWarm(window.nimis, window);
  }, [warm]);
  const off = settings?.readAloud === false;
  useEffect(() => {
    if (off) player.stop();
  }, [off]);
}

/** Where Read aloud's model is, kept up to date. */
export function useReadAloudState(): ReadAloudState {
  return useModelState(readModelState, modelFromEvent, IDLE);
}

const IDLE: ReadAloudState = { status: "idle" };
const readModelState = () => window.nimis.readAloudState();
const modelFromEvent = (e: BackendEvent) => (e.type === "read-aloud-updated" ? e.state : undefined);

/** What the model is doing, while that's what a reading waits on. */
function modelProgressText(state: ReadAloudState): string | null {
  if (state.status === "downloading") {
    const percent = state.total ? Math.floor((state.loaded / state.total) * 100) : 0;
    return `Downloading the voice model, ${percent}% of ${Math.round(state.total / 1_000_000)} MB…`;
  }
  if (state.status === "loading") return "Loading the voice model…";
  return null;
}

/**
 * Reads a reply aloud, or stops it if it's the one being read. Shown on hover at a desktop, always
 * on a touch screen, and always while it's being read.
 */
export function ReadAloudButton({ threadId, title, reply }: { threadId: string; title: string; reply: TurnReply }) {
  const current = useIsReading(threadId, reply.seq);
  return (
    <Button
      variant="ghost"
      size="xs"
      className={cn(
        "text-muted-foreground",
        !current && "opacity-0 transition-opacity group-hover/reply:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
      )}
      title={current ? "Stop reading" : "Read this reply aloud"}
      onClick={() => (current ? player.stop() : player.read({ threadId, seq: reply.seq, title, text: reply.text }))}
    >
      {current ? <Square /> : <Volume2 />}
      {current ? "Stop" : "Read aloud"}
    </Button>
  );
}

/** Whether the reply at `seq` in `threadId` is being read. Re-renders only when that changes, not on every step of the reading. */
function useIsReading(threadId: string, seq: number): boolean {
  return useSyncExternalStore(player.subscribe, useCallback(() => player.isReading(threadId, seq), [threadId, seq]));
}

/**
 * Reads each reply that ends a turn in the open thread as it arrives, when this device has auto-read
 * on. Replies already there when the thread opens aren't read; one arriving mid-reading waits its turn.
 */
export function useAutoRead(threadId: string, title: string, replies: TurnReply[], enabled: boolean): void {
  const seen = useRef<SeenReplies>(null);
  const titleRef = useRef(title);
  titleRef.current = title;
  useEffect(() => {
    if (!enabled) {
      seen.current = null;
      return;
    }
    const before = seen.current;
    seen.current = { threadId, seqs: new Set(replies.map((r) => r.seq)) };
    // A conversation with the thread speaks its replies itself.
    if (!player.getState().prefs.autoRead || conversationThread() === threadId) return;
    for (const reply of repliesToRead(before, threadId, replies)) player.read({ threadId, seq: reply.seq, title: titleRef.current, text: reply.text }, { queue: true });
  }, [threadId, replies, enabled]);
}

/**
 * The player, above the composer while a reply is being read: what's being said, back, pause, on,
 * the speed, and stop. `onOpenThread` opens the thread being read, when it isn't the one on screen.
 */
export function ReadAloudBar({ threadId, onOpenThread }: { threadId: string; onOpenThread: (threadId: string) => void }) {
  const state = usePlayer();
  const model = useReadAloudState();
  const { reading, index, loading, paused, queued, prefs } = state;
  if (!reading) return null;
  const waiting = loading ? modelProgressText(model) : null;
  // The voice sample in Settings is no thread's.
  const elsewhere = reading.threadId !== threadId && reading.threadId !== SAMPLE.threadId;
  return (
    <div className="mb-2 rounded-xl border bg-muted/40 p-1.5 shadow-sm" aria-label="Read aloud">
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" title="Back a sentence or two" aria-label="Back" onClick={() => player.skip(-1)}>
          <SkipBack />
        </Button>
        <Button variant="ghost" size="icon-sm" title={paused ? "Play" : "Pause"} aria-label={paused ? "Play" : "Pause"} onClick={() => player.togglePause()}>
          {loading && !paused ? <LoaderCircle className="animate-spin" /> : paused ? <Play /> : <Pause />}
        </Button>
        <Button variant="ghost" size="icon-sm" title="On a sentence or two" aria-label="On" onClick={() => player.skip(1)}>
          <SkipForward />
        </Button>
        <div className="min-w-0 flex-1 px-1.5 text-xs">
          <p className={cn("line-clamp-2", waiting ? "text-muted-foreground" : "text-foreground")}>{waiting ?? reading.pieces[index]}</p>
          <p className="truncate text-muted-foreground tabular-nums">
            {index + 1} of {reading.pieces.length}
            {queued.length > 0 && ` · ${queued.length} more waiting`}
            {elsewhere && (
              <>
                {" · "}
                <button type="button" className="underline-offset-2 hover:underline" onClick={() => onOpenThread(reading.threadId)}>
                  {reading.title}
                </button>
              </>
            )}
          </p>
        </div>
        <OptionSelect
          pill
          label="Speed"
          options={READ_ALOUD_RATES.map((r) => ({ value: String(r), label: `${r}×` }))}
          value={String(prefs.rate)}
          onChange={(v) => player.setPrefs({ rate: Number(v) })}
        />
        <Button variant="ghost" size="icon-sm" title="Stop reading" aria-label="Stop reading" onClick={() => player.stop()}>
          <X />
        </Button>
      </div>
    </div>
  );
}

/** The voice sample Settings plays: a reading of no thread's. */
const SAMPLE = { threadId: "", seq: -1, title: "Voice sample", text: "Hi, I'm the voice Nimis reads replies with. I finished the change, and all the tests pass." };

/** Settings' rows for this device's Read aloud choices: the voice, and auto-read. They apply at once. */
export function ReadAloudDeviceSettings() {
  const { prefs } = usePlayer();
  const sampling = useIsReading(SAMPLE.threadId, SAMPLE.seq);
  return (
    <>
      <SettingRow id="read-aloud-voice" title="Voice" description="On this device. Each device you use Nimis on picks its own.">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <OptionSelect<ReadAloudVoice>
              id="read-aloud-voice"
              label="Voice"
              options={READ_ALOUD_VOICES.map((v) => ({ value: v.value, label: v.label }))}
              value={prefs.voice}
              onChange={(voice) => player.setPrefs({ voice })}
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => (sampling ? player.stop() : player.read(SAMPLE))}
          >
            {sampling ? <Square /> : <Play />}
            {sampling ? "Stop" : "Try it"}
          </Button>
        </div>
      </SettingRow>
      <SettingRow
        id="brief-first"
        title="Brief first in hands-free"
        description="Send longer hands-free replies to the utility model for a short spoken summary. This uses your model allowance. Say “more” or tap Hear more for the full reply."
        compact
      >
        <Checkbox id="brief-first" checked={prefs.briefFirst} onCheckedChange={(v) => player.setPrefs({ briefFirst: v === true })} />
      </SettingRow>
      <SettingRow
        id="read-aloud-auto"
        title="Read new replies aloud"
        description="On this device: each reply that ends a turn in the open thread is read as it arrives."
        details="A phone keeps playing with its screen locked, but a page in the background can't hear about new replies, so keep Nimis open on the thread to have them read."
        compact
      >
        <Checkbox
          id="read-aloud-auto"
          checked={prefs.autoRead}
          onCheckedChange={value => setAutoRead(value === true)}
        />
      </SettingRow>
    </>
  );
}

function setAutoRead(enabled: boolean) {
  if (enabled) player.unlock();
  player.setPrefs({ autoRead: enabled });
}

export function AutoReadButton() {
  const enabled = useSyncExternalStore(player.subscribe, autoReadEnabled);
  const label = "Read new replies aloud on this device";
  return (
    <Button type="button" size="icon-sm" variant="ghost" aria-label={label} aria-pressed={enabled}
      title={enabled ? "Stop and turn off automatic reading" : label}
      className={cn("rounded-full", enabled ? "bg-accent" : "text-muted-foreground")}
      onClick={() => setAutoRead(!enabled)}>
      {enabled ? <Volume2 /> : <VolumeX />}
    </Button>
  );
}
