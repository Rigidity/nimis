import { ownWords } from "@shared/messageRefs";
import type { StoredEvent } from "@shared/types";
import { threadNews } from "./parseThreadNews";
import type { Item } from "./timelineItems";
import { describeInput } from "./turnTrigger";

/**
 * A turn can read several inputs. Keep the first, even when it's automation, until we
 * know which ones it answered. A steer left for the next turn can then start that turn.
 * Older providers leave out answers and settle all outstanding inputs together.
 */
export function turnStarts(events: readonly StoredEvent[]): Set<string> {
  const starts = new Set<string>();
  let pending: { key: string; uuid?: string }[] = [];
  const finish = (answers?: string[], skip = false) => {
    const ids = answers && new Set(answers);
    const first = pending.find(m => !ids || !m.uuid || ids.has(m.uuid));
    if (first && !skip) starts.add(first.key);
    pending = ids ? pending.filter(m => m.uuid && !ids.has(m.uuid)) : [];
  };
  for (const { seq, event } of events) {
    switch (event.kind) {
      case "user":
        if (!event.requeued) pending.push({ key: String(seq), uuid: event.uuid });
        break;
      case "turn-end":
        if (!event.agent) finish(event.answers, event.unstarted);
        break;
      case "error":
        if (event.during === "setup" || event.cutOff || event.closes) finish(event.closes, event.during === "setup");
        break;
      case "resumed":
      case "new-session":
      case "provider-switched":
      case "rolled-back":
      case "handoff":
        finish();
        break;
    }
  }
  finish();
  return starts;
}

export interface TurnEntry {
  key: string;
  at?: number;
  other: boolean;
  preview: string;
}

/** Never infer authorship from the message body, including a pasted sender note. */
export function turnEntries(items: readonly Item[], starts: ReadonlySet<string>, includeThreads: boolean): TurnEntry[] {
  const entries: TurnEntry[] = [];
  for (const item of items) {
    if (item.kind !== "user" || !starts.has(item.key) || item.restored || item.unread ||
        item.fromNimis || item.scheduled || item.watchUpdates || item.dashboardAnswers) continue;
    const other = !item.fromUser && !item.directEdit;
    if (other && !(includeThreads && item.delegatedBy)) continue;
    const card = describeInput(item);
    const body = card?.kind === "message" ? card.body : item.text;
    const preview = ownWords(body).trim() || item.attachments?.map(a => a.name).join(", ") || "Message";
    entries.push({ key: item.key, at: item.at, other, preview: preview.slice(0, 240) });
  }
  return entries.reverse();
}

/** Search the main chat's messages, independent of the turn filter and mounted rows. */
export function chatText(item: Item): string {
  if (item.kind === "assistant-text") {
    if (!item.optionalQuestions) return item.text;
    return [item.text, ...item.optionalQuestions.flatMap(q => [q.title, ...(q.options ?? [])])].join("\n");
  }
  if (item.kind !== "user") return "";
  if (threadNews(item)) return item.text;
  const card = describeInput(item);
  if (card?.kind === "notice") return item.text;
  return card?.body ?? item.text;
}

export interface ChatMatch {
  key: string;
  text: string;
  offset: number;
  occurrence: number;
  query: string;
}

/** Literal, case-insensitive matches. Store offsets per block instead of an object per letter. */
export function findInChat(items: readonly Item[], query: string) {
  const rows: { key: string; text: string; offsets: number[]; start: number }[] = [];
  let count = 0;
  if (query) {
    const pattern = literalPattern(query);
    for (const item of items) {
      const text = chatText(item);
      if (!text) continue;
      const offsets = Array.from(text.matchAll(pattern), m => m.index);
      if (!offsets.length) continue;
      rows.push({ key: item.key, text, offsets, start: count });
      count += offsets.length;
    }
  }
  return {
    count,
    at(index: number): ChatMatch | undefined {
      const row = rows.findLast(row => row.start <= index);
      if (!row || index >= count) return;
      const occurrence = index - row.start;
      return { key: row.key, text: row.text, offset: row.offsets[occurrence], occurrence, query };
    },
  };
}

export const literalPattern = (query: string) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");

export type MatchTarget = Pick<ChatMatch, "key" | "query" | "occurrence">;

/** A rendered match can run through several spans (links or code highlighting).
 * Leave React's DOM and the reader's own selection alone. */
export function matchRange(element: HTMLElement, match: MatchTarget): Range | undefined {
  const body = element.querySelector("[data-quotable]") ?? element;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: { node: Node; start: number }[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push({ node, start: text.length });
    text += node.textContent;
  }
  let n = 0;
  for (const hit of text.matchAll(literalPattern(match.query))) {
    if (n++ !== match.occurrence) continue;
    const end = hit.index + hit[0].length;
    const a = nodes.findLast(part => part.start <= hit.index)!;
    const b = nodes.findLast(part => part.start < end)!;
    const range = new Range();
    range.setStart(a.node, hit.index - a.start);
    range.setEnd(b.node, end - b.start);
    if (range.getClientRects().length) return range;
  }
}
