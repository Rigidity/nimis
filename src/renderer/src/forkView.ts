// How a thread's forks and the thread it was forked from are shown. Kept free of React so it can be
// unit tested.

import { assistantText, type StoredEvent, type Thread } from "@shared/types";

/** A fork of the thread on screen: `seq` is the reply it was forked after. */
export type ForkRef = { id: string; title: string; seq: number };

/**
 * The thread a fork came from (null for a thread that isn't one, "deleted" when it's gone, with the
 * reply it was forked after), and the thread's own forks, oldest first.
 */
export type ThreadFamily = {
  parent: { id: string; title: string; seq: number } | "deleted" | null;
  forks: ForkRef[];
};

export function threadFamily(threads: readonly Thread[], thread: Thread): ThreadFamily {
  const origin = thread.forkedFrom;
  const parentThread = origin ? threads.find((t) => t.id === origin.threadId) : undefined;
  const parent = !origin ? null : parentThread ? { id: parentThread.id, title: parentThread.title, seq: origin.seq } : "deleted";
  const forks = threads
    .filter((t) => t.forkedFrom?.threadId === thread.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((t) => ({ id: t.id, title: t.title, seq: t.forkedFrom!.seq }));
  return { parent, forks };
}

/** The forks taken from each reply, by its seq. */
export function forksByReply(forks: readonly ForkRef[]): Map<number, ForkRef[]> {
  const by = new Map<number, ForkRef[]>();
  for (const fork of forks) by.set(fork.seq, [...(by.get(fork.seq) ?? []), fork]);
  return by;
}

/** The text of the reply stored at `seq`, or null if there's none there. */
export function replyText(events: readonly StoredEvent[], seq: number): string | null {
  const event = events.find((e) => e.seq === seq)?.event;
  return (event?.kind === "sdk" && assistantText(event.message, "\n\n").trim()) || null;
}

/**
 * Where the timeline shows Fork and a reply's forks: the last text row of each reply a fork can start
 * from (a reply with several text blocks has a row for each, keyed "<seq>.<block>"). By row key, the
 * reply's seq.
 */
export function forkAnchors(items: readonly { kind: string; key: string }[], forkSeqs: ReadonlySet<number>): Map<string, number> {
  const last = new Map<number, string>();
  for (const item of items) {
    const seq = Number.parseInt(item.key, 10);
    if (item.kind === "assistant-text" && forkSeqs.has(seq)) last.set(seq, item.key);
  }
  return new Map([...last].map(([seq, key]) => [key, seq]));
}
