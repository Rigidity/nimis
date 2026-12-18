import { toast } from "sonner";
import { windowThread } from "./threadWindows";
import { completedAssistant, hiddenPreview, includesApproval, recapPreview, replacedResult } from "@shared/attention";
import { useEffect, useRef, useState } from "react";
import { needsAttention, type BackendEvent, type Settings, type StoredEvent, type Thread } from "@shared/types";

// Sonner also fires onDismiss for programmatic withdrawal. Only an explicit
// dismissal of the current toast can acknowledge its outstanding alerts.
type Recap = Extract<BackendEvent, { type: "thread-attention" | "paired-attention" }>;
let visible: { event: Recap; detailed: boolean } | undefined;

export function withdrawPreview() {
  if (!visible) return;
  visible = undefined;
  toast.dismiss("attention-recap");
}

export function showCatchUp(event: BackendEvent, focused: boolean, preview: boolean) {
  if (visible?.detailed && (event.type === "events-disconnected" || event.type === "resync")) withdrawPreview();
  if (visible) {
    if (event.type === "approval-resolved" && !includesApproval(visible.event.members, event.threadId, event.id)) return;
    const gone = event.type === "thread-updated" && (event.thread.assistantDisabled || !needsAttention(event.thread) || replacedResult(visible.event.members, event.thread))
      ? event.thread.id : event.type === "approval-resolved" || event.type === "thread-deleted" || event.type === "paired-clear" ? event.threadId : undefined;
    if (gone && (visible.event.threadId === gone || visible.event.members?.some(m => m.threadId === gone))) withdrawPreview();
  }
  if (!focused || (event.type !== "thread-attention" && event.type !== "paired-attention") || !event.recap) return;
  const description = preview && event.type === "thread-attention" ? recapPreview(event.recap, event.members) : hiddenPreview;
  visible = { event, detailed: description !== hiddenPreview };
  toast("Nimis · Catch-up", {
    description, closeButton: true, duration: 10_000, id: "attention-recap",
    onAutoClose: () => { if (visible?.event === event) visible = undefined; },
    onDismiss: () => {
      if (visible?.event !== event) return;
      visible = undefined;
      for (const member of event.members ?? []) void window.nimis.dismissAlert(member.threadId, member.stamp).catch(() => {});
    },
  });
}

let audio: AudioContext | null = null;

/** A short, soft two-note chime, made on the spot so there's no sound file to ship. */
function playChime(): void {
  try {
    audio ??= new AudioContext();
    // A context made before the user did anything on the page starts suspended in a browser (not in Electron).
    if (audio.state === "suspended") void audio.resume();
    const start = audio.currentTime + 0.01;
    const notes = [
      { freq: 880, at: 0 }, // A5
      { freq: 1318.5, at: 0.11 }, // E6
    ];
    for (const { freq, at } of notes) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = start + at;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.14, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.6);
    }
  } catch {
    // No audio output (or no Web Audio): the highlight in the sidebar still shows.
  }
}

/** Whether nimis's window has the focus, so the user can see what's on screen. */
export function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return focused;
}

/**
 * Lets the user know when a thread needs them. Plays the chime when a thread starts needing them,
 * unless it's the thread they're looking at. The thread that's open while the window has the focus
 * counts as seen, so what it finished doesn't stay highlighted. (The Electron app also bounces the
 * Dock icon and shows a notification while nimis is in the background; see src/main/backendService.ts.)
 */
export function useAttentionAlerts(openThread: Thread | undefined, settings: Settings | null, focused: boolean, pairedId?: string): void {
  const latest = useRef({ openThreadId: openThread?.id ?? pairedId, settings });
  latest.current = { openThreadId: openThread?.id ?? pairedId, settings };

  useEffect(
    () =>
      window.nimis.onEvent((e) => {
        const { openThreadId, settings } = latest.current;
        const alert = e.type === "thread-attention" || e.type === "paired-attention";
        showCatchUp(e, alert && document.hasFocus(), settings?.alertPreview === true);
        if (!alert) return;
        // Asked now rather than from state: the focus may have changed since the last render.
        if (e.threadId === openThreadId && document.hasFocus()) return;
        // One chime for every window: the main window's, unless the thread is in front in a window of its own.
        if (windowThread || e.threadId === window.threadWindows?.current().focused) return;
        if (settings?.alertSound ?? true) playChime();
      }),
    [],
  );

  useEffect(() => {
    if (!settings?.alertPreview && visible?.detailed) withdrawPreview();
  }, [settings?.alertPreview]);

  // One waiting for an approval counts too: the desktop app takes its notification away (see withNotifications).
  const waiting = openThread && (openThread.attentionAt != null || openThread.status === "awaiting-approval");
  const seenId = focused ? pairedId ?? (waiting ? openThread.id : null) : null;
  useEffect(() => {
    if (seenId) void window.nimis.markThreadSeen(seenId).catch(() => {});
  }, [seenId, openThread?.attentionAt, openThread?.status]);
}

export function silentReplySequence(thread: Thread, ready: boolean, last?: StoredEvent) {
  return ready && completedAssistant(thread) && thread.attentionAt === null && last?.threadId === thread.id
    ? last.seq : undefined;
}
