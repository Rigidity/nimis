import { LoaderCircle, Pause, Play, SkipBack, SkipForward, Square, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { READ_ALOUD_VOICES, type ReadAloudState, type ReadAloudVoice } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { showError } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { type PlayerState, ReadAloudPlayer } from "./readAloudPlayer";
import { READ_ALOUD_RATES, rateLabel, type TurnReply } from "./readAloudView";

/** The page's player, playing through an audio element and speaking through window.nimis. */
export const player = new ReadAloudPlayer({
  speak: (text, voice, reading) => window.nimis.readAloud(text, voice, reading),
  createAudio: () => {
    const audio = new Audio();
    audio.preload = "auto";
    return audio;
  },
  silence: silentWav(),
  audioUrl: (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  },
  releaseUrl: (url) => URL.revokeObjectURL(url),
  storage: globalThis.localStorage,
  mediaSession: "mediaSession" in navigator ? navigator.mediaSession : undefined,
  onError: showError,
});

/** A tenth of a second of silence as a WAV file's data: address: 8 kHz mono 16-bit, all zeros. */
function silentWav(): string {
  const samples = 800;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8_000, true);
  view.setUint32(28, 16_000, true); // bytes per second
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return `data:audio/wav;base64,${btoa(String.fromCharCode(...new Uint8Array(view.buffer)))}`;
}

export function usePlayer(): PlayerState {
  return useSyncExternalStore(player.subscribe, player.getState);
}

/** Where Read aloud's model is, kept up to date. */
export function useReadAloudState(): ReadAloudState {
  const [state, setState] = useState<ReadAloudState>({ status: "idle" });
  useEffect(() => {
    // Bumped by each read and each event: an event is newer than whatever an earlier read returns.
    let version = 0;
    const load = () => {
      const mine = ++version;
      void window.nimis.readAloudState().then((s) => mine === version && setState(s), () => {});
    };
    const off = window.nimis.onEvent((e) => {
      if (e.type === "read-aloud-updated") {
        version++;
        setState(e.state);
      }
      // Events may have been missed while a paired device was disconnected.
      if (e.type === "resync") load();
    });
    load();
    return off;
  }, []);
  return state;
}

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
  const state = usePlayer();
  const current = state.reading?.threadId === threadId && state.reading.seq === reply.seq;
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

/**
 * Reads each reply that ends a turn in the open thread as it arrives, when this device has auto-read
 * on. Replies already there when the thread opens aren't read; one arriving mid-reading waits its turn.
 */
export function useAutoRead(threadId: string, title: string, replies: TurnReply[], enabled: boolean): void {
  const seen = useRef<{ threadId: string; seqs: Set<number> } | null>(null);
  const titleRef = useRef(title);
  titleRef.current = title;
  useEffect(() => {
    if (!enabled) {
      seen.current = null;
      return;
    }
    const before = seen.current;
    seen.current = { threadId, seqs: new Set(replies.map((r) => r.seq)) };
    if (before?.threadId !== threadId || !player.getState().prefs.autoRead) return;
    for (const reply of replies) {
      if (reply.ok && !before.seqs.has(reply.seq)) player.read({ threadId, seq: reply.seq, title: titleRef.current, text: reply.text }, { queue: true });
    }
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
  const elsewhere = reading.threadId !== threadId;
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
          options={READ_ALOUD_RATES.map((r) => ({ value: String(r), label: rateLabel(r) }))}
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

const SAMPLE = "Hi, I'm the voice nimis reads replies with. I finished the change, and all the tests pass.";

/** Settings' rows for this device's Read aloud choices: the voice, and auto-read. They apply at once. */
export function ReadAloudDeviceSettings() {
  const { prefs, reading } = usePlayer();
  const sampling = reading?.threadId === "" && reading.seq === -1;
  return (
    <>
      <SettingRow id="read-aloud-voice" title="Voice" description="On this device. Each device you use nimis on picks its own.">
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
            onClick={() => (sampling ? player.stop() : player.read({ threadId: "", seq: -1, title: "Voice sample", text: SAMPLE }))}
          >
            {sampling ? <Square /> : <Play />}
            {sampling ? "Stop" : "Try it"}
          </Button>
        </div>
      </SettingRow>
      <SettingRow
        id="read-aloud-auto"
        title="Read new replies aloud"
        description="On this device: each reply that ends a turn in the open thread is read as it arrives."
        details="A phone keeps playing with its screen locked, but a page in the background can't hear about new replies, so keep nimis open on the thread to have them read."
        compact
      >
        <Checkbox
          id="read-aloud-auto"
          checked={prefs.autoRead}
          onCheckedChange={(v) => {
            // A tap: lets the page play the next reply without one, as a phone requires.
            if (v === true) player.unlock();
            player.setPrefs({ autoRead: v === true });
          }}
        />
      </SettingRow>
    </>
  );
}
