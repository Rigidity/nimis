import { splitReply } from "@shared/messageRefs";
import { plainNames } from "@shared/plainNames";
import type { QueuedMessage, ThreadQueue } from "@shared/types";

/** What the queue's header says it will do next. `busy`: waiting on setup or a turn. */
export function queueHint(queue: ThreadQueue, busy: boolean, canSend = true): { text: string; tone: "muted" | "warning" } {
  if (queue.paused) return { text: `Paused: ${queue.paused} Automatic delivery is paused.${canSend ? " You can still send individual messages." : ""}`, tone: "warning" };
  if (queue.items.some((m) => m.sending)) return { text: "Stopping the current turn to send a message…", tone: "muted" };
  if (queue.items[0]?.editor) {
    return { text: busy ? "The first message is being edited. It and the ones behind it wait until you're done." : "Waiting for you to finish editing the first message.", tone: "muted" };
  }
  if (busy) return { text: "Sent one at a time, each once the turn before it ends.", tone: "muted" };
  if (queue.holdingForHandoff) return { text: "Waiting up to 10 minutes for background work before moving to a fresh session. Your messages still send right away.", tone: "muted" };
  return { text: "Sending…", tone: "muted" };
}

/** A message open in a queue panel's editor, as far as deciding whether it's still this editor's. */
export interface OpenEdit {
  id: string;
  /** The backend has shown it held by this editor. */
  claimed: boolean;
  /** The queue as it was when the editor opened (an older hold of this editor's may still show there). */
  openedWith: ThreadQueue | null;
}

/**
 * Where an editor's message stands in the latest `queue`. `claimed`: the backend has shown it held by
 * `editor`. `closed`: the editor should close, because the message is gone (sent or removed), its hold
 * was let go (saved, or the backend restarted), or another editor took it over; `takenOver` says it was
 * the last. Until its own hold shows up, another editor's (the one being taken over) is expected.
 */
export function editHold(edit: OpenEdit | null, queue: ThreadQueue | null | undefined, editor: string): { claimed: boolean; closed: boolean; takenOver: boolean } {
  if (!edit || !queue) return { claimed: !!edit?.claimed, closed: false, takenOver: false };
  const open = queue.items.find((m) => m.id === edit.id);
  const claimed = edit.claimed || (queue !== edit.openedWith && open?.editor === editor);
  if (!open) return { claimed, closed: true, takenOver: false };
  const closed = claimed && open.editor !== editor;
  return { claimed, closed, takenOver: closed && open.editor !== null };
}

/** The queue editor separates the reply block from the editable text. */
export function queueDraft(item: QueuedMessage) {
  const { block, text } = splitReply(item.text);
  const offset = item.text.length - text.length;
  const names = item.origin?.plainNames ?? (item.fromUser ? [] : plainNames(item.text));
  return { quote: block, text, plainNames: names.filter(pos => pos >= offset).map(pos => pos - offset) };
}

/** What the queue editor holds, attachments aside. */
export type QueueEdit = ReturnType<typeof queueDraft>;

/** The unsaved edit of `item`, to keep in the drafts; "" when its text hasn't changed. */
export function keepEdit(item: QueuedMessage, { quote, text, plainNames }: QueueEdit): string {
  const was = queueDraft(item);
  return quote === was.quote && text === was.text ? "" : JSON.stringify({ original: item.text, quote, text, plainNames });
}

/** The unsaved edit `kept` for `item`, or null with none, or when the message has been changed since. */
export function keptEdit(item: QueuedMessage, kept: string): QueueEdit | null {
  if (!kept) return null;
  try {
    const { original, quote, text, plainNames } = JSON.parse(kept);
    if (original !== item.text || typeof quote !== "string" || typeof text !== "string" || !Array.isArray(plainNames)) return null;
    return { quote, text, plainNames };
  } catch {
    return null;
  }
}
