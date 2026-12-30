import type { Nodes } from "hast";
import { CALLOUT_LABELS, type CalloutKind } from "@shared/callouts";
import { parseChatBlock, parseChatBlocks } from "./lib/markdownPlugins";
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
  let pending: { key?: string; uuid?: string }[] = [];
  const finish = (answers?: string[], skip = false) => {
    const ids = answers && new Set(answers);
    const first = pending.find(m => !ids || !m.uuid || ids.has(m.uuid));
    if (first?.key && !skip) starts.add(first.key);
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
        // A crashed background report has no input IDs to close. Drop its placeholder only.
        else if (pending.length === 1 && !pending[0].key && !pending[0].uuid) pending = [];
        break;
      case "reply":
        // A session can start its own turn to report a background task. A later steer
        // doesn't start it, even when it is the only input named by the result.
        if (!event.agent && event.blocks.length && !pending.length) pending.push({});
        break;
      case "resumed": {
        // Resent messages keep their original rows but follow the hidden resume note.
        if (!event.uuid) break;
        finish(event.covers);
        const resent = new Set(event.resends);
        const later = pending.filter(m => m.uuid && resent.has(m.uuid));
        pending = pending.filter(m => !m.uuid || !resent.has(m.uuid));
        pending.push({ uuid: event.uuid }, ...later);
        break;
      }
      case "new-session":
      case "provider-switched":
      case "rolled-back":
      case "handoff":
        // A lost session is replaced after recording the input that starts its successor.
        if (event.kind === "handoff" && event.lost) break;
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
        item.fromNimis || item.scheduled || item.watchUpdates || (item.dashboardAnswers && !item.directEdit)) continue;
    const other = !item.fromUser && !item.directEdit;
    if (other && !(includeThreads && item.delegatedBy)) continue;
    const preview = ownWords(chatText(item)).trim() || item.attachments?.map(a => a.name).join(", ") || "Message";
    entries.push({ key: item.key, at: item.at, other, preview: preview.slice(0, 240) });
  }
  return entries.reverse();
}

// Use the same sanitized tree as the chat and image gallery. Inline markup can split
// a word, while paragraphs and table cells need a boundary. Keep code verbatim.
function visibleReply(node: Nodes, code = false): string {
  if (node.type === "text") return code ? node.value : node.value.replace(/\r?\n/g, " ");
  if (!("children" in node)) return "";
  const tag = node.type === "element" ? node.tagName : "";
  const text = node.children.map(child => visibleReply(child, code || tag === "pre" || tag === "code")).join("");
  if (node.type === "element" && tag === "nimis-callout") {
    return CALLOUT_LABELS[node.properties.kind as CalloutKind] + "\n" + text;
  }
  return /^(br|hr|p|div|section|article|h[1-6]|li|tr|td|th|pre|blockquote|details|summary)$/.test(tag)
    ? "\n" + text + "\n" : text;
}

function replyText(markdown: string, replies?: Map<string, string>) {
  const cached = replies?.get(markdown);
  if (cached !== undefined) return cached;
  const text = /^(?: {4}| {0,3}(?:#|[-+]|\d+[.)]))|[<>&*_~`\[\\\n]/.test(markdown)
    ? parseChatBlocks(markdown).map(block => visibleReply(parseChatBlock(block)).trim()).join("\n")
    : markdown;
  replies?.set(markdown, text);
  return text;
}

/** Yield between batches of Markdown so typing and scrolling still work on the first search.
 * The cache belongs to this view. New events and a changed query can reuse completed work. */
export async function prepareChat(items: readonly Item[], replies: Map<string, string>, signal: AbortSignal) {
  let start = performance.now();
  for (const item of items) {
    if (signal.aborted) return;
    if (item.kind !== "assistant-text" || replies.has(item.text)) continue;
    replyText(item.text, replies);
    if (performance.now() - start >= 6) {
      await new Promise(resolve => setTimeout(resolve, 0));
      start = performance.now();
    }
  }
}

/** Search the main chat's messages, independent of the turn filter and mounted rows. */
export function chatText(item: Item): string {
  return searchableText(item);
}

function searchableText(item: Item, replies?: Map<string, string>): string {
  if (item.kind === "assistant-text") {
    const text = replyText(item.text, replies);
    if (!item.optionalQuestions) return text;
    return [text, ...item.optionalQuestions.flatMap(q => [q.title, ...(q.options ?? [])])].join("\n");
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
  occurrences: number;
}

/** Literal, case-insensitive matches. Store offsets per block instead of an object per letter. */
export function findInChat(items: readonly Item[], query: string, replies = new Map<string, string>()) {
  const rows: { key: string; text: string; offsets: number[]; start: number }[] = [];
  let count = 0;
  if (query) {
    const pattern = literalPattern(query);
    for (const item of items) {
      const text = searchableText(item, replies);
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
      return { key: row.key, text: row.text, offset: row.offsets[occurrence], occurrence, occurrences: row.offsets.length, query };
    },
  };
}

const literalPattern = (query: string) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");

export type MatchTarget = Pick<ChatMatch, "key" | "query" | "occurrence" | "occurrences">;

/** A rendered match can run through several spans (links or code highlighting).
 * Leave React's DOM and the reader's own selection alone. */
export function matchRange(element: HTMLElement, match: MatchTarget): Range | undefined {
  const body = element.querySelector("[data-quotable]") ?? element;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: { node: Node; start: number }[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // Streamdown adds the language label and toolbar outside the indexed code.
    if (node.parentElement?.closest('[data-streamdown="code-block-header"], [data-streamdown="code-block-actions"]')) continue;
    nodes.push({ node, start: text.length });
    const value = node.textContent ?? "";
    text += element.hasAttribute("data-source") && !node.parentElement?.closest("pre,code")
      ? value.replace(/\n/g, " ") : value;
  }
  // A chip or collapsed card can replace part of the text. In that case keep
  // the highlighted excerpt alone instead of pointing at the wrong occurrence.
  const hits = Array.from(text.matchAll(literalPattern(match.query)), m => m.index);
  if (hits.length !== match.occurrences) return;
  const start = hits[match.occurrence];
  const end = start + match.query.length;
  const a = nodes.findLast(part => part.start <= start)!;
  const b = nodes.findLast(part => part.start < end)!;
  const range = new Range();
  range.setStart(a.node, start - a.start);
  range.setEnd(b.node, end - b.start);
  if (range.getClientRects().length) return range;
}
