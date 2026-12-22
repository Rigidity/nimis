// What a linked desktop may see of this one. A thread hidden from other computers (see
// hiddenFromComputers) isn't there for them: it's left out of every list, refused by id, and taken out
// of what Nimis itself writes about it in threads that are visible. pairedThreads.ts, pairedAgents.ts
// and desktops.ts all go through here. Phones connected to this computer come in through remote.ts, with
// credentials of their own, and see hidden threads as usual.
//
// Text an agent or the user wrote is left alone: only what Nimis supplies is covered.

import type { ApprovalRequest, ReplyBlock, Schedule, StoredEvent, Thread, ThreadEvent, ThreadQueue, ToolResult } from "@shared/types";
import type { PrAssignment } from "@shared/workDecision";
import type { WatchDisplay } from "@shared/watchUpdate";
import { parseSenderNote } from "@shared/threadRefs";
import { BRIEFING_CONTEXT_START } from "./briefing";
import type { Store } from "./db";
import { frameWatchNote, isNimisNote, watchNoteLines } from "@shared/watchNote";

type DesktopStore = Pick<Store, "isHiddenFromComputers" | "isPrivateHome" | "hasHiddenThreads" | "getThread" | "toolCallInput">;
export type EventContent = Pick<StoredEvent, "threadId" | "seq" | "event">;

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Stands for a hidden thread wherever something must be said. */
export const HIDDEN_NOTE = "About a thread hidden from this computer.";
const HIDDEN_UPDATE = `From Nimis: ${HIDDEN_NOTE}`;
const NIMIS_TOOL = "mcp__nimis__";

export class DesktopView {
  constructor(private readonly store: DesktopStore) {}

  /** Whether an id (a thread's, or a private assistant home's) must not be known elsewhere. */
  hidden = (id: unknown): boolean => typeof id === "string" && (this.store.isHiddenFromComputers(id) || this.store.isPrivateHome(id));

  /** Whether `value` names a hidden thread anywhere in it. */
  mentions(value: unknown): boolean {
    if (value === undefined || !this.store.hasHiddenThreads()) return false;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return (text.match(ID) ?? []).some((id) => this.hidden(id.toLowerCase()));
  }

  thread(t: Thread): Thread {
    if (t.hideFromComputers === null && !this.hidden(t.parentId) && !this.hidden(t.forkedFrom?.threadId) && !t.watchedThreadIds?.some(this.hidden)) return t;
    return {
      ...t,
      // Whether it was ever hidden is this computer's business.
      hideFromComputers: null,
      parentId: this.hidden(t.parentId) ? null : t.parentId,
      forkedFrom: this.hidden(t.forkedFrom?.threadId) ? null : t.forkedFrom,
      ...(t.watchedThreadIds && { watchedThreadIds: t.watchedThreadIds.filter((id) => !this.hidden(id)) }),
    };
  }

  /** A record by thread id, without hidden threads. */
  byThread<T>(all: Record<string, T>): Record<string, T> {
    return Object.fromEntries(Object.entries(all).filter(([id]) => !this.hidden(id)));
  }

  threads(all: Thread[]): Thread[] {
    return all.filter((t) => !this.hidden(t.id)).map((t) => this.thread(t));
  }

  approvals(all: ApprovalRequest[]): ApprovalRequest[] {
    return all.filter((r) => !this.hidden(r.threadId)).map((r) => this.approval(r));
  }

  approval(r: ApprovalRequest): ApprovalRequest {
    return r.toolName.startsWith(NIMIS_TOOL) && this.mentions(r.input) ? { ...r, input: { note: HIDDEN_NOTE } } : r;
  }

  queue(q: ThreadQueue): ThreadQueue {
    return this.mentions(q) ? { ...q, items: q.items.map((item) => ({ ...item, text: this.messageText(item.text) })) } : q;
  }

  events(all: StoredEvent[]): StoredEvent[] {
    return this.store.hasHiddenThreads() ? all.map((e) => this.event(e)) : all;
  }

  event<T extends EventContent>(e: T): T {
    if (!this.store.hasHiddenThreads()) return e;
    const event = this.content(e);
    return event === e.event ? e : { ...e, event };
  }

  /** A message Nimis put together: a report on watched threads, or another thread's message and its sender. */
  messageText(text: string): string {
    if (!this.mentions(text)) return text;
    // What a scheduled follow-up adds to its prompt (see Scheduler.checkReady).
    text = text.replace(/(\n\nScheduled follow-up for )thread ([0-9a-f-]{36})(?=\.)/g, (all, lead: string, id: string) =>
      this.hidden(id) ? `${lead}a thread hidden from this computer` : all);
    const note = parseSenderNote(text);
    if (note && this.hidden(note.senderId)) return this.messageText(note.text);
    if (text.includes(BRIEFING_CONTEXT_START)) return this.briefing(text);
    if (!isNimisNote(text)) return text;
    const lines = watchNoteLines(text)?.filter((line) => !this.mentions(line)).map((line) => line.slice(2));
    return lines?.length ? frameWatchNote(lines) : HIDDEN_UPDATE;
  }

  /** A briefing's prompt without its entries on hidden threads: a "- " line and the indented ones under it. */
  private briefing(text: string): string {
    const start = text.indexOf(BRIEFING_CONTEXT_START);
    let dropping = false;
    const kept = text.slice(start).split("\n").filter((line) => {
      if (!line.startsWith("  ")) dropping = line.startsWith("- ") && this.mentions(line);
      return !dropping;
    });
    return text.slice(0, start) + kept.join("\n");
  }

  private content({ threadId, seq, event }: EventContent): ThreadEvent {
    switch (event.kind) {
      case "user": {
        const lead = this.hidden(event.delegatedBy);
        const text = event.fromUser ? event.text : event.fromNimis && this.mentions(event.text) && !isNimisNote(event.text) ? HIDDEN_UPDATE : this.messageText(event.text);
        const rows = event.watchUpdates?.filter((row: WatchDisplay) => !this.mentions(row));
        if (!lead && text === event.text && rows?.length === event.watchUpdates?.length) return event;
        const { delegatedBy, watchUpdates, ...rest } = event;
        return { ...rest, text, ...(delegatedBy && !lead && { delegatedBy }), ...(rows?.length && { watchUpdates: rows }) };
      }
      case "auto-answered":
        return this.hidden(event.byThread) ? { ...event, byThread: "hidden" } : event;
      case "reply":
        return event.blocks.some((b) => this.hidesCall(b))
          ? { ...event, blocks: event.blocks.map((b) => (this.hidesCall(b) ? { ...b, input: { note: HIDDEN_NOTE } } : b)) } : event;
      case "tool-results": {
        const results = event.results.map((r) => this.toolResult(threadId, seq, r));
        return results.some((r, i) => r !== event.results[i]) ? { ...event, results } : event;
      }
      case "setup": {
        const text = this.hidden(this.store.getThread(threadId)?.forkedFrom?.threadId)
          ? event.text.replace(/^Forked from “[\s\S]*”\./, "Forked from a thread hidden from this computer.") : event.text;
        return text === event.text ? event : { ...event, text };
      }
      case "error":
        return this.mentions(event.text) ? { ...event, text: HIDDEN_NOTE } : event;
      default:
        return event;
    }
  }

  private hidesCall(block: ReplyBlock): boolean {
    return block.type === "tool" && block.name.startsWith(NIMIS_TOOL) && this.mentions(block.input);
  }

  /** A Nimis tool's answer, when it names a hidden thread or the call asked about one (whose answer may not repeat its id). */
  private toolResult(threadId: string, seq: number, r: ToolResult): ToolResult {
    const call = this.store.toolCallInput(threadId, r.toolId, seq);
    if (call && !call.name.startsWith(NIMIS_TOOL)) {
      const text = r.text.replace(/(Answer from watching thread |Denied by the thread watching this one \()([0-9a-f-]{36})/g,
        (all, lead: string, id: string) => (this.hidden(id) ? `${lead}hidden` : all));
      return text === r.text ? r : { ...r, text };
    }
    if (!call || (!this.mentions(r.text) && !this.mentions(call.input))) return r;
    const { images: _images, ...rest } = r;
    return { ...rest, text: HIDDEN_NOTE };
  }

  hidesSchedule(s: Pick<Schedule, "threadId" | "creatorId" | "route">): boolean {
    return this.hidden(s.threadId) || this.hidden(s.creatorId) || this.hidden(s.route?.primaryId);
  }

  assignments(all: PrAssignment[]): PrAssignment[] {
    return all.filter((w) => !this.hidden(w.ownerId)).flatMap((w) => {
      const threadIds = w.threadIds.filter((id) => !this.hidden(id));
      return threadIds.length === w.threadIds.length ? [w] : threadIds.length ? [{ ...w, threadIds }] : [];
    });
  }
}
