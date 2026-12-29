import type { QueuedMessage } from "@shared/types";
import { drafts, type DraftStore, queueEditKey } from "./drafts";
import { queueDraft } from "./queueView";
import { joinMessage } from "@shared/plainNames";

/** What the queue editor holds, attachments aside. `sent`: the message as it was last saved from there, which may not have arrived. */
export type QueueEdit = ReturnType<typeof queueDraft> & { sent?: string };

/** Whether `edit` leaves the text of `item` as it is: saving ignores the space around it. */
function same(item: QueuedMessage, { quote, text }: QueueEdit): boolean {
  const was = queueDraft(item);
  return quote === was.quote && text.trim() === was.text.trim();
}

/** What's kept of an edit of `item`: "" when its text hasn't changed. */
function serialize(item: QueuedMessage, { quote, text, plainNames, sent }: QueueEdit): string {
  return sent === undefined && same(item, { quote, text, plainNames }) ? "" : JSON.stringify({ original: item.text, sent, quote, text, plainNames });
}

/** The unsaved text of queued messages left half edited, kept with the drafts. Attachments aren't (see drafts.ts). */
export class QueueEdits {
  constructor(private readonly store: DraftStore) {}

  keep(item: QueuedMessage, edit: QueueEdit): void {
    this.store.save(queueEditKey(item.threadId, item.id), { text: serialize(item, edit) });
  }

  /** The unsaved edit of `item`, or null with none, or when the message has been changed since. */
  find(item: QueuedMessage): QueueEdit | null {
    const kept = this.store.get(queueEditKey(item.threadId, item.id));
    if (!kept) return null;
    try {
      const { original, sent, quote, text, plainNames } = JSON.parse(kept);
      if ((original !== item.text && sent?.trim() !== item.text.trim()) || typeof quote !== "string" || typeof text !== "string" || !Array.isArray(plainNames)) return null;
      // A save that arrived although its answer didn't.
      return same(item, { quote, text, plainNames }) ? null : { quote, text, plainNames };
    } catch {
      return null;
    }
  }

  forget(item: QueuedMessage): void {
    this.store.save(queueEditKey(item.threadId, item.id), { text: "" });
  }

  /** After `edit` was saved. One typed since, while the save was on its way, stays. */
  saved(item: QueuedMessage, edit: QueueEdit): void {
    if (this.store.get(queueEditKey(item.threadId, item.id)) === serialize(item, edit)) this.forget(item);
  }

  /** Drops the edits of messages that have left the queue. Returns what was typed after a save, which went without it. */
  prune(threadId: string, messageIds: readonly string[]): string[] {
    return this.store.pruneQueueEdits(threadId, messageIds).flatMap((kept) => {
      try {
        const { sent, quote, text } = JSON.parse(kept);
        const message = joinMessage([quote, text]).text;
        return typeof sent === "string" && message.trim() !== sent.trim() ? [message] : [];
      } catch {
        return [];
      }
    });
  }
}

export const queueEdits = new QueueEdits(drafts);
