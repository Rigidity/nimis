// How a thread's forks and the thread it was forked from are shown. Kept free of React so it can be
// unit tested.

import type { StoredEvent, Thread } from "@shared/types";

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
  const content = event?.kind === "sdk" ? (event.message as { message?: { content?: unknown } }).message?.content : undefined;
  if (!Array.isArray(content)) return null;
  const text = content
    .flatMap((b: { type?: unknown; text?: unknown }) => (b?.type === "text" && typeof b.text === "string" ? [b.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
  return text || null;
}
