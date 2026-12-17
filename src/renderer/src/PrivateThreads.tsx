import { useEffect, useRef, useState } from "react";
import { allowPrivateDialog } from "./voice";
import { conversationThread } from "./conversation";
import { toast } from "sonner";
import { ChevronLeft, LockKeyhole, Plus, Trash2 } from "lucide-react";
import type { PrivateRequest, PrivateView } from "@shared/privateThreads";
import { PrivacyDisclosure } from "./components/PrivacyDisclosure";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export function PrivateThreads({ refreshUsage }: { refreshUsage: () => void }) {
  const [open, setOpen] = useState(false);
  if (document.querySelector<HTMLMetaElement>('meta[name="private-threads-origin"]')?.content !== location.origin) return null;
  return <>
    <Button className="no-drag" size="icon-xs" variant="ghost" aria-label="Private threads" title="Private threads" onClick={() => {
      if (!allowPrivateDialog(conversationThread(), document)) {
        toast("Finish voice input or quick capture before opening private threads.");
        return;
      }
      setOpen(true);
    }}>
      <LockKeyhole />
    </Button>
    {open && <PrivateDialog refreshUsage={refreshUsage} close={() => setOpen(false)} />}
  </>;
}

// Keep drafts and history out of the ordinary renderer store, URL and browser storage.
const missingThread = "This thread may have been deleted. Copy any draft you want to keep, then clear it to return to the list.";

function PrivateDialog({ close, refreshUsage }: { close: () => void; refreshUsage: () => void }) {
  const [view, setView] = useState<PrivateView>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const current = view?.current;
  useEffect(() => {
    let active = true;
    window.nimis.privateThreads({ action: "list" }).then(
      result => { if (active) setView(result); },
      () => { if (active) setError("Couldn’t load private threads. Close and reopen to try again."); },
    );
    return () => { active = false; };
  }, []);
  useEffect(() => { if (current) bottom.current?.scrollIntoView(); }, [current]);

  async function request(input: PrivateRequest) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setView(await window.nimis.privateThreads(input));
      if (input.action === "send") setText("");
      setConfirm(false);
    } catch (err) {
      if (current && err instanceof Error && err.message === "Private thread not found.") {
        setConfirm(false);
        setError(missingThread);
      } else if (err instanceof Error && err.message.startsWith("Conversation too long.")) setError("Shorten your message or start a new private thread.");
      else if (err instanceof Error && (err.message.startsWith("Nimis stopped Claude Code") || err.message.startsWith("Private history changed."))) {
        setError(err.message);
      } else setError(input.action === "send"
        ? "Couldn’t confirm the reply. Provider charges may apply. Reload and check the history before retrying."
        : "Couldn’t finish that request. Check the thread before trying again.");
    } finally {
      if (input.action === "send") refreshUsage();
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent data-private-threads="" className="flex max-h-[85dvh] flex-col overflow-y-auto sm:max-w-xl" onKeyDown={e => e.stopPropagation()}>
        <DialogTitle className="flex items-center gap-2"><LockKeyhole className="size-4" />{current ? "Private thread" : "Private threads"}</DialogTitle>
        <DialogDescription>Saved on this device. Text only, without tools, attachments or shared memory.</DialogDescription>
        {!view && !error && <p role="status">Loading private threads and waiting for any pending reply…</p>}
        {view && <>
          {current && <div className="flex items-center justify-between">
            <Button variant="ghost" size="sm" disabled={busy || !!text} onClick={() => request({ action: "list" })}><ChevronLeft /> All private threads</Button>
            {confirm ? <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => request({ action: "delete", id: current.id, messageCount: current.messages.length })}>Delete permanently</Button>
            </div> : <Button size="sm" variant="ghost" disabled={busy || !!text || error === missingThread} onClick={() => setConfirm(true)}><Trash2 /> Delete</Button>}
          </div>}
          <div key={current?.id ?? "list"} className="min-h-32 space-y-3 overflow-y-auto">
            {current ? current.messages.map((m, i) => (
              <div key={i} className="rounded-lg bg-muted/50 p-3 text-sm">
                <strong>{m.role === "user" ? "You" : "Claude"}</strong>
                <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{m.text}</p>
              </div>
            )) : <>
              <div className="rounded-lg border bg-muted/40 p-3"><PrivacyDisclosure privacy="private" /></div>
              {view.threads.length > 0 && <div className="space-y-1">
                <h3 className="text-sm font-medium">Reopen a private thread</h3>
                {view.threads.map(t => <Button key={t.id} variant="outline" className="w-full justify-start" disabled={busy || !!text}
                  onClick={() => request({ action: "open", id: t.id })}><LockKeyhole /><span className="truncate">{t.title}</span></Button>)}
              </div>}
            </>}
            <div ref={bottom} />
          </div>
          {(view.model || text) && <div className="space-y-2">
            <label className="block text-sm font-medium" htmlFor="private-text">{current ? "Reply" : "New private thread"}</label>
            <textarea id="private-text" className="w-full resize-none rounded-md border bg-background p-3 text-sm" rows={3}
              autoComplete="off" spellCheck={false} value={text} disabled={busy || confirm} onChange={e => setText(e.target.value)} />
            {text && <p className="text-xs">Closing discards your draft. Clear it before switching or deleting threads.</p>}
          </div>}
          {view.model ? <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Claude · {view.model}<br />Each send includes this thread’s history. Plan limits or API charges apply.</p>
            <Button disabled={busy || !text.trim() || confirm || error === missingThread} onClick={() => request({ action: "send", id: current?.id ?? null, model: view.model!, messageCount: current?.messages.length ?? 0, text })}>
              {!current && <Plus />}{busy ? "Working…" : current ? "Send" : "Start private thread"}
            </Button>
          </div> : <p className="text-sm">To send, set your default model to {current?.originalModel ?? "a supported Claude model"}.</p>}
        </>}
        {!error && view?.lastSendFailed && <p role="alert">The last private send failed. Check the history before retrying. Provider charges may still apply.</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {error && error !== missingThread && view && <Button variant="outline" disabled={busy} onClick={() => request(current ? { action: "open", id: current.id } : { action: "list" })}>
          Reload history and keep draft
        </Button>}
      </DialogContent>
    </Dialog>
  );
}
