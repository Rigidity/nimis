// How the sidebar splits a project's active threads among the user's own groups (see ThreadGroup).
// Free of React so it can be tested.

import type { Thread, ThreadGroup } from "@shared/types";

/** A project's active threads, as the sidebar shows them: those in no group, then each group's, in its order. */
export interface GroupedThreads {
  ungrouped: Thread[];
  groups: { group: ThreadGroup; threads: Thread[] }[];
}

/**
 * Splits `threads` (one project's active threads, in sidebar order) among `groups` (the project's,
 * in their order), keeping the threads' order in each. A thread whose group is gone counts as ungrouped.
 */
export function groupThreads(threads: readonly Thread[], groups: readonly ThreadGroup[]): GroupedThreads {
  const byGroup = new Map(groups.map((g) => [g.id, [] as Thread[]]));
  const ungrouped: Thread[] = [];
  for (const t of threads) {
    const list = t.groupId !== null ? byGroup.get(t.groupId) : undefined;
    if (list) list.push(t);
    else ungrouped.push(t);
  }
  return { ungrouped, groups: groups.map((group) => ({ group, threads: byGroup.get(group.id)! })) };
}

/** The group a thread shows in: null if it has none, or its group is gone. */
export function shownGroup(thread: Pick<Thread, "groupId">, groups: readonly ThreadGroup[]): string | null {
  return thread.groupId !== null && groups.some((g) => g.id === thread.groupId) ? thread.groupId : null;
}
