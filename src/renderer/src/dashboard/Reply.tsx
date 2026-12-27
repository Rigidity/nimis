import { useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { DASHBOARD_LIMITS } from "@shared/dashboard";
import type { ReplyInput, ReplyTarget } from "@shared/dashboardReview";
import type { Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { errorText, UNREACHABLE } from "../errors";
import { ReplyField } from "../ReplyField";
import { hasKeptDraft, useKeptDraft } from "./keep";
import { cannotReply } from "./model";
import { JustOpened } from "./parts";

interface Draft { revision: string; text: string }
interface Delivery { draft: Draft; busy: boolean; status?: { text: string; failed?: true } }

// A paired send can outlive the row during a disconnect or while another
// review is open. A reopened field must follow the same in-flight request.
const deliveries = new Map<string, Delivery>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function useReply(keys: string[], revision: string, remote?: string) {
  const [draft, write] = useKeptDraft(keys, { revision, text: "" });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Delivery["status"]>();
  const read = () => {
    const delivery = remote ? deliveries.get(remote) : undefined;
    // Reopening a newer mark starts fresh unless a draft or send survives.
    return delivery && !delivery.busy && !delivery.draft.text && delivery.draft.revision !== revision
      ? undefined : delivery;
  };
  const current = useSyncExternalStore(subscribe, read, read);
  if (!remote) return { draft, write, busy, setBusy, status, setStatus };

  // Keep the revision they first opened even before the first keystroke.
  const initial: Delivery = { draft, busy: false };
  function update(patch: Partial<Delivery>) {
    deliveries.set(remote!, { ...(read() ?? initial), ...patch });
    for (const listener of listeners) listener();
  }
  return { ...(current ?? initial),
    write: (next: Draft) => update({ draft: next }),
    setBusy: (value: boolean) => update({ busy: value }),
    setStatus: (value: Delivery["status"]) => update({ status: value }),
  };
}

export function replyFailure(err: unknown) {
  const reason = errorText(err);
  return reason === UNREACHABLE ? "It may not have been sent. Check the thread before trying again." : `Not sent. ${reason}`;
}

/**
 * Says anything about an item to its thread, at once, as the user's own message: the agent works out whether that's
 * a question, a change or a merge. `choices` are the answers an agent offers, sent with one tap. `viewing` is the PR of a stack that's open while they write. `leaves`: its row goes once the agent starts on it.
 */
export function Reply({ thread, target, choices, viewing, leaves, placeholder, paired, member }: {
  member?: boolean;
  paired?: { trust: string; device: string; send: (text: string) => Promise<import("@shared/dashboardReview").ReplySent> };
  thread: Thread;
  target: ReplyTarget;
  choices?: readonly string[];
  viewing?: string;
  leaves?: boolean;
  placeholder: string;
}) {
  // A pull request can change stacks, sections and threads while the user types.
  const items = "ref" in target ? [target.ref] : "stack" in target ? target.stack.map((pr) => pr.ref)
    : ["outcome" in target ? target.outcome : "suggestion" in target ? target.suggestion : thread.id];
  const revision = JSON.stringify([target, choices]);
  const remote = paired && JSON.stringify([paired.trust, thread.id, items[0]]);
  // When the last linked sibling merges, keep a draft for this PR
  // separate from any earlier draft about the whole stack.
  const single = "ref" in target && (member || hasKeptDraft(`member:${target.ref}`));
  const { draft, write, busy, setBusy, status, setStatus } = useReply(
    items.map(item => remote ?? (single ? `member:${item}` : `reply:${item}`)), revision, remote);
  // They reply to what they opened, even if they began writing after it changed: "Ship it" is about the commit they
  // read. Only a thread's version also moves by itself, such as once its report is loaded.
  const seen = "version" in target && !draft.text ? revision : draft.revision;
  const text = draft.text.trim();
  const changed = !!draft.text && seen !== revision;
  const excess = text.length - DASHBOARD_LIMITS.answer;
  const send = async (words: Pick<ReplyInput, "text" | "choice">) => {
    if (busy || (!words.text && !words.choice)) return;
    setBusy(true);
    setStatus(undefined);
    try {
      const result = paired ? await paired.send(words.text) : await window.nimis.dashboardReply(thread.id, { target, ...words, ...(viewing && { viewing }) });
      const sent = result === "sent" ? "Sent" : result === "queued" ? "Added to the agent’s queue" : "Added to the agent’s queue, which is paused until you resume it in the thread";
      // Its row stays as it is, unlike another's, which moves or goes.
      if (!leaves && ("ref" in target || "stack" in target || "suggestion" in target)) setStatus({ text: `${sent}: “${words.text}”` });
      else toast.success(`${sent}.`);
      write({ revision, text: "" });
    } catch (err) {
      // Without a connection, whether it was sent isn't known. Any other error is a refusal.
      if (paired) {
        // A disconnect can remove the entire row before this reply settles.
        const warning = `Delivery unconfirmed. Check ${paired.device} before trying again.`;
        toast.error(warning);
        setStatus({ failed: true, text: `${errorText(err)} · ${warning}` });
      } else setStatus({ text: replyFailure(err), failed: true });
    } finally {
      setBusy(false);
    }
  };
  const unavailable = cannotReply(thread);
  if (unavailable) return <p className="text-sm">{unavailable}</p>;
  return <div className="min-w-0 flex-1 basis-72 space-y-2 text-sm wrap-anywhere">
    {!!choices?.length && <JustOpened key={revision}><div className="flex flex-wrap gap-2">
      {choices.map(choice => <Button key={choice} size="sm" variant="outline" className="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal wrap-anywhere"
        disabled={busy || !!draft.text} onClick={() => void send({ text: "", choice })}>{choice}</Button>)}
    </div></JustOpened>}
    <ReplyField label={`Reply to ${thread.title}`} placeholder={placeholder} value={draft.text} busy={busy} invalid={excess > 0} ready={!!text && !changed && excess <= 0}
      onChange={value => { if (paired) setStatus(undefined); write({ revision: seen, text: value }); }} onSend={() => void send({ text })} />
    {excess > 0 ? <p role="alert" className="text-destructive">Shorten this by {excess} {excess === 1 ? "character" : "characters"} to send it.</p>
      : changed && <p className="text-warning" role="status">This changed since you opened it. <Button size="sm" variant="outline" disabled={busy || !text} onClick={() => { write({ revision, text: draft.text }); void send({ text }); }}>Send anyway</Button></p>}
    {status && <p role={status.failed ? "alert" : "status"} className={status.failed ? "text-destructive" : "line-clamp-2 text-xs text-muted-foreground"}>{status.text}</p>}
  </div>;
}
