import { type SearchResult, type Thread, threadMatched } from "@shared/types";

export type ThreadState = "open" | "snoozed" | "settled";

/** Where a thread sits in the sidebar: its project's threads, or the Snoozed or Settled group. */
export function threadState(thread: Pick<Thread, "settledAt" | "snoozedUntil">): ThreadState {
  return thread.settledAt !== null ? "settled" : thread.snoozedUntil !== null ? "snoozed" : "open";
}

export const STATE_LABEL: Record<ThreadState, string> = { open: "Open", snoozed: "Snoozed", settled: "Settled" };

/**
 * The message to open a result at: none when the thread itself matched (its title or a link), so it
 * opens as it was left; else its best matching message.
 */
export function resultMessage(result: SearchResult): number | null {
  return threadMatched(result) ? null : (result.hits[0]?.seq ?? null);
}

/** The results whose thread still exists, as it is now. */
export function liveResults(results: SearchResult[], threads: Thread[]): { result: SearchResult; thread: Thread }[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  return results.flatMap((result) => {
    const thread = byId.get(result.threadId);
    return thread ? [{ result, thread }] : [];
  });
}
