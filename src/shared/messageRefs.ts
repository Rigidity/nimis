// References to a message: the text "Copy reference" puts on the clipboard and the block a reply starts
// with. Both are ordinary message text, so they last through drafts, the queue, edits and new sessions,
// read well anywhere, and tell the agent which message is meant. The renderer shows them as chips and quotes.

import { namePrefix } from "./plainNames";
import { withoutMentions } from "./mentions";

export interface MessageRef {
  threadId: string;
  /** The event the message is stored in, or null for something on the dashboard, which Nimis describes. */
  seq: number | null;
  /** The thread's title when it was quoted. */
  title: string;
  /** Who wrote it: USER_AUTHOR, an agent's name… */
  author: string;
  /** When it was sent (see refTime). */
  sent: string;
  /** What it says, or the part quoted. */
  text: string;
}

export const USER_AUTHOR = "the user";
export const DASHBOARD_AUTHOR = "the dashboard";

/** The most of a message a copied reference and a reply quote. The agent can read the rest. */
export const REF_CHARS = 500;
export const REPLY_CHARS = 2000;

const SOURCE = String.raw`([^“”[\]\n]+) in “([^“”\n]*)”, ([^“”\n]+?)`;
const PLACE = String.raw`\(Nimis thread ([\w-]+), seq (\d{1,15})\)\]`;
const REFERENCE = new RegExp(String.raw`\[Message from ${SOURCE}: “([^“”\n]*)” ${PLACE}`, "g");
const REPLY = new RegExp(String.raw`^\[Replying to ${SOURCE} \(Nimis thread ([\w-]+), (?:seq (\d{1,15})|dashboard)\)\]((?:\n>[^\n]*)+)(?:\n\n|$)`);

/** When a message was sent, with the year: a reference can be read long after it was copied. */
export function refTime(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** Undoes the spaces plain puts inside a word, which would split a key or a password for clip and the screening of secrets. */
export const unsplit = (text: string) => text.replace(/(\$) (?=[\w:-])|(ultra) (?=think)/gi, "$1$2");

/**
 * The start of `text`, never half of a character, nor part of a long word or a URL: the start of a key
 * or a password wouldn't be recognized as one (see credentialMarkers.ts).
 */
function clip(quoted: string, max: number): string {
  const text = unsplit(quoted);
  if (text.length <= max) return text;
  let end = max - 1;
  const kept = /[!-~]*$/.exec(text.slice(0, end))![0];
  const word = kept + /^[!-~]*/.exec(text.slice(end))![0];
  if (word.length >= 32 || word.includes("://")) end -= kept.length;
  return `${text.slice(0, end).replace(/[\ud800-\udbff]$/, "").trimEnd()}…`;
}

/**
 * Quoted text, or an agent's, to send as plain text to any provider. Codex takes a $ before a name for one of the user's
 * own skills wherever it is, and an @ that starts a link's text for a plugin. Claude Code takes the word
 * "ultrathink" anywhere for the user's own request. Those get a space too, which unsplit has to undo when
 * it's inside a word.
 */
export const plain = (text: string) =>
  withoutMentions(text).replace(namePrefix, "$& ").replace(/(?<=\[)@(?=[\w:-])/g, "$& ").replace(/ultra(?=think)/gi, "$& ");

/** On one line, without the quotation marks that end a title or an excerpt. */
export const oneLine = (text: string) => text.replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

const source = (ref: MessageRef) => `${ref.author} in “${plain(oneLine(ref.title))}”, ${ref.sent}`;
const place = (ref: MessageRef) => `(Nimis thread ${ref.threadId}, ${ref.seq === null ? "dashboard" : `seq ${ref.seq}`})]`;

/** A message as a line of text to paste anywhere. */
export function referenceText(ref: MessageRef): string {
  return `[Message from ${source(ref)}: “${plain(clip(oneLine(ref.text), REF_CHARS))}” ${place(ref)}`;
}

/** Text as a Markdown quote. */
export const quoteLines = (text: string) => text.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");

/** What a reply to a message starts with: whose it is and where, then the quote, in full if `whole`. */
export function replyBlock(ref: MessageRef, whole = false): string {
  const quoted = plain(clip(ref.text.replace(/\r\n?/g, "\n").trim(), whole ? Infinity : REPLY_CHARS));
  return `[Replying to ${source(ref)} ${place(ref)}\n${quoteLines(quoted)}`;
}

/** A message's text as the reply block it starts with, if it does, and the rest. */
export function splitReply(text: string): { block: string; reply: MessageRef | null; text: string } {
  const m = REPLY.exec(text);
  if (!m) return { block: "", reply: null, text };
  const [all, author, title, sent, threadId, seq, quote] = m;
  const quoted = quote.slice(1).split("\n").map((line) => line.replace(/^> ?/, "")).join("\n");
  return { block: all.trimEnd(), reply: { author, title, sent, threadId, seq: seq === undefined ? null : Number(seq), text: quoted }, text: text.slice(all.length) };
}

/** Splits text into plain text and the references copied into it. */
export function textWithRefs(text: string): (string | MessageRef)[] {
  const parts: (string | MessageRef)[] = [];
  let at = 0;
  for (const m of text.matchAll(REFERENCE)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    const [all, author, title, sent, quoted, threadId, seq] = m;
    parts.push({ author, title, sent, text: quoted, threadId, seq: Number(seq) });
    at = m.index + all.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Every message a message quotes: the one it replies to, then the ones it references. */
export function messageRefs(text: string): MessageRef[] {
  const { reply, text: rest } = splitReply(text);
  return [...(reply ? [reply] : []), ...textWithRefs(rest).filter((part) => typeof part !== "string")];
}

/** A reply: the block it starts with (or "") and the user's text. */
export const joinReply = (block: string, text: string) => [block, text].filter(Boolean).join("\n\n");

/**
 * A message's own words: without the reply block it starts with, and with `quoted` for each reference
 * ("" for reading what it asks for).
 * What those quote stays out of titles and further quotes, which don't say whose it is: it can come from
 * a thread hidden from linked desktops, and only a reference names its thread.
 */
export const ownWords = (text: string, quoted = "[quoted message]") => splitReply(text).text.replace(REFERENCE, quoted);

/** A message with at most `max` characters of each message it quotes, for a preview with room for its own words. */
export function shortQuotes(text: string, max = 100): string {
  const { reply, text: rest } = splitReply(text);
  const short = (ref: MessageRef) => ({ ...ref, text: clip(ref.text, max) });
  return joinReply(reply ? replyBlock(short(reply)) : "", textWithRefs(rest).map((part) => (typeof part === "string" ? part : referenceText(short(part)))).join(""));
}

/** `text` with `note` in place of each message quoted from a thread `hidden` picks out, and `dashboard` in place of a quote from there, if given. */
export function withoutHiddenRefs(text: string, hidden: (threadId: string) => boolean, note: string, dashboard?: string): string {
  const { block, reply } = splitReply(text);
  const instead = reply && (hidden(reply.threadId) ? note : reply.seq === null ? dashboard : undefined);
  const kept = instead ? instead + text.slice(block.length) : text;
  return kept.replace(REFERENCE, (all: string, _author, _title, _sent, _quoted, threadId: string) => (hidden(threadId) ? note : all));
}
