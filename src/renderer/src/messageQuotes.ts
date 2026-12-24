// What Reply and Copy reference quote: a message in the timeline, or the part of it that's selected.

import { ownWords, type MessageRef, refTime, USER_AUTHOR } from "@shared/messageRefs";
import { agentName } from "@shared/providers";
import { importedMessage, replyText, type StoredEvent } from "@shared/types";
import { describeInput } from "./turnTrigger";

/** The agent that wrote the reply at `seq`: `current` unless the thread has moved between providers since. */
function agentAt(events: readonly StoredEvent[], seq: number, current: string): string {
  for (const { seq: at, event } of events) {
    // A rollback says so too when it changed provider.
    if (at > seq && (event.kind === "provider-switched" || event.kind === "rolled-back") && event.from) return agentName(event.from.provider);
  }
  return current;
}

/** A reference to the message stored at `seq`, quoting `selected` or else all it says; null if there's no such message. */
export function quoteMessage(
  { threadId, title, agent, events }: { threadId: string; title: string; agent: string; events: readonly StoredEvent[] },
  seq: number,
  selected: string | null,
): MessageRef | null {
  const stored = events.find((e) => e.seq === seq);
  if (!stored) return null;
  const event = importedMessage(stored.event);
  const ref = { threadId, title, seq };
  if (event.kind === "reply") {
    return { ...ref, author: agentAt(events, seq, agent), sent: refTime(stored.at), text: ownWords(selected ?? replyText(event, "\n\n")) };
  }
  if (event.kind !== "user") return null;
  if (event !== stored.event) return { ...ref, author: "the imported session", sent: refTime(stored.at), text: ownWords(selected ?? event.text) };
  const card = describeInput(event);
  const own = event.fromUser || event.directEdit;
  const text = ownWords(selected ?? (card?.kind === "message" ? card.body : event.text)) || `Attached: ${event.attachments?.map((a) => a.name).join(", ")}`;
  return { ...ref, author: own ? USER_AUTHOR : card ? "another thread" : "an unknown sender", sent: refTime(event.sentAt ?? stored.at), text };
}

/** The text selected within `el`, or null for none. A selection running past it counts only as far as it's inside. */
export function selectedWithin(el: Element | null | undefined): string | null {
  const selection = window.getSelection();
  if (!el || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(el)) return null;
  if (el.contains(range.commonAncestorContainer)) return selection.toString().trim() || null;
  const inside = range.cloneRange();
  if (!el.contains(range.startContainer)) inside.setStart(el, 0);
  if (!el.contains(range.endContainer)) inside.setEnd(el, el.childNodes.length);
  // Only a selection's own text has the line breaks between paragraphs, so it's narrowed for a moment.
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  selection.removeAllRanges();
  selection.addRange(inside);
  const text = selection.toString().trim();
  selection.setBaseAndExtent(anchorNode!, anchorOffset, focusNode!, focusOffset);
  return text || null;
}
