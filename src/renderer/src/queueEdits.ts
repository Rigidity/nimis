import type { QueuedMessage } from "@shared/types";
import { drafts, type DraftStore, queueEditKey } from "./drafts";
import { queueDraft } from "./queueView";
import { joinMessage, type MessageText } from "@shared/plainNames";

/** What the queue editor holds, attachments aside. `sent`: the message as it was last saved from there, which may not have arrived. `refused`: it couldn't be held or saved. */
export type QueueEdit = ReturnType<typeof queueDraft> & { sent?: string; refused?: boolean };

/** Whether `edit` leaves the text of `item` as it is: saving ignores the space around it. */
function same(item: QueuedMessage, { quote, text }: QueueEdit): boolean {
  const was = queueDraft(item);
  return quote === was.quote && text.trim() === was.text.trim();
}

/** What's kept of an edit of `item`: "" when its text hasn't changed. */
function serialize(item: QueuedMessage, { quote, text, plainNames, sent, refused }: QueueEdit): string {
  return sent === undefined && same(item, { quote, text, plainNames }) ? "" : JSON.stringify({ original: item.text, sent, refused, quote, text, plainNames });
}

/** The unsaved text of queued messages left half edited, kept with the drafts. Attachments aren't (see drafts.ts). */
export class QueueEdits {
  constructor(private readonly store: DraftStore) {}

  /** Edits whose message's computer hasn't answered yet, and how many answers each waits for. They decide what to do with the text (see prune). */
  private readonly waiting = new Map<string, number>();

  /** Waits for the answer to holding `item` or saving it. */
  async answered(item: QueuedMessage, answer: Promise<unknown>): Promise<void> {
    const key = queueEditKey(item.threadId, item.id);
    const wait = (by: number) => void this.waiting.set(key, (this.waiting.get(key) ?? 0) + by);
    wait(1);
    try {
      await answer;
    } finally {
      wait(-1);
      if (!this.waiting.get(key)) this.waiting.delete(key);
    }
  }

  waits(item: QueuedMessage): boolean {
    return this.waiting.has(queueEditKey(item.threadId, item.id));
  }

  /** It couldn't be held or saved. What's kept of it by now is what the user would lose. */
  refused(item: QueuedMessage): void {
    const key = queueEditKey(item.threadId, item.id);
    const kept = this.store.get(key);
    if (kept) this.store.save(key, { text: JSON.stringify({ ...JSON.parse(kept), refused: true }) });
  }

  /** Forgets an edit that `item` has by now, though the answer to saving it was lost. */
  arrived(item: QueuedMessage): void {
    const key = queueEditKey(item.threadId, item.id);
    const kept = this.store.get(key);
    if (!kept) return;
    try {
      const edit = JSON.parse(kept);
      if (edit.sent?.trim() === item.text.trim() && same(item, edit)) this.forget(item);
    } catch {
      // Left for prune.
    }
  }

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

  /** Drops the edits of messages that have left the queue. Returns what they went without: what was typed after a save, or couldn't be saved. */
  prune(threadId: string, messageIds: readonly string[]): { quote: string; message: MessageText }[] {
    const waiting = [...this.waiting.keys()];
    return this.store.pruneQueueEdits(threadId, messageIds, waiting).flatMap((kept) => {
      try {
        const { sent, refused, quote, text, plainNames } = JSON.parse(kept);
        const newer = typeof sent === "string" && joinMessage([quote, text]).text.trim() !== sent.trim();
        return refused || newer ? [{ quote, message: { text, plainNames } }] : [];
      } catch {
        return [];
      }
    });
  }
}

export const queueEdits = new QueueEdits(drafts);
