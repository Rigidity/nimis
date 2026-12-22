import { isSettingUp, needsAttention, type TaskCounts, type Thread } from "@shared/types";

/** What's running across every thread right now, and which threads are waiting on the user. */
export interface Activity {
  /**
   * Threads doing anything: setting up, working on a turn, or running subagents or other background
   * tasks. One waiting for an approval isn't, unless those are: it's waiting on the user, so it's
   * listed under `attention`.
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

/** How many of a thread's tasks count as activity, of any kind; 0 when it has no counts. */
export function taskCount(tasks: TaskCounts | undefined): number {
  return (tasks?.subagents ?? 0) + (tasks?.otherTasks ?? 0);
}

/**
 * Whether a thread is waiting on the user, unless it's the one in front of them (`isSeen`), which never
 * is. Nor is one whose turn is over but whose `tasks` (sub-agents, background commands…) still run: it
 * isn't done until they end.
 */
export function waitingOnUser(thread: Thread, isSeen: (t: Thread) => boolean, tasks?: TaskCounts): boolean {
  return needsAttention(thread) && !isSeen(thread) && !(thread.status === "idle" && taskCount(tasks) > 0);
}

/** Whether a thread is doing anything: setting up, working on a turn, or running `tasks` (sub-agents, background commands…). */
export function isWorking(thread: Thread, tasks?: TaskCounts): boolean {
  return thread.status === "running" || isSettingUp(thread.status) || taskCount(tasks) > 0;
}

/** `isSeen` picks out the thread in front of the user, which doesn't wait on them whatever it last did. */
export function activity(threads: Thread[], tasks: Readonly<Record<string, TaskCounts>>, isSeen: (t: Thread) => boolean = () => false): Activity {
  const running = threads.filter((t) => isWorking(t, tasks[t.id]));
  return {
    running,
    agents: threads.filter((t) => t.status === "running").length,
    subagents: threads.reduce((n, t) => n + (tasks[t.id]?.subagents ?? 0), 0),
    attention: threads.filter((t) => waitingOnUser(t, isSeen, tasks[t.id])).sort((a, b) => attentionSince(a) - attentionSince(b)),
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

/**
 * What a thread's session is running, in words: "1 sub-agent", "2 sub-agents and 1 background task".
 * `subagent` is the word for one, for the top bar, which spells it "subagent".
 */
export function tasksText(tasks: TaskCounts | undefined, subagent = "sub-agent"): string {
  const parts = [];
  if (tasks?.subagents) parts.push(count(tasks.subagents, subagent));
  if (tasks?.otherTasks) parts.push(count(tasks.otherTasks, "background task"));
  return parts.join(" and ");
}

/** Watched threads by live state, each once, even when a pending approval overlaps background work. An idle one whose background work isn't known may not be finished. */
export function watchedWork<T extends { thread: Thread; tasks?: TaskCounts; tasksUnknown?: boolean }>(watched: readonly T[]): [string, T[]][] {
  const groups: Record<string, T[]> = { "Waiting for input": [], Failed: [], Running: [], Finished: [], Idle: [], Snoozed: [], Settled: [] };
  for (const row of watched) {
    const { thread, tasks, tasksUnknown } = row;
    if (thread.settledAt !== null) groups.Settled.push(row);
    else if (thread.snoozedUntil != null) groups.Snoozed.push(row);
    else if (thread.status === "awaiting-approval") groups["Waiting for input"].push(row);
    else if (thread.status === "error") groups.Failed.push(row);
    else if (thread.status === "idle" && !taskCount(tasks)) groups[tasksUnknown ? "Idle" : "Finished"].push(row);
    else groups.Running.push(row);
  }
  return Object.entries(groups).filter(([, rows]) => rows.length);
}
