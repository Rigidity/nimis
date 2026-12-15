// How the sidebar splits a project's active threads among the user's own groups (see ThreadGroup).
// Free of React so it can be tested.

import type { Thread, ThreadGroup } from "@shared/types";
import { type DropPlace, moveId } from "./reorder";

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

/** What's dragged in the sidebar. */
export type SidebarDrag = { kind: "project"; id: string } | { kind: "thread"; id: string; projectId: string } | { kind: "group"; id: string; projectId: string };

/** Where a drag lands: before or after the item under the pointer, or into the group whose header it's over. */
export type DropSpot = DropPlace | "into";

/**
 * What dropping `item` on `targetId` at `spot` would change: its order among `siblings` (the ids it's
 * ordered among), and for a thread, its group (null for none): the group's whose header it's dropped
 * into, or that of the thread it's dropped beside. Null when it changes nothing. `groupOf` gives the
 * group a thread shows in (see shownGroup).
 */
export function dropChange(
  item: SidebarDrag,
  targetId: string,
  spot: DropSpot,
  siblings: string[],
  groupOf: (threadId: string) => string | null,
): { order: string[] | null; group?: string | null } | null {
  if (spot === "into") return item.kind === "thread" && groupOf(item.id) !== targetId ? { order: null, group: targetId } : null;
  const order = moveId(siblings, item.id, targetId, spot);
  const group = item.kind === "thread" ? groupOf(targetId) : null;
  const regroup = item.kind === "thread" && group !== groupOf(item.id);
  if (order === siblings && !regroup) return null;
  return { order: order !== siblings ? order : null, ...(regroup && { group }) };
}
