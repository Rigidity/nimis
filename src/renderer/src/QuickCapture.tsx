import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { captureCommand, type CaptureDestination } from "@shared/captureDestination";
import { imageTypeFromHeader } from "@shared/imageType";
import { isShownImageType, MAX_IMAGE_BYTES, type InlineUpload } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { blobBase64 } from "./attachmentFiles";
import { captureDefaults, type CaptureSource } from "./captureDefaults";
import { transferCapture } from "./captureTransfer";
import { conversationThread } from "./conversation";
import { eventsConnected, viaHttp } from "./httpBridge";
import { isMac } from "./shortcuts";
import { VoiceInput } from "./VoiceInput";

const unreadableImage = "Couldn’t read this image. Remove it and choose a PNG, JPEG, GIF or WebP.";
const unavailable = "Destination unavailable. Choose an assistant and try again.";

export function QuickCapture({ voice, close }: { voice: boolean; close: () => void }) {
  const [choices, setChoices] = useState<CaptureDestination[]>([]);
  const [source, setSource] = useState<CaptureSource>(viaHttp() ? "mobileShare" : "shortcut");
  const [target, setTarget] = useState<CaptureDestination | null>(null);
  const [text, setText] = useState("");
  const [file, setFile] = useState<File>();
  const [error, setError] = useState("");
  const [registered, setRegistered] = useState(false);
  const [sending, setSending] = useState(false);
  const [recording, setRecording] = useState(false);
  const [loading, setLoading] = useState(true);
  const live = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const busy = sending || (recording && voice);
  const refreshChoices = useRef<() => void>(() => {});
  // Invalidate pending uploads synchronously, even if the same home returns
  // before React commits the next render or a preflight response arrives.
  const pinned = useRef<CaptureDestination | null>(null);
  function select(next: CaptureDestination | null) {
    pinned.current = next;
    setTarget(next);
  }
  const active = () => live.current && eventsConnected() && !!target && pinned.current === target;

  useEffect(() => { void window.captureRegistered?.().then(setRegistered, () => {}); }, []);

  useEffect(() => {
    live.current = true;
    let generation = 0;
    let initial = true;
    async function refresh() {
      const version = ++generation;
      const options = eventsConnected() ? await window.nimis.capture({ op: "choices" }).then(r => r.choices, () => undefined) : undefined;
      if (!live.current || version !== generation) return;
      setChoices(options ?? []);
      if (initial && options) {
        select(options.length ? captureDefaults(options[0].scopeId).preview(source, options) : null);
        initial = false;
      } else {
        const previous = pinned.current;
        if (previous) {
          const next = captureDefaults(previous.scopeId).preview(source, options ?? [], previous);
          if (!next || next.name !== previous.name) select(null);
        }
      }
      setLoading(false);
    }
    refreshChoices.current = refresh;
    void refresh();
    const unsubscribe = window.nimis.onEvent(event => {
      if (event.type === "events-disconnected" || event.type === "events-connected" || event.type === "resync" ||
          event.type === "projects-changed" || event.type === "usage-updated" || event.type === "settings-changed" || event.type === "thread-deleted" ||
          (event.type === "thread-updated" && event.thread.assistant)) void refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      live.current = false;
      generation++;
      window.removeEventListener("focus", refresh);
      unsubscribe();
    };
  }, [source]);

  // Losing the target unmounts the recorder, cancelling even a pending automatic stop.
  useEffect(() => { if (!voice || !target) setRecording(false); }, [voice, target]);

  function attach(files: FileList) {
    if (!files.length || busy) return;
    const image = files[0];
    if (files.length !== 1 || !image.size || !isShownImageType(image.type) || image.size > MAX_IMAGE_BYTES) {
      setFile(undefined);
      setError("Choose one PNG, JPEG, GIF or WebP image up to 3.75 MiB.");
      return;
    }
    setFile(image);
    setError("");
  }

  function invalidate(message = unavailable) {
    if (!live.current) return;
    setChoices([]);
    select(null);
    setError(message);
    refreshChoices.current();
  }

  async function send() {
    if (!target || busy) return;
    if (captureCommand(text)) {
      setError("Use the conversation menu for session commands. Edit the note to send it as text.");
      return;
    }
    setSending(true);
    setError("");
    try {
      let image: InlineUpload | undefined;
      if (file) {
        const data = await blobBase64(file).catch(() => "");
        const mediaType = imageTypeFromHeader(atob(data.slice(0, 16)));
        if (!mediaType) {
          setError(unreadableImage);
          return;
        }
        image = { kind: "upload", name: file.name, mediaType, data };
      }
      const result = await transferCapture(window.nimis, target, { op: "send", text, image }, active);
      if (!result.ok) return invalidate();
      toast.success("Capture sent");
      close();
    } catch {
      invalidate("Couldn’t confirm delivery. Check the conversation before trying again.");
    } finally {
      setSending(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !sending) close(); }}>
    <DialogContent onOpenAutoFocus={event => { event.preventDefault(); editor.current?.focus(); }}
      data-quick-capture="" aria-busy={busy} className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto">
      <DialogTitle>Quick capture</DialogTitle>
      <DialogDescription>
        {registered && (isMac ? "⌘⇧J · " : "Ctrl+Shift+J · ")}
        {source === "voice" && !voice ? "Voice input is off. Review or edit your draft before sending." :
          source === "voice" ? "Audio goes to the host for transcription. Review the text before sending." :
          "Type a thought or paste a screenshot. Sent captures stay in ordinary assistant history."}
      </DialogDescription>
      <div className="flex gap-2">
        {(["shortcut", "mobileShare", "voice"] as const).map(mode =>
          (mode === "voice" ? voice || source === "voice" : viaHttp() === (mode === "mobileShare")) &&
          <Button key={mode} size="sm" variant={source === mode ? "secondary" : "ghost"} aria-pressed={source === mode}
            disabled={busy || !!text || !!file} onClick={() => {
              if (source === mode) return;
              select(null);
              setSource(mode);
              setLoading(true);
              setError("");
            }}>{mode === "voice" ? "Voice note" : mode === "shortcut" ? "Shortcut" : "Mobile capture"}</Button>)}
      </div>
      <label className="grid min-w-0 gap-1 text-sm">Send to
        <select className="w-full rounded-md border bg-background p-2" disabled={busy || loading}
          value={target?.assistantId ?? ""} onChange={e => {
            select(choices.find(c => c.assistantId === e.target.value) ?? null);
            setError("");
          }}>
          <option value="" disabled>{loading ? "Checking…" : !choices.length ? "Destination unavailable" : "Choose an assistant"}</option>
          {choices.map(c => <option key={c.assistantId} value={c.assistantId}>
            {c.name}{choices.some(other => other !== c && other.name === c.name) && " · " + c.assistantId.slice(-8)}
          </option>)}
        </select>
      </label>
      <Button size="sm" variant="outline" disabled={busy || !target} onClick={() => {
        if (target && captureDefaults(target.scopeId).remember(source, target)) toast.success("Default saved on this device");
        else setError("Couldn’t save this default.");
      }}>Make default for {source === "voice" ? "voice notes" : source === "shortcut" ? "the shortcut" : "mobile capture"}</Button>
      <textarea ref={editor} aria-label="Capture text" rows={4} className="rounded-md border p-3 text-base" value={text} disabled={sending}
        placeholder="Write or paste here…" onChange={e => setText(e.target.value)}
        onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } }} />
      {source === "voice" && voice && target && <VoiceInput assistant enabled disabled={busy || !!conversationThread()}
        capture={{ onBusy: setRecording, transcribe: async (audio, mounted) => {
          const result = await transferCapture(window.nimis, target, { op: "transcribe", audio }, () => mounted() && active()).catch(() => null);
          if (!mounted()) return "";
          if (!result || result.speechFailed) {
            if (live.current) refreshChoices.current();
            throw new Error("Couldn’t transcribe this note. Check the connection and voice settings.");
          }
          if (!result.ok) {
            invalidate();
            throw new Error(unavailable);
          }
          return result.transcript ?? "";
        } }}
        onText={words => setText(old => old ? old + " " + words : words)} />}
      {file ? <Button variant="outline" disabled={busy} onClick={() => { setFile(undefined); if (error === unreadableImage) setError(""); }}><span className="truncate">Remove {file.name}</span></Button> :
        <label className="grid gap-1 text-sm">Screenshot
          <input disabled={busy} type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={e => {
            if (e.target.files) attach(e.target.files);
            e.target.value = "";
          }} />
        </label>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button disabled={busy || !target || (!text.trim() && !file)} onClick={send}>{sending ? "Sending…" : "Send"}</Button>
    </DialogContent>
  </Dialog>;
}
