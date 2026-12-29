import { AudioLines, LoaderCircle, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { encodePcm16 } from "@shared/pcm";
import { type ConversationStatus, VoiceConversation } from "@shared/voiceConversation";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { SILENCE } from "./audio";
import { BrowserMicrophone, BrowserSpeaker, conversationReadings, conversationThread, followThread, setConversationThread, subscribeConversationThread } from "./conversation";
import { showError } from "./errors";
import { player } from "./ReadAloud";
import { isPlainEscape } from "./stopShortcut";
import { holdsKeys, OVERLAY } from "./typeToFocus";
import { useSpeechState } from "./VoiceInput";
import { speechProgressText } from "./voice";

/** Each page's own readings for its conversations, apart from its Read aloud player's (see NimisApi.readAloud). */
const nextReadings = conversationReadings(`conversation-${Math.random().toString(36).slice(2)}`);

/** The conversation's own colour: the button while it's on, and the pill while it speaks. */
const ACTIVE = "bg-info/15 text-info hover:bg-info/25 hover:text-info";

/** How the pill shows each status: what it says, its colours, and whether it spins (waiting on something) rather than show the level. */
const STATUS: Record<Exclude<ConversationStatus, "off">, { label: string; className: string; spinner?: true }> = {
  starting: { label: "Starting…", className: "bg-muted text-muted-foreground", spinner: true },
  listening: { label: "Listening", className: "bg-muted text-muted-foreground" },
  hearing: { label: "Hearing you", className: "bg-success/15 text-success" },
  transcribing: { label: "Transcribing", className: "bg-muted text-muted-foreground", spinner: true },
  thinking: { label: "Thinking", className: "bg-muted text-muted-foreground", spinner: true },
  waiting: { label: "Needs you", className: "bg-warning/15 text-warning" },
  speaking: { label: "Speaking", className: ACTIVE },
};

/** Whether this page is in a conversation with `threadId`. */
export function useInConversation(threadId: string): boolean {
  return useSyncExternalStore(subscribeConversationThread, () => conversationThread() === threadId);
}

/**
 * Talking with the assistant, hands-free: the composer's conversation button, and while it's on, what
 * it's doing (listening, hearing you, thinking, speaking) with the microphone's level. What's said is
 * transcribed on this machine and sent as it's said; replies are spoken as they're written (when Read
 * aloud is on), and talking over one stops it. A tap on "Speaking" (or Escape) stops speaking; the
 * button (or Escape when it isn't speaking) ends the conversation. Leaving the thread ends it too.
 */
export function VoiceConversationControl({
  threadId,
  busy,
  waiting,
  readAloud,
  disabled,
  held = false,
}: {
  threadId: string;
  busy: boolean;
  /** Whether the thread is waiting on the user: an approval or a question. */
  waiting: boolean;
  /** Whether Read aloud is on in Settings: replies are spoken only then. */
  readAloud: boolean;
  disabled?: boolean;
  /** Nothing can be sent to the thread now, so what's said would be lost. */
  held?: boolean;
}) {
  const [silent, setSilent] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [status, setStatus] = useState<ConversationStatus>("off");
  const conversation = useRef<VoiceConversation | null>(null);
  const meterEl = useRef<HTMLSpanElement>(null);
  const speech = useSpeechState();
  const button = useRef<HTMLButtonElement>(null);

  const end = () => conversation.current?.stop();

  const start = () => {
    if (conversation.current) return;
    setSilent(false);
    const microphone = new BrowserMicrophone();
    const speaker = new BrowserSpeaker(SILENCE, () => player.getState().prefs.rate);
    // Here, in the tap, before anything's awaited: a phone only starts audio from one.
    microphone.prime();
    speaker.prime();
    // The Read aloud player keeps quiet meanwhile, and leaves this thread's replies to the conversation.
    player.stop();
    const releasePlayer = player.interruptForRecording();
    const readingId = nextReadings();
    let off = () => {};
    let frame = 0;
    const c: VoiceConversation = new VoiceConversation({
      briefFirst: player.getState().prefs.briefFirst,
      onMore: setHasMore,
      input: microphone,
      output: speaker,
      service: {
        prepare: () => window.nimis.prepareSpeech(),
        brief: (seq) => window.nimis.spokenBrief(threadId, seq),
        transcribe: (pcm) => window.nimis.transcribe(encodePcm16(pcm), { threadId }),
        send: (text) => window.nimis.sendMessage(threadId, text),
        speak: (text: string, reading: string) => window.nimis.readAloud(text, player.getState().prefs.voice, readingId(reading)),
      },
      // Linked PRs said by title, as Read aloud says them.
      speechContext: () => player.speechContext(threadId),
      onStatus: (s) => {
        if (conversation.current === c) setStatus(s);
        if (s !== "off") return;
        if (conversation.current === c) conversation.current = null;
        off();
        cancelAnimationFrame(frame);
        releasePlayer();
        setConversationThread(null);
      },
      onError: (err) => showError(err),
    });
    c.setSpeech(readAloud);
    conversation.current = c;
    c.setBusy(busy, waiting);
    // Kept off the React tree: the conversation outlives renders, and only ends when it's stopped.
    off = window.nimis.onEvent((e) => followThread(c, threadId, e));
    const meter = () => {
      meterEl.current?.style.setProperty("--level", c.level.toFixed(2));
      frame = requestAnimationFrame(meter);
    };
    meter();
    setConversationThread(threadId);
    if (!readAloud) toast("Read aloud is off in Settings. Replies will appear as text.", { position: "top-center" });
    else void window.nimis.prepareReadAloud().catch(() => {});
    void c.start();
  };

  useEffect(() => conversation.current?.setSpeech(readAloud && !silent), [readAloud, silent]);
  useEffect(() => conversation.current?.setBusy(busy, waiting), [busy, waiting]);

  useEffect(() => {
    if (!held || !conversation.current) return;
    end();
    toast("The conversation ended, as nothing can be sent to this thread right now.", { position: "top-center" });
  }, [held]);

  // Leaving the thread (or the composer) ends the conversation.
  useEffect(() => end, [threadId]);

  // Escape stops speaking, or ends the conversation when it isn't speaking. Caught first (capture), and
  // marked handled, so it doesn't also arm Escape's "stop this turn" (stopShortcut.ts). Left alone while
  // a menu, list or dialog is open, or in another field that takes keys (renaming, search): theirs.
  const active = status !== "off";
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isPlainEscape(e)) return;
      const target = e.target instanceof Element ? e.target : null;
      const composer = button.current?.closest("form");
      if (document.querySelector(OVERLAY) || (holdsKeys(target) && !(target && composer?.contains(target)))) return;
      const c = conversation.current;
      if (!c) return;
      e.preventDefault();
      if (c.status === "speaking") c.interrupt();
      else end();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active]);

  const progress = status === "starting" ? speechProgressText(speech) : null;
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {active && readAloud && (
        <PromptInputButton aria-label="Mute hands-free replies" aria-pressed={silent}
          title={silent ? "Unmute hands-free replies" : "Mute hands-free replies"} onClick={() => setSilent(!silent)}>
          {silent ? <VolumeX /> : <Volume2 />}
        </PromptInputButton>
      )}
      {hasMore && readAloud && !silent && (status === "listening" || status === "waiting" || status === "thinking") && (
        <Button type="button" variant="outline" size="xs" onClick={() => conversation.current?.more()}>Hear more</Button>
      )}
      {active && (
        <Tooltip>
          <TooltipTrigger asChild>
            {/* Only a button while speaking, to stop it; otherwise it says what's going on. */}
            <Button
              variant="ghost"
              size="sm"
              className={cn("h-7 min-w-0 shrink gap-1.5 rounded-full px-2.5 text-xs font-normal disabled:opacity-100", STATUS[status].className)}
              aria-live="polite"
              disabled={status !== "speaking"}
              onClick={() => conversation.current?.interrupt()}
            >
              {STATUS[status].spinner ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : (
                // Grows with how loud the microphone is.
                <span
                  ref={meterEl}
                  aria-hidden
                  className="size-2 shrink-0 rounded-full bg-current transition-transform duration-75"
                  style={{ transform: "scale(calc(0.6 + var(--level, 0) * 1.2))" }}
                />
              )}
              <span className="truncate" title={progress ?? undefined}>{progress ?? STATUS[status].label}</span>
              {status === "speaking" && <X className="size-3" />}
            </Button>
          </TooltipTrigger>
          {status === "speaking" && <TooltipContent>Stop speaking (Esc)</TooltipContent>}
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <PromptInputButton
            ref={button}
            className={cn("rounded-full", active ? ACTIVE : "text-muted-foreground")}
            aria-label={active ? "End conversation" : "Talk with the assistant"}
            aria-pressed={active}
            disabled={!active && (disabled || held)}
            onClick={() => (active ? end() : start())}
          >
            <AudioLines />
          </PromptInputButton>
        </TooltipTrigger>
        <TooltipContent>{active ? "End conversation (Esc when it isn't speaking)" : "Talk with the assistant, hands-free"}</TooltipContent>
      </Tooltip>
    </div>
  );
}
