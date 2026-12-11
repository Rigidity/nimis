import { isSettingUp, needsAttention, type Thread } from "@shared/types";

/** What's running across every thread right now, and which threads are waiting on the user. */
export interface Activity {
  /**
   * Threads doing anything: setting up, working on a turn, or running subagents. One waiting for an
   * approval isn't, unless its subagents are: it's waiting on the user, so it's listed under `attention`.
   */
  running: Thread[];
  /** Threads whose own agent (the Claude Code session) is working on a turn, not waiting for an approval. */
  agents: number;
  /** Subagents running in every thread together. */
  subagents: number;
  /** Threads waiting on the user, oldest first: the one that has waited longest is the one to open next. */
  attention: Thread[];
}

/** When a thread started needing the user; one waiting on an approval has no stored time, so its last update stands in. */
function attentionSince(thread: Thread): number {
  return thread.attentionAt ?? thread.updatedAt;
}

/**
 * Whether a thread is waiting on the user, unless it's the one in front of them (`isSeen`), which never
 * is. Nor is one whose turn is over but whose `subagents` still run: it isn't done until they report back.
 */
export function waitingOnUser(thread: Thread, isSeen: (t: Thread) => boolean, subagents = 0): boolean {
  return needsAttention(thread) && !isSeen(thread) && !(thread.status === "idle" && subagents > 0);
}

/** `isSeen` picks out the thread in front of the user, which doesn't wait on them whatever it last did. */
export function activity(threads: Thread[], subagents: Readonly<Record<string, number>>, isSeen: (t: Thread) => boolean = () => false): Activity {
  const running = threads.filter((t) => t.status === "running" || isSettingUp(t.status) || (subagents[t.id] ?? 0) > 0);
  return {
    running,
    agents: threads.filter((t) => t.status === "running").length,
    subagents: threads.reduce((n, t) => n + (subagents[t.id] ?? 0), 0),
    attention: threads.filter((t) => waitingOnUser(t, isSeen, subagents[t.id])).sort((a, b) => attentionSince(a) - attentionSince(b)),
  };
}

/** "thread", "threads". */
export function plural(n: number, noun: string): string {
  return n === 1 ? noun : `${noun}s`;
}

/** "1 thread", "3 threads". */
export function count(n: number, noun: string): string {
  return `${n} ${plural(n, noun)}`;
}
