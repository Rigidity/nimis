import React, { useEffect, useRef, useState } from "react";
import { EyeOff, Send, X } from "lucide-react";
import { imageTypeFromHeader } from "@shared/imageType";
import type { IncognitoApi, IncognitoInfo } from "@shared/incognito";
import { modelLabel, providerLabel } from "@shared/providers";
import { isShownImageType, MAX_IMAGE_BYTES, type InlineUpload } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { blobBase64 } from "./attachmentFiles";
import { PrivacyDisclosure } from "./components/PrivacyDisclosure";

type Message = { from: string; text: string; image?: InlineUpload };
const imageUrl = (image: InlineUpload) => `data:${image.mediaType};base64,${image.data}`;

// Chromium can decode more formats than the providers accept.
export async function incognitoImage(file: File): Promise<InlineUpload> {
  (await createImageBitmap(file)).close();
  const data = await blobBase64(file);
  const mediaType = imageTypeFromHeader(atob(data.slice(0, 16)));
  if (!mediaType) throw new Error("Unsupported image format");
  return { kind: "upload", name: "", mediaType, data };
}

// No saved drafts, markdown embeds, remote links or background sends.
export function IncognitoSession({ api, info, inset = false }: {
  api: IncognitoApi; info: IncognitoInfo | null | undefined;
  /** Leaves room for the Mac's window controls, drawn over the top left. */
  inset?: boolean;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [assistantId, setAssistantId] = useState("");
  const [draft, setDraft] = useState("");
  const [image, setImage] = useState<InlineUpload>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"ready" | "reading" | "sending" | "ended">("ready");
  const composer = useRef<HTMLTextAreaElement>(null);
  const latest = useRef<HTMLElement>(null);
  const sending = status === "sending";
  const canSend = info && status === "ready" && (draft.trim() || image);
  useEffect(() => {
    latest.current?.scrollIntoView({ block: "start" });
  }, [messages]);
  useEffect(() => {
    if (status === "ready") composer.current?.focus();
  }, [info, status]);

  async function paste(event: React.ClipboardEvent) {
    if (status !== "ready") return;
    const kept = image ? " The previous image is still attached." : "";
    try {
      const files = event.clipboardData.files;
      if (!files.length) return;
      event.preventDefault();
      const file = files[0];
      if (files.length !== 1 || !isShownImageType(file.type) || !file.size || file.size > MAX_IMAGE_BYTES) {
        setError("Paste one PNG, JPEG, GIF or WebP image up to 3.75 MiB." + kept);
        return;
      }
      setStatus("reading");
      setError("");
      setImage(await incognitoImage(file));
    } catch {
      event.preventDefault();
      setError("Couldn’t read the image." + kept);
    } finally {
      setStatus("ready");
    }
  }

  async function send() {
    if (!canSend) return;
    setStatus("sending");
    setError("");
    setMessages(previous => [...previous, { from: "You", text: draft, image }]);
    setDraft("");
    setImage(undefined);
    const reply = await api.send(draft, image ? [image] : [], assistantId || undefined).catch(() => null);
    if (!reply) {
      setStatus("ended");
      setError("This session ended without a reply. Close Incognito to discard the conversation.");
      return;
    }
    setMessages(previous => [...previous, { from: providerLabel(info.provider), text: reply }]);
    setStatus("ready");
  }

  return (
    <main className="flex h-full flex-col">
      {/* It covers the main window's title bar: drag the window by it, and clear the Mac's window controls. */}
      <header className={cn("drag flex items-center gap-3 border-b px-5 py-4", inset && "pl-20")}>
        <EyeOff className="size-5" aria-hidden />
        <div className="min-w-0 flex-1">
          <h1 className="text-base font-semibold">Incognito</h1>
          {info && <p className="truncate text-xs text-muted-foreground">{providerLabel(info.provider)} · {modelLabel(info.model)} · Memory off</p>}
        </div>
        <Button variant="outline" onClick={() => void api.close().catch(() => {})}>{sending ? "Stop and close" : "Close and discard"}</Button>
      </header>
      <section tabIndex={0} aria-label="Incognito conversation details and history" className="min-h-0 flex-1 overflow-y-auto p-5 select-text">
        {info === undefined ? (
          <p role="status">Preparing a temporary session…</p>
        ) : !info ? (
          <p role="alert">Incognito couldn’t start. No message was sent. Choose a default model from the bundled list and check its API key. If a previous session couldn’t finish cleaning up, restart Nimis.</p>
        ) : (
          <>
            <div className="rounded-xl border bg-muted/40 p-4">
              <PrivacyDisclosure privacy="incognito" provider={info.provider} />
              {info.assistants.length > 0 && (
                <div className="mt-3 space-y-1 text-sm">
                  <label className="flex flex-wrap items-center gap-2">
                    Assistant instructions
                    <select className="min-w-0 max-w-full rounded border bg-background p-1"
                      value={assistantId} onChange={event => setAssistantId(event.target.value)}
                      disabled={messages.length > 0 || status !== "ready"}>
                      <option value="">None</option>
                      {info.assistants.map(({ assistantId, name }, index) => (
                        <option key={assistantId} value={assistantId}>Assistant {index + 1} · {name}</option>
                      ))}
                    </select>
                  </label>
                  <p id="instruction-disclosure">Your provider receives the selected instructions on the first send and may retain them. Assistant memory and history stay off.</p>
                </div>
              )}
            </div>
            <div role="log" aria-label="Temporary conversation">
              {messages.map((message, index) => (
                <article key={index} ref={index === messages.length - 1 ? latest : null} className="mt-5 scroll-mt-5">
                  <h2 className="mb-1 text-xs font-semibold text-muted-foreground">{message.from}</h2>
                  {message.image && <img src={imageUrl(message.image)} className="mb-2 max-h-48 rounded-md" alt="Pasted image" />}
                  <p className="whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">{message.text}</p>
                </article>
              ))}
            </div>
            {sending && <p role="status" className="mt-4 text-muted-foreground">Waiting for a reply…</p>}
          </>
        )}
      </section>
      {info && <footer className="space-y-2 border-t p-4">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {status !== "ended" && <>
          {image && <div className="flex items-center gap-2">
            <img src={imageUrl(image)} className="max-h-16 rounded" alt="Image to send" />
            <Button variant="ghost" size="icon-sm" aria-label="Remove image" disabled={status === "reading"} onClick={() => { setImage(undefined); setError(""); composer.current?.focus(); }}><X /></Button>
          </div>}
          <div className="flex items-end gap-2 rounded-xl border bg-background p-2 focus-within:ring-2 focus-within:ring-ring">
            <textarea ref={composer} rows={3} className="min-w-0 flex-1 resize-none p-1 text-sm outline-none"
              aria-label="Incognito message" aria-describedby={messages.length ? undefined : info.assistants.length ? "disclosure instruction-disclosure" : "disclosure"} placeholder="Write a message or paste an image" autoComplete="off" spellCheck={false}
              value={draft} disabled={status !== "ready"} onChange={e => setDraft(e.target.value)} onPaste={paste}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!e.repeat) void send();
                }
              }} />
            <Button size="icon" aria-label="Send" disabled={!canSend} onClick={send}><Send /></Button>
          </div>
          <p className="text-xs text-muted-foreground">Enter to send · Shift+Enter for a new line · Closing discards this conversation</p>
        </>}
      </footer>}
    </main>
  );
}
