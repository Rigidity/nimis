import type { BackendEvent } from "./types";

// A thread's streaming text goes out whole, many times a second. Over the network to a paired device,
// each event carries only what was added since the last one: remote.ts packs it and httpBridge.ts puts
// it back together, so the page still gets the whole text.

type PartialEvent = Extract<BackendEvent, { type: "thread-partial" }>;
/** With `added`, `text` goes on from what was sent before it; without, it's whole. */
export type SentEvent = BackendEvent | (PartialEvent & { added: true });

/** What to send for `event` on a stream that was last sent `texts`, by thread id. */
export function packPartial(texts: Map<string, string>, event: PartialEvent): SentEvent {
  const { threadId, text } = event;
  const before = texts.get(threadId);
  if (text === null) texts.delete(threadId);
  else texts.set(threadId, text);
  return text !== null && before && text.startsWith(before) ? { ...event, text: text.slice(before.length), added: true } : event;
}

/** The event packPartial was given. `texts` is what this end has received, by thread id. */
export function unpackPartial(texts: Map<string, string>, event: SentEvent): BackendEvent {
  if (event.type !== "thread-partial") return event;
  const { added, ...partial } = event as PartialEvent & { added?: true };
  if (added) partial.text = (texts.get(partial.threadId) ?? "") + partial.text;
  if (partial.text === null) texts.delete(partial.threadId);
  else texts.set(partial.threadId, partial.text);
  return partial;
}
