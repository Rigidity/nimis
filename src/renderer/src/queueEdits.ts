import type { QueuedMessage } from "@shared/types";
import { drafts, type DraftStore, queueEditKey } from "./drafts";
import { queueDraft } from "./queueView";

/** What the queue editor holds, attachments aside. */
export type QueueEdit = ReturnType<typeof queueDraft>;

/** What's kept of an edit of `item`: "" when its text hasn't changed (saving ignores the space around it). */
function serialize(item: QueuedMessage, { quote, text, plainNames }: QueueEdit): string {
  const was = queueDraft(item);
  return quote === was.quote && text.trim() === was.text.trim() ? "" : JSON.stringify({ original: item.text, quote, text, plainNames });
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
      const { original, quote, text, plainNames } = JSON.parse(kept);
      if (original !== item.text || typeof quote !== "string" || typeof text !== "string" || !Array.isArray(plainNames)) return null;
      return { quote, text, plainNames };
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
}

export const queueEdits = new QueueEdits(drafts);
