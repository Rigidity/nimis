import { operationId } from "@/operationId";
import { ChevronDown, ChevronUp, CornerDownRight, GripVertical, ListOrdered, Paperclip, Pause, Pencil, Play, SendHorizontal, TriangleAlert, X, Zap } from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { hasQueueActions, queueHeld, isCompactCommand, SESSION_CHECK_PAUSE, USER_PAUSE, ATTACHMENT_LIMIT_TEXT, type AttachmentInput, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type QueuedMessage, type QueueSend } from "@shared/types";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { cancelStaged, inlineBytesOf, pendingUploads, totalProgress, type UploadProgress, uploadsFor } from "./attachmentFiles";
import { UploadProgressLine, useOpenRef } from "./ComposerAttachments";
import { AttachmentList } from "./Attachments";
import { drafts, replyDraftKey, threadDraftKey } from "./drafts";
import { machineOf, withdrawSave } from "./pairedApi";
import { pairedRef } from "./pairedId";
import { showError } from "./errors";
import { type QueueEdit, queueEdits } from "./queueEdits";
import { editHold, type OpenEdit, queueDraft, queueHint } from "./queueView";
import { type DropPlace, moveId } from "./reorder";
import type { useQueueLoad } from "./state";
import { LoadFailure } from "./LoadFailure";
import { toggleQueue } from "./threadActions";
import { touchScreen } from "./narrow";
import { splitReply } from "@shared/messageRefs";
import { editedNames, joinMessage } from "@shared/plainNames";
import { ReplyQuote, TextWithRefs } from "./MessageRefs";
import { answersNotice } from "./turnTrigger";

/**
 * Messages sent while the thread was busy, above the composer. Each waits its turn, and can be
 * reordered, edited, removed, steered into the running turn or sent now (stopping the turn).
 * `busy`: waiting on setup or a turn. `canSend`: individual messages can be sent now.
 */
export function QueuePanel({ threadId, load: { queue, missing }, codex, busy, waiting, canSend, locked = false, onError }: { threadId: string; load: ReturnType<typeof useQueueLoad>; codex: boolean; busy: boolean; waiting?: string; canSend: boolean; /** Nothing can be done to the queue now, but an edit can still be written. */ locked?: boolean; onError: (err: unknown) => void }) {
  /** Names this panel's editor to the backend, so only it can let go of a message it holds. */
  const [editor] = useState(() => operationId());
  /** The message open in this panel's editor, with its draft and the message as it was when the editor opened (`item`). `opening` tells apart two edits of one message. The message it replies to (`quote`) is kept apart from its text. */
  const [editing, setEditing] = useState<(OpenEdit & QueueEdit & { opening: string; item: QueuedMessage; attachments: AttachmentInput[]; /** Saved, and not answered yet. */ saving?: boolean }) | null>(null);
  /** The last edit begun, unless it was cancelled. A late error about another is no news, and mustn't close this one. */
  const begun = useRef<string>(undefined);
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; place: DropPlace } | null>(null);
  const items = queue?.items ?? [];
  const release = (id: string) => window.nimis.updateQueuedMessage(id, { editor, editing: false });

  // Unsaved text is kept, but not attachments, so reopening the editor finds it.
  useEffect(() => {
    if (editing) queueEdits.keep(editing.item, editing);
    queue?.items.forEach((m) => queueEdits.arrived(m));
  }, [editing, queue]);
  /** Moves what messages that have left the queue went without to the message box, and says whether there was any. */
  const collect = (): boolean => {
    if (!queueRef.current) return false;
    const left = queueEdits.prune(threadId, queueRef.current.items.map((m) => m.id));
    for (const { quote, message } of left) {
      const replying = !!drafts.get(replyDraftKey(threadId));
      if (quote && !replying) drafts.set(replyDraftKey(threadId), quote);
      const box = threadDraftKey(threadId);
      drafts.save(box, drafts.withAnswer(box, replying ? joinMessage([quote, message]) : message));
      toast.info("That message has gone, perhaps without your last change. Your text is in the message box.");
    }
    return left.length > 0;
  };
  useEffect(() => void collect(), [threadId, queue]);

  // The editor holds its message back; leaving the thread or closing the window lets it go as it was.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  useEffect(() => {
    const onUnload = () => editingRef.current && void release(editingRef.current.id).catch(() => {});
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      onUnload();
      // What's answered from now on has no editor or queue here to go on with.
      editingRef.current = null;
      queueRef.current = null;
    };
  }, []);
  // Saving lets go of the hold before the save call returns, so a let-go hold closes quietly.
  const { claimed, closed, takenOver } = editHold(editing, queue, editor);
  useEffect(() => {
    // Not while a save is on its way: `sent` is its text then, and its answer looks for changes made since.
    if (!claimed || !editing || editing.claimed || editing.saving) return;
    // Opened again after a save, whose files the message has by now: they can't be attached twice.
    const now = items.find((m) => m.id === editing.id)?.attachments ?? [];
    const saved = editing.item.attachments as AttachmentInput[];
    const has = editing.sent !== undefined && now.length === saved.length;
    setEditing({ ...editing, claimed: true, ...(has && { item: { ...editing.item, attachments: now }, attachments: editing.attachments === saved ? now : editing.attachments.map((a) => now[saved.indexOf(a)] ?? a) }) });
  }, [claimed, editing]);
  const saving = !!editing?.saving;
  useEffect(() => {
    // Saved, but more may have been typed since, so the save's answer decides.
    if (!closed || (saving && items.some((m) => m.id === editing?.id))) return;
    if (takenOver) toast.info("That message is being edited in another window now.");
    // A linked computer's news can be older than this opening, which would then hold the message for no one.
    if (editing && pairedRef(editing.id) && items.some((m) => m.id === editing.id)) void release(editing.id).catch(() => {});
    setEditing(null);
  }, [closed, takenOver, saving]);

  // The list scrolls, so a message is brought into view when it's moved, and when its editor opens or closes.
  const list = useRef<HTMLOListElement>(null);
  const moved = useRef<string | null>(null);
  const reveal = (id: string) => list.current?.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
  useEffect(() => {
    if (moved.current) reveal(moved.current);
    moved.current = null;
  }, [queue]);
  const editingId = editing?.id;
  useEffect(() => {
    if (!editingId) return;
    reveal(editingId);
    return () => reveal(editingId);
  }, [editingId]);

  if (missing) return <div className="mb-2 px-1 text-xs"><LoadFailure text={`Couldn't load this thread's queued messages. ${missing.reason}`} retry={missing.retry} /></div>;
  if (!queue || !hasQueueActions(queue)) return null;

  const machine = machineOf(threadId);
  const run = (p: Promise<unknown>) => void p.catch(onError);
  const startEditing = (m: QueuedMessage) => {
    // One editor at a time: opening another lets the first go as it was.
    // After a save, which lets go too, the message can be gone, and the save's own answer says how that went.
    if (editing && editing.id !== m.id) release(editing.id).catch((err: unknown) => editing.saving || onError(err));
    openEditor(m, { ...(queueEdits.find(m) ?? queueDraft(m)), attachments: m.attachments });
  };
  const openEditor = (m: QueuedMessage, draft: QueueEdit & { attachments: AttachmentInput[] }) => {
    const opening = (begun.current = operationId());
    setEditing({ id: m.id, opening, item: m, ...draft, answered: false, claimed: false, openedWith: queueRef.current });
    queueEdits.answered(m, window.nimis.updateQueuedMessage(m.id, { editor, editing: true })).then(
      () => setEditing((e) => (e?.opening === opening ? { ...e, answered: true } : e)),
      (err: unknown) => {
        if (begun.current !== opening) return;
        setEditing((e) => (e?.opening === opening ? null : e));
        // A save that followed says how it went.
        if (queueEdits.waits(m)) return;
        queueEdits.refused(m);
        if (!collect()) onError(err);
      },
    );
  };
  const cancelEditing = () => {
    if (!editing) return;
    queueEdits.forget(editing.item);
    begun.current = undefined;
    if (editing.saving) {
      if (withdrawSave(editing.id, editor)) cancelStaged(uploadsFor(threadId), editing.attachments);
      else toast.info("Your change was already on its way, so it may still be saved.");
    }
    // A linked computer is asked again by itself (see changeQueued).
    release(editing.id).catch((err: unknown) => {
      if (!machine) onError(err);
      else if (locked) toast.info(`${machine} will let this message go once it's back in contact.`);
    });
    setEditing(null);
  };
  // Closes once saved, unless more was typed meanwhile. If the save fails (an attachment couldn't be written), the edit stays open to retry or cancel.
  const saveEditing = () => {
    if (!editing || (!editing.text.trim() && !editing.attachments.length)) return;
    const { id, opening, item, attachments } = editing;
    const message = joinMessage([editing.quote, editing]);
    const saved = { ...editing, sent: message.text, refused: false, saving: true };
    setEditing(saved);
    // Files the message got from an earlier save stay as they are.
    const files = editing.sent !== undefined && attachments === item.attachments ? {} : { attachments };
    queueEdits.answered(item, window.nimis.updateQueuedMessage(id, { editor, text: message.text, plainNames: message.plainNames ?? [], ...files })).then(
      () => {
        queueEdits.saved(item, saved);
        // The queue's own update can close this editor first, and the user can have opened it again by now.
        const now = editingRef.current;
        if (now?.opening !== opening) return void collect();
        if (now.text === saved.text && now.quote === saved.quote && now.attachments === attachments) return setEditing(null);
        const { quote, text, plainNames, sent } = now;
        openEditor({ ...item, text: message.text, attachments: attachments as QueuedMessage["attachments"] }, { quote, text, plainNames, sent, attachments: now.attachments });
      },
      (err: unknown) => {
        queueEdits.refused(item);
        setEditing((e) => (e?.opening === opening ? { ...e, saving: false, refused: true } : e));
        if (!collect()) onError(err);
      },
    );
  };
  const reorder = (ids: string[]) => run(window.nimis.reorderQueue(threadId, ids));
  const ids = items.map((m) => m.id);
  const move = (id: string, by: -1 | 1) => {
    const i = ids.indexOf(id);
    const target = ids[i + by];
    if (!target) return;
    moved.current = id;
    reorder(moveId(ids, id, target, by < 0 ? "before" : "after"));
  };

  const onDragOver = (e: DragEvent<HTMLElement>, id: string) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const place: DropPlace = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const next = moveId(ids, dragging, id, place) !== ids ? { id, place } : null;
    if (next?.id !== drop?.id || next?.place !== drop?.place) setDrop(next);
  };
  const onDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    if (dragging && drop) {
      const next = moveId(ids, dragging, drop.id, drop.place);
      if (next !== ids) reorder(next);
    }
    setDragging(null);
    setDrop(null);
  };

  const anySending = items.some((m) => m.sending);
  const byUser = queue.paused === USER_PAUSE;
  const waits = items.length ? `${items.length} queued` : queue.heldUpdates ? "Updates waiting" : "";
  const hint = queueHint(queue, busy, canSend, waiting);
  // Shrinks when space is short, but not with an editor open or a long hint, which would leave the list no room.
  const shrinks = !editing && !queue.paused && !queue.holdingForHandoff && !items[0]?.editor;
  return (
    <div className={cn("mb-2 flex flex-col rounded-xl border bg-muted/40 p-1.5 shadow-sm", shrinks ? "min-h-20" : "shrink-0")} aria-label="Queued messages">
      <div className="flex shrink-0 items-center gap-2 px-2 pt-0.5 pb-1.5 text-xs">
        <span className="flex shrink-0 items-center gap-1.5 font-medium text-foreground">
          {byUser ? <Pause className="size-3.5" /> : <ListOrdered className="size-3.5" />}
          {[byUser && "Paused", waits].filter(Boolean).join(" · ") || "Paused"}
        </span>
        <span className={cn("flex min-w-0 flex-1 items-center gap-1.5", hint.tone === "warning" ? "text-warning" : "text-muted-foreground")}>
          {hint.tone === "warning" && <TriangleAlert className="size-3.5 shrink-0" />}
          <span role="status" className="min-w-0">{hint.text}</span>
        </span>
        <div className="flex shrink-0 gap-1 max-md:flex-col">
          {!queueHeld(queue) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="xs" variant="outline" aria-label={queue.lifts ? "Keep queue paused" : "Pause queue"} disabled={locked} onClick={() => void toggleQueue(threadId, queue)}>
                  <Pause /> {queue.lifts ? "Keep paused" : "Pause"}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{queue.lifts ? "Hold these even once a turn succeeds." : busy && canSend ? "Let this turn finish, then hold these." : "Hold these until you resume."}</TooltipContent>
            </Tooltip>
          )}
          {queue.paused && (
            // The user's own pause can be switched off while the thread is being set up too.
            <Button size="xs" variant="outline" aria-label="Resume queue" disabled={locked || (!canSend && !byUser)} onClick={() => void run(window.nimis.resumeQueue(threadId))}>
              <Play /> Resume
            </Button>
          )}
        </div>
      </div>
      {/* Scrolls by itself, without passing the scroll on at its ends. The padding keeps the drop line at either end from being clipped. */}
      <ol
        ref={list}
        className={cn("-my-[3px] flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain py-[3px]", editing ? "max-h-44 md:max-h-80" : "max-h-24 md:max-h-48")}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDrop(null)}
      >
        {items.map((m, i) => (
          <li
            key={m.id}
            data-id={m.id}
            className={cn("relative flex shrink-0 items-start gap-1 rounded-lg border bg-card py-1.5 pr-1.5 pl-0.5 text-sm", dragging === m.id && "opacity-50")}
            onDragOver={(e) => onDragOver(e, m.id)}
            onDrop={onDrop}
          >
            {drop?.id === m.id && <span className={cn("pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary", drop.place === "before" ? "-top-[3px]" : "-bottom-[3px]")} />}
            <span
              className={cn("mt-0.5 flex h-6 w-4 shrink-0 items-center justify-center text-muted-foreground/60", !locked && editing?.id !== m.id && "cursor-grab hover:text-foreground")}
              draggable={!locked && editing?.id !== m.id}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                // A private type, so dropping it on the composer doesn't paste anything.
                e.dataTransfer.setData("application/x-nimis-queue", m.id);
                const row = e.currentTarget.parentElement;
                if (row) e.dataTransfer.setDragImage(row, 16, 16);
                setDragging(m.id);
              }}
              onDragEnd={() => {
                setDragging(null);
                setDrop(null);
              }}
              aria-hidden
            >
              <GripVertical className="size-3.5" />
            </span>
            {editing?.id === m.id ? (
              <QueueEditor
                threadId={threadId}
                quote={editing.quote}
                onRemoveQuote={() => setEditing((e) => e && { ...e, quote: "" })}
                text={editing.text}
                attachments={editing.attachments}
                onChange={(text, cursor) => setEditing((e) => e && { ...e, text, plainNames: editedNames(e, text, cursor) })}
                onAttachmentsChange={(update) => setEditing((e) => (e?.id === editing.id ? { ...e, attachments: update(e.attachments) } : e))}
                locked={locked}
                saving={saving}
                status={machine && locked && saving ? `Waiting to hear from ${machine} whether this was saved.` : machine && locked ? `You can save once ${machine} is back.` : saving ? `Saving${machine ? ` on ${machine}` : ""}…` : machine && !editing.answered ? `Asking ${machine} to hold it…` : "Held until you save or cancel."}
                onSave={saveEditing}
                onCancel={cancelEditing}
              />
            ) : (
              <>
                <div className="min-w-0 flex-1 py-0.5">
                  {m.staleSchedule && <p className="text-xs text-warning">Outdated scheduled prompt. Remove it before resuming.</p>}
                  <QueuedText text={m.origin?.dashboard && !m.directEdit ? answersNotice(m.origin.dashboard).rows.join("\n") : m.text} />
                  <AttachmentList threadId={threadId} attachments={m.attachments} className={cn(m.text && "mt-1")} />
                  {m.sending && <Shimmer className="text-xs">Stopping the turn to send this…</Shimmer>}
                  {m.editor !== null && m.editor !== editor && !m.sending && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Pencil className="size-3" /> Being edited in another window, so it's held.
                      <Button size="xs" variant="link" className="h-auto p-0 text-xs" disabled={locked} onClick={() => startEditing(m)}>
                        Edit here
                      </Button>
                    </p>
                  )}
                  {m.editor === null && !m.sending && queueEdits.find(m) && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Pencil className="size-3" /> You have an unsaved edit.
                      <Button size="xs" variant="link" className="h-auto p-0 text-xs" disabled={locked} onClick={() => startEditing(m)}>
                        Continue editing
                      </Button>
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <div className="flex items-center">
                    <QueueIcon label="Move up" disabled={locked || i === 0} onClick={() => move(m.id, -1)}>
                      <ChevronUp />
                    </QueueIcon>
                    <QueueIcon label="Move down" disabled={locked || i === items.length - 1} onClick={() => move(m.id, 1)}>
                      <ChevronDown />
                    </QueueIcon>
                    <QueueIcon label="Edit" disabled={locked || m.sending} onClick={() => startEditing(m)}>
                      <Pencil />
                    </QueueIcon>
                    <QueueIcon label="Remove" disabled={locked} onClick={() => run(window.nimis.removeQueuedMessage(m.id))}>
                      <X />
                    </QueueIcon>
                  </div>
                  <SendMenu compact={codex && isCompactCommand(m.text)} codex={codex} busy={busy} disabled={locked || !!m.staleSchedule || !canSend || queue.paused === SESSION_CHECK_PAUSE || m.editor !== null || anySending} onSend={(how) => run(window.nimis.sendQueuedMessage(m.id, how))} />
                </div>
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A queued message's text, with the message it replies to and the ones it references as they'll show once it's sent. */
function QueuedText({ text: all }: { text: string }) {
  const { reply, text } = splitReply(all);
  return (
    <>
      {reply && <ReplyQuote reply={reply} className="mb-1" />}
      {text && <p className="line-clamp-3 break-words whitespace-pre-wrap"><TextWithRefs text={text} /></p>}
    </>
  );
}

function QueueIcon({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={label} disabled={disabled} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * While a turn runs: a menu of the two ways to send a message before its turn. Otherwise there's no
 * turn to steer or stop, so one button sends it.
 */
function SendMenu({ compact, codex, busy, disabled, onSend }: { compact: boolean; codex: boolean; busy: boolean; disabled: boolean; onSend: (how: QueueSend) => void }) {
  if (!busy) {
    return (
      // "steer" to an idle thread just sends it, and can't stop a turn that started a moment ago.
      <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={disabled} onClick={() => onSend("steer")}>
        <SendHorizontal /> Send
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={disabled}>
          <SendHorizontal /> Send <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuItem className="items-start" disabled={compact} onSelect={() => onSend("steer")}>
          <CornerDownRight className="mt-0.5" />
          <div>
            <div className="font-medium">Steer</div>
            <div className="text-xs text-muted-foreground">
              {compact ? "Codex needs a separate turn to compact." : codex
                ? "Ask Codex to read this during the current turn. It may run next instead."
                : "Add it to the current turn. Claude reads it after the step it's on, without stopping."}
            </div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem className="items-start" onSelect={() => onSend("now")}>
          <Zap className="mt-0.5" />
          <div>
            <div className="font-medium">Send now</div>
            <div className="text-xs text-muted-foreground">Stop the current turn, and any tool it's running, then send this right away.</div>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Edits a queued message in place: its text, and its attachments, which can be taken off or added
 * (with the button, or by pasting or dropping files in). Enter saves, Shift+Enter adds a line, Escape cancels.
 */
function QueueEditor({
  threadId,
  quote,
  onRemoveQuote,
  text,
  attachments,
  onChange,
  onAttachmentsChange,
  locked,
  saving,
  status,
  onSave,
  onCancel,
}: {
  threadId: string;
  /** The reply block it starts with, or "". */
  quote: string;
  onRemoveQuote: () => void;
  text: string;
  attachments: AttachmentInput[];
  onChange: (text: string, cursor: number) => void;
  onAttachmentsChange: (update: (attachments: AttachmentInput[]) => AttachmentInput[]) => void;
  /** It can't be saved now. */
  locked: boolean;
  /** Its last save hasn't been answered yet. */
  saving: boolean;
  status: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { reply } = splitReply(quote);
  const fileInput = useRef<HTMLInputElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  /** How far each add whose files are still being read or copied has got; saving waits for them, so none is left out. */
  const adding = useRef(new Map<number, UploadProgress>());
  const api = uploadsFor(threadId);
  const nextAdd = useRef(0);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const track = (key: number, value: UploadProgress | null) => {
    if (value) adding.current.set(key, value);
    else adding.current.delete(key);
    setProgress(adding.current.size ? totalProgress(adding.current.values()) : null);
  };
  // The editor grows as it fills, which would push Save past the end of the queue's list.
  const copying = !!progress;
  useEffect(() => {
    // Braces, because newer browsers return a promise here, which React would call as the effect's cleanup.
    buttons.current?.scrollIntoView({ block: "nearest" });
  }, [text, attachments, copying]);
  const canSave = !locked && !saving && !progress && (!!text.trim() || attachments.length > 0);
  /** Files still being added, so files added meanwhile count them against MAX_ATTACHMENTS. */
  const addingFiles = useRef(0);
  /**
   * Big files this editor copied ahead. Whatever it closes with (saved, cancelled, or another edit
   * taking over), they're let go: the ones the save attached are no longer uploads, so only the rest go.
   */
  const copied = useRef<string[]>([]);
  const open = useOpenRef();
  /** Stops copies still running when the editor closes, rather than finishing them to delete. */
  const closing = useRef(new AbortController());
  const savingRef = useRef(saving);
  savingRef.current = saving;
  useEffect(() => {
    const controller = new AbortController();
    closing.current = controller;
    return () => {
      controller.abort();
      // A save still on its way needs its own.
      if (!savingRef.current) cancelStaged(api, copied.current.splice(0));
    };
  }, []);
  /** Bytes files still being read may send inline, so files added meanwhile count them too. */
  const reserved = useRef(0);
  const add = (files: File[]) => {
    if (!files.length) return;
    const small = files.filter((f) => f.size <= MAX_ATTACHMENT_BYTES);
    if (small.length < files.length) toast.error(ATTACHMENT_LIMIT_TEXT.size);
    // Only as many as there's room for, counting files still being added, before any is copied.
    const fitting = small.slice(0, Math.max(0, MAX_ATTACHMENTS - attachments.length - addingFiles.current));
    if (fitting.length < small.length) toast.error(ATTACHMENT_LIMIT_TEXT.count);
    if (!fitting.length) return;
    const key = nextAdd.current++;
    track(key, { sent: 0, total: 0 });
    const pending = fitting.map((f) => ({ blob: f, name: f.name, mediaType: f.type }));
    const reserving = fitting.reduce((n, f) => n + f.size, 0);
    const inlineBytes = inlineBytesOf(attachments) + reserved.current;
    reserved.current += reserving;
    addingFiles.current += fitting.length;
    const { signal } = closing.current;
    void pendingUploads(pending, { api, inlineBytes, signal, onProgress: (p) => adding.current.has(key) && track(key, p) })
      .finally(() => {
        reserved.current -= reserving;
        addingFiles.current -= fitting.length;
        track(key, null);
      })
      .then(
        (uploads) => {
          // Closed while they were copied: nothing will save them.
          if (!open.current) return cancelStaged(api, uploads);
          for (const u of uploads) if (u.kind === "staged") copied.current.push(u.upload);
          onAttachmentsChange((current) => {
            if (current.length + uploads.length > MAX_ATTACHMENTS) toast.error(ATTACHMENT_LIMIT_TEXT.count);
            return [...current, ...uploads].slice(0, MAX_ATTACHMENTS);
          });
        },
        // Stopped by closing the editor: nothing went wrong to tell the user about.
        (err: unknown) => signal.aborted || showError(err),
      );
  };
  const remove = (index: number) => {
    const removed = attachments[index];
    if (removed) cancelStaged(api, [removed]);
    onAttachmentsChange((current) => current.filter((_, j) => j !== index));
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (!files.length) return;
    e.preventDefault();
    add(files);
  };
  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    add(Array.from(e.dataTransfer.files));
  };
  const box = useRef<HTMLTextAreaElement>(null);
  const save = () => {
    // Its button can't be pressed meanwhile, which would leave the keys going to the message box.
    if (!touchScreen()) box.current?.focus();
    onSave();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSave) onSave();
    }
  };
  return (
    <div data-queue-editor="" className="flex min-w-0 flex-1 flex-col gap-1.5" onDragOver={onDragOver} onDrop={onDrop}>
      {reply && <ReplyQuote reply={reply} className="pt-1.5" onRemove={onRemoveQuote} />}
      <AttachmentList threadId={threadId} attachments={attachments} className="pt-1.5" onRemove={remove} />
      {progress && <UploadProgressLine progress={progress} />}
      <Textarea
        ref={box}
        autoFocus
        className="max-h-24 min-h-14 bg-background text-sm md:max-h-60"
        value={text}
        onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
        aria-label="Edit queued message"
      />
      <div ref={buttons} className="flex items-center justify-end gap-1.5">
        <input
          ref={fileInput}
          type="file"
          multiple
          className="hidden"
          aria-label="Attach images or files"
          onChange={(e) => {
            add(Array.from(e.currentTarget.files ?? []));
            e.currentTarget.value = "";
          }}
        />
        <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => fileInput.current?.click()}>
          <Paperclip /> Attach
        </Button>
        <span role="status" className="mr-auto text-xs text-muted-foreground">{status}</span>
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="xs" disabled={!canSave} onClick={save}>
          Save
        </Button>
      </div>
    </div>
  );
}
