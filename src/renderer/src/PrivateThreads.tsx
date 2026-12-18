import { createContext, useContext, type ReactNode, useEffect, useRef, useState } from "react";
import { allowPrivateDialog } from "./voice";
import { conversationThread } from "./conversation";
import { toast } from "sonner";
import { ChevronLeft, LockKeyhole, Plus, Trash2 } from "lucide-react";
import { DESKTOP_PRIVATE_THREADS, TRACE_IN_PROGRESS, type PrivateRequest, type PrivateView } from "@shared/privateThreads";
import { PrivacyDisclosure } from "./components/PrivacyDisclosure";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

type Entry = "thread" | "assistant" | "list";
const OpenPrivate = createContext<((entry: Entry) => void) | null>(null);

// Keep the dialog outside ordinary forms and their drag, submit and draft handlers.
export function PrivateThreads({ refreshUsage, children }: { refreshUsage: () => void; children: ReactNode }) {
  const [entry, setEntry] = useState<Entry>();
  const enabled = location.protocol === "file:" ? DESKTOP_PRIVATE_THREADS
    : document.querySelector<HTMLMetaElement>('meta[name="private-threads-origin"]')?.content === location.origin;
  if (!enabled) return children;
  function open(next: Entry) {
    if (!allowPrivateDialog(conversationThread(), document)) {
      toast("Finish voice input or quick capture before opening private threads.");
      return;
    }
    setEntry(next);
  }
  return <OpenPrivate.Provider value={open}>
    {children}
    {entry && <PrivateDialog entry={entry} refreshUsage={refreshUsage} close={() => setEntry(undefined)} />}
  </OpenPrivate.Provider>;
}

export function PrivateOption({ entry, disabled }: { entry: Entry; disabled?: boolean }) {
  const open = useContext(OpenPrivate);
  if (!open) return null;
  if (entry === "list") return (
    <Button className="no-drag" size="icon-xs" variant="ghost" aria-label="Private threads" title="Private threads" onClick={() => open(entry)}>
      <LockKeyhole />
    </Button>
  );
  return <Button type="button" className="self-center" size="sm" variant="outline" disabled={disabled}
    aria-label={entry === "thread" ? "New private thread" : "New private assistant"} onClick={() => open(entry)}>
    <LockKeyhole /> Private {entry === "thread" ? "thread" : "assistant"}
  </Button>;
}

// Keep drafts and history out of the ordinary renderer store, URL and browser storage.
const missingThread = "This thread may have been deleted. Copy any draft you want to keep, then clear it to return to the list.";

export function PrivateDialog({ entry = "list", close, refreshUsage }: { entry?: Entry; close: () => void; refreshUsage: () => void }) {
  const [page, setPage] = useState(entry);
  const [view, setView] = useState<PrivateView>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<"reset" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [memory, setMemory] = useState<string>();
  const [uncertain, setUncertain] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const current = view?.current;
  const assistant = current?.assistant;
  const disclosure = current?.messages.length ? undefined : "private-disclosure";
  const target = assistant && { assistantId: assistant.assistantId, version: assistant.version };
  const editing = memory !== undefined;
  useEffect(() => {
    let active = true;
    window.nimis.privateThreads({ action: "list" }).then(
      result => { if (active) setView(result); },
      err => {
        if (active) setError(err?.message === TRACE_IN_PROGRESS
          ? TRACE_IN_PROGRESS : "Couldn’t load private threads. Close and reopen to try again.");
      },
    );
    return () => { active = false; };
  }, []);
  useEffect(() => { if (current?.messages.length) bottom.current?.scrollIntoView(); }, [current]);

  async function request(input: PrivateRequest) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setView(await window.nimis.privateThreads(input));
      // A reload may reveal an assistant created before a response was lost.
      setPage("list");
      if (input.action === "send") setText("");
      if (input.action !== "list" || current) setUncertain(false);
      setMemory(undefined);
      if (input.action === "createAssistant") setName("");
      setConfirm(null);
    } catch (err) {
      if (input.action === "saveMemory") {
        setError("Couldn’t confirm the save. Copy your draft, cancel editing and reload to compare the stored memory.");
      } else if (err instanceof Error && (err.message.startsWith("Model unavailable.") || err.message.startsWith("Private memory changed."))) {
        setError(err.message);
      } else if (current && err instanceof Error && err.message === "Private thread not found.") {
        setConfirm(null);
        setError(missingThread);
      } else if (err instanceof Error && err.message.startsWith("Conversation too long.")) setError("Shorten your message or start a new private thread.");
      else if (err instanceof Error && (err.message.startsWith("Nimis stopped Claude Code") || err.message.startsWith("Private history changed."))) {
        setError(err.message);
      } else if (input.action === "send") {
        setUncertain(true);
        setError("Couldn’t confirm the reply. Provider charges may apply. Reload and check for a saved reply before retrying. Sending again can cost extra.");
      } else setError("Couldn’t finish that request. Reload and check the saved state before trying again.");
    } finally {
      if (input.action === "send") refreshUsage();
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent data-private-threads="" className="flex max-h-[85dvh] flex-col overflow-y-auto sm:max-w-xl" onKeyDown={e => e.stopPropagation()}>
        <DialogTitle className="flex min-w-0 items-center gap-2 pr-8 wrap-anywhere"><LockKeyhole className="size-4 shrink-0" />{assistant ? "Private assistant · " + assistant.title : current ? "Private thread" : page === "assistant" ? "New private assistant" : page === "thread" ? "New private thread" : "Private threads"}</DialogTitle>
        <DialogDescription>Saved on this device. Text only with the default Claude model. No tools, attachments or shared memory.
          {page !== "list" && " Starts separately. No draft or project files are copied."}</DialogDescription>
        {!view && !error && <p role="status">Loading private threads and waiting for any pending reply…</p>}
        {view && <>
          {!current && page !== "list" && <Button variant="ghost" className="self-start" size="sm" disabled={busy || !!text || !!name} onClick={() => setPage("list")}><ChevronLeft /> All private threads</Button>}
          {current && <div className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="ghost" size="sm" disabled={busy || !!text || editing} onClick={() => request({ action: "list" })}><ChevronLeft /> All private threads</Button>
            {confirm ? <div className="space-y-2">
              <p className="text-sm">{confirm === "reset" ? "Clear history and memory but keep this assistant?" : assistant ? "Delete this assistant, its history and memory?" : "Delete this private history?"}</p>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => request(confirm === "reset" && target
                ? { action: "reset", id: current.id, ...target, messageCount: current.messages.length }
                : { action: "delete", id: current.id, ...target, messageCount: current.messages.length })}>
                {confirm === "reset" ? "Clear permanently" : "Delete permanently"}
              </Button>
            </div> : <div>
              {assistant && <Button size="sm" variant="ghost" disabled={busy || !!text || editing || !!error} onClick={() => setConfirm("reset")}>Reset</Button>}
              <Button size="sm" variant="ghost" disabled={busy || !!text || editing || !!error} onClick={() => setConfirm("delete")}><Trash2 /> Delete</Button>
            </div>}
          </div>}
          {assistant && current && target && !confirm && <div className="space-y-2 text-sm">
            {editing ? <>
              <label htmlFor="private-memory">Manual memory · sent to Claude with every message</label>
              <textarea id="private-memory" aria-describedby={disclosure} rows={4} maxLength={16000} autoComplete="off" spellCheck={false}
                className="w-full rounded-md border p-2" disabled={busy} value={memory} onChange={e => setMemory(e.target.value)} />
              <p>Saving stays local. Clearing memory leaves previous replies intact. Closing discards unsaved changes.</p>
              <Button disabled={busy} variant="outline" onClick={() => setMemory(undefined)}>Cancel</Button>
              <Button disabled={busy} onClick={() => request({ action: "saveMemory", id: current.id, ...target, text: memory })}>Save memory</Button>
            </> : <Button size="sm" variant="outline" disabled={busy || uncertain} onClick={() => setMemory(assistant.text)}>Edit private memory</Button>}
          </div>}
          <div key={current?.id ?? "list"} className="min-h-32 space-y-3 overflow-y-auto" tabIndex={0} role="region"
            aria-label={disclosure ? "Private conversation details" : "Private history"}>
            {disclosure && <div className="rounded-lg border bg-muted/40 p-3"><PrivacyDisclosure privacy="private" /></div>}
            {current ? current.messages.map((m, i) => (
              <div key={i} className="rounded-lg bg-muted/50 p-3 text-sm">
                <strong>{m.role === "user" ? "You" : "Claude"}</strong>
                <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{m.text}</p>
              </div>
            )) : <>
              {page !== "thread" && (view.model || name) && <div className="space-y-2 text-sm">
                <label htmlFor="private-assistant-name">New private assistant</label>
                <input id="private-assistant-name" aria-describedby={disclosure} className="w-full rounded-md border p-2" maxLength={100} autoComplete="off" spellCheck={false}
                  disabled={busy || !!text} placeholder="Assistant name" value={name} onChange={e => setName(e.target.value)} />
                <Button variant="outline" disabled={busy || !view.model || !!text || !name.trim()} onClick={() => request({ action: "createAssistant", model: view.model!, name })}>Create private assistant</Button>
                <p>Creation is local and free. Uses {view.model ?? "a supported Claude model"}. Each message sends this assistant’s history and manual memory to Claude.</p>
              </div>}
              {page === "list" && view.assistants.length > 0 && <div className="space-y-1">
                <h3 className="text-sm font-medium">Private assistants</h3>
                {view.assistants.map(a => <Button key={a.id} variant="outline" className="w-full justify-start" disabled={busy || !!text || !!name}
                  onClick={() => request({ action: "open", id: a.id, assistantId: a.assistantId })}><LockKeyhole /><span className="truncate">{a.title}</span></Button>)}
              </div>}
              {page === "list" && view.threads.length > 0 && <div className="space-y-1">
                <h3 className="text-sm font-medium">Reopen a private thread</h3>
                {view.threads.map(t => <Button key={t.id} variant="outline" className="w-full justify-start" disabled={busy || !!text || !!name}
                  onClick={() => request({ action: "open", id: t.id })}><LockKeyhole /><span className="truncate">{t.title}</span></Button>)}
              </div>}
            </>}
            <div ref={bottom} />
          </div>
          {page !== "assistant" && (view.model || text) && <div className="space-y-2">
            <label className="block text-sm font-medium" htmlFor="private-text">{current ? "Reply" : "New private thread"}</label>
            <textarea id="private-text" aria-describedby={disclosure} className="w-full resize-none rounded-md border bg-background p-3 text-sm" rows={3}
              autoComplete="off" spellCheck={false} value={text} disabled={busy || !!confirm || editing || !!name} onChange={e => { setText(e.target.value); if (!e.target.value) setUncertain(false); }} />
            {text && <p className="text-xs">Closing discards your draft. Clear it before switching or deleting threads.</p>}
          </div>}
          {uncertain && !current && !error && <div className="space-y-1 text-sm" role="alert">
            <p>A reply may already be saved. Copy and clear the draft to check a thread, or confirm another possible charge.</p>
            <Button variant="outline" disabled={busy} onClick={() => setUncertain(false)}>Allow a new send that may cost extra</Button>
          </div>}
          {view.model ? page !== "assistant" && <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Claude · {view.model}<br />Each send includes history{assistant && " and private memory"}. Plan limits or API charges apply.</p>
            <Button disabled={busy || !text.trim() || !!confirm || editing || uncertain || error === missingThread} onClick={() => request({ action: "send", ...target, id: current?.id ?? null, model: view.model!, messageCount: current?.messages.length ?? 0, text })}>
              {!current && <Plus />}{busy ? "Working…" : current ? "Send" : "Start private thread"}
            </Button>
          </div> : <p className="text-sm">{current ? "To send" : "To create a private thread or assistant"}, set your default model to {current?.originalModel ?? "a supported Claude model"}.</p>}
        </>}
        {busy && <p role="status">Closing won’t cancel a pending request. Provider charges may apply to sends.</p>}
        {!error && view?.lastSendFailed && <p role="alert">The last private send failed. Check the history before retrying. Provider charges may still apply.</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {error && error !== missingThread && !editing && view && <Button variant="outline" disabled={busy} onClick={() => request(current ? { action: "open", id: current.id, assistantId: assistant?.assistantId } : { action: "list" })}>
          Reload history and keep draft
        </Button>}
      </DialogContent>
    </Dialog>
  );
}
