import type { SnippetPart } from "@shared/types";

/** A search as the store runs it. */
export interface ParsedQuery {
  /** The FTS5 query for messages, built only from quoted words, so nothing the user types is read as syntax. */
  fts: string;
  /** Whether a thread's title matches. */
  title: (title: string) => boolean;
  /** Whether a link matches, by its ref or its title. */
  link: (ref: string, title: string | null) => boolean;
  /** Whether a word of a message is one the search matched it by, to show in its snippet. */
  word: (word: string) => boolean;
  /**
   * For a ref, whether a message the index matched really holds it: the index drops the "#", so it
   * finds "12 tests passed" for "#12".
   */
  message?: (text: string) => boolean;
}

const WORD = /[\p{L}\p{N}]+/gu;
const SHORT_REF = /^#\d+$/;
const FULL_REF = /^[\w.-]+\/[\w.-]+#\d+$|^[a-z][a-z0-9]*-\d+$/i;
/** More is a pasted paragraph, not a search; SQLite would refuse a query with ~1000 words. */
const MAX_WORDS = 32;
const MAX_WORD_LENGTH = 100;

/**
 * Text folded the way the message index's tokenizer (unicode61 remove_diacritics 2) folds it, so
 * titles and links match the way messages do: lowercased, without accents ("Über" is "uber").
 */
export function fold(text: string): string {
  // Most text is ASCII, which has no accents to strip; normalizing every word of every snippet adds up.
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7f]*$/.test(text) ? text.toLowerCase() : text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * What the user typed as a search; null when there's nothing to search for. Every word must appear:
 * anywhere in a title or link, and as the start of a word in a message, so results show up while
 * typing. A one-letter word must be a whole word in messages, since every word starts with some
 * letter and the index keeps prefixes of two and three. A query that is a whole ref ("#12",
 * "owner/repo#12", "ABC-123") is matched as one: a link's ref must be it ("#12" any repository's),
 * a title must hold it as a whole (not "#123"), and a message its words as a phrase.
 */
export function parseQuery(query: string): ParsedQuery | null {
  const q = fold(query.trim());
  const words = [...new Set(q.match(WORD) ?? [])].slice(0, MAX_WORDS).map((w) => w.slice(0, MAX_WORD_LENGTH));
  if (!words.length) return null;
  const quoted = (w: string) => `"${w}"`;
  if (SHORT_REF.test(q) || FULL_REF.test(q)) {
    // Messages say "#12" or link the PR's URL far more often than they spell out owner/repo#12.
    const phrase = (q.includes("#") ? q.slice(q.indexOf("#")) : q).match(WORD)!;
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const whole = new RegExp(`${/^\w/.test(q) ? "(?<!\\w)" : ""}${escape(q)}(?!\\w)`);
    // In a message, "#12" or its GitHub URL counts for any GitHub ref with that number.
    const number = q.includes("#") ? q.slice(q.indexOf("#") + 1) : null;
    const said = number ? new RegExp(`#${number}(?!\\w)|/(?:pull|issues)/${number}(?!\\w)`) : whole;
    return {
      fts: quoted(phrase.join(" ")),
      title: (title) => whole.test(fold(title)),
      link: (ref) => (SHORT_REF.test(q) ? fold(ref).endsWith(q) : fold(ref) === q),
      word: (word) => phrase.includes(fold(word)),
      message: (text) => said.test(fold(text)),
    };
  }
  const all = (text: string) => words.every((w) => text.includes(w));
  return {
    fts: words.map((w) => (w.length > 1 ? `${quoted(w)}*` : quoted(w))).join(" "),
    title: (title) => all(fold(title)),
    link: (ref, title) => all(fold(`${ref} ${title ?? ""}`)),
    word: (word) => {
      const w = fold(word);
      return words.some((q) => (q.length > 1 ? w.startsWith(q) : w === q));
    },
  };
}

/** How many words a snippet shows: a few before its first match, the rest after. */
const SNIPPET_WORDS = 24;
const SNIPPET_BEFORE = 6;

/**
 * The part of a message around the first word `isMatch` picks out, with the matching words marked,
 * on one line, and "…" where it was cut. Made here rather than with FTS5's snippet(), which takes
 * milliseconds a message for a prefix query.
 */
export function snippet(text: string, isMatch: (word: string) => boolean): SnippetPart[] {
  const words = [...text.matchAll(WORD)];
  const first = Math.max(0, words.findIndex((w) => isMatch(w[0])));
  const from = Math.max(0, Math.min(first - SNIPPET_BEFORE, words.length - SNIPPET_WORDS));
  const to = Math.min(words.length, from + SNIPPET_WORDS);
  const parts: SnippetPart[] = [];
  const push = (part: string, match: boolean) => {
    if (!part) return;
    const last = parts[parts.length - 1];
    if (last && last.match === match) last.text += part;
    else parts.push({ text: part, match });
  };
  let at = from > 0 ? words[from].index : 0;
  if (from > 0) push("…", false);
  for (let i = from; i < to; i++) {
    const w = words[i];
    push(text.slice(at, w.index), false);
    push(w[0], isMatch(w[0]));
    at = w.index + w[0].length;
  }
  push(to < words.length ? text.slice(at, words[to].index).trimEnd() + "…" : text.slice(at), false);
  // A snippet cuts through lines; one line reads better in a list.
  const line = parts.map((p) => ({ ...p, text: p.text.replace(/\s+/g, " ") }));
  if (line.length) {
    line[0].text = line[0].text.trimStart();
    line[line.length - 1].text = line[line.length - 1].text.trimEnd();
  }
  return line.filter((p) => p.text);
}
