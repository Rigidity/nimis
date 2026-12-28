// Threads that other threads' agents started (see Thread.parentId), as the sidebar nests them under
// the thread that started them. Free of React so it can be tested.

import { isSettingUp, type Project, type TaskCounts, type Thread } from "@shared/types";
import { isWorking } from "./activity";

/** A thread in the sidebar, with the threads it started that are nested under it. */
export interface ThreadNode {
  thread: Thread;
  children: ThreadNode[];
}

/** Include just enough of each path to tell same-named repositories apart on a phone. */
export function projectLabels(projects: readonly Project[]): Map<string, string> {
  const labels = new Map<string, string>();
  // A custom project name can itself look like a path suffix.
  const reserved = new Set(projects.map((p) => p.name));
  for (const project of projects) {
    const others = projects.filter((p) => p !== project && p.name === project.name);
    let label = project.name;
    if (others.length && project.path) {
      const parts = project.path.split("/");
      for (let n = 2; n <= parts.length; n++) {
        label = parts.slice(-n).join("/");
        if (!reserved.has(label) && !others.some((p) => p.path.endsWith("/" + label))) break;
      }
      for (let n = 2; reserved.has(label); n++) label = `${project.path} (${n})`;
      reserved.add(label);
    }
    labels.set(project.id, label);
  }
  return labels;
}

export function recentActivity(thread: Thread): number {
  return thread.activityAt ?? thread.createdAt;
}

/** Grouped projects keep their manual order. Recent combines their active threads, including
 * children and collapsed projects, with manual order breaking ties. The assistant is pinned separately. */
export function sidebarGroups(projects: readonly Project[], threads: readonly Thread[], recent: boolean, pinned = (_id: string) => false) {
  const byProject = new Map(projects.map((p) => [p.id, [] as Thread[]]));
  for (const t of threads) if (!t.assistant) byProject.get(t.projectId)?.push(t);

  function group(project: Project | null, rows: Thread[]) {
    const active = rows.filter((t) => t.settledAt === null && t.snoozedUntil === null);
    // Keep the saved drag order intact so unpinning restores it.
    active.sort((a, b) => Number(pinned(b.id)) - Number(pinned(a.id))
      || (project ? 0 : recentActivity(b) - recentActivity(a)));
    return {
      project,
      activeThreads: active,
      active: project?.collapsed ? [] : project ? nestThreads(active, pinned) : active.map((thread) => ({ thread, children: [] as ThreadNode[] })),
      snoozed: rows.filter((t) => t.settledAt === null && t.snoozedUntil !== null).sort((a, b) => a.snoozedUntil! - b.snoozedUntil!),
      settled: rows.filter((t) => t.settledAt !== null).sort((a, b) => b.settledAt! - a.settledAt!),
    };
  }

  if (recent && projects.length) return [group(null, [...byProject.values()].flat())];
  return projects.map((p) => group(p, byProject.get(p.id)!));
}

/**
 * Nests `threads` (one sidebar group's, in the order it shows them) under the thread that started
 * each, when that thread is in the same group; the rest stay at the top level. Each level keeps manual order.
 */
export function nestThreads(threads: readonly Thread[], pinned = (_id: string) => false): ThreadNode[] {
  const nodes = new Map(threads.map((t) => [t.id, { thread: t, children: [] as ThreadNode[] }]));
  const roots: ThreadNode[] = [];
  for (const t of threads) {
    const node = nodes.get(t.id)!;
    const parent = !pinned(t.id) && t.parentId !== null && t.parentId !== t.id ? nodes.get(t.parentId) : undefined;
    // A loop can't come from nimis (a thread's parent exists before it does), but would hide every thread in it.
    if (parent && !ancestorIds(parent.thread.id, threads).includes(t.id)) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** Every thread nested under `node`, at any depth, parents before their children. */
export function descendants(node: ThreadNode): Thread[] {
  return node.children.flatMap((c) => [c.thread, ...descendants(c)]);
}

/** The ids of the threads that started the thread `id`, nearest first, as far back as `threads` go. */
export function ancestorIds(id: string, threads: readonly Thread[]): string[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const out: string[] = [];
  for (let t = byId.get(id); t?.parentId && t.parentId !== id && !out.includes(t.parentId); t = byId.get(t.parentId)) out.push(t.parentId);
  return out;
}

/**
 * What a folded group of started threads is up to, like "2 working, 1 needs you". `waiting` says
 * whether a thread is waiting on the user; `tasks` is what each thread's session is running in the background. Null
 * when none of them is doing anything or waiting.
 */
export function rollUp(threads: readonly Thread[], waiting: (t: Thread) => boolean, tasks: Readonly<Record<string, TaskCounts>>): { text: string; needsYou: number } | null {
  let working = 0;
  let needsYou = 0;
  for (const t of threads) {
    if (waiting(t)) needsYou++;
    else if (isWorking(t, tasks[t.id])) working++;
  }
  const parts = [working ? `${working} working` : null, needsYou ? `${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : null].filter(Boolean);
  return parts.length ? { text: parts.join(", "), needsYou } : null;
}

/**
 * The threads Settle should offer to settle along with `thread`: the ones it started, and the ones
 * those started, that aren't settled yet and can be (not still being set up), parents first.
 */
export function unsettledDescendants(thread: Thread, threads: readonly Thread[]): Thread[] {
  const byParent = new Map<string, Thread[]>();
  for (const t of threads) if (t.parentId !== null) byParent.set(t.parentId, [...(byParent.get(t.parentId) ?? []), t]);
  const out: Thread[] = [];
  const seen = new Set([thread.id]);
  const visit = (id: string) => {
    for (const child of byParent.get(id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (child.settledAt === null && !isSettingUp(child.status)) out.push(child);
      visit(child.id);
    }
  };
  visit(thread.id);
  return out;
}

/**
 * The threads to settle when the user settles `thread`: it, and if `withChildren`, the threads it
 * started that aren't settled yet (see unsettledDescendants), as `threads` has them now.
 */
export function threadsToSettle(thread: Thread, threads: readonly Thread[], withChildren: boolean): Thread[] {
  return withChildren ? [thread, ...unsettledDescendants(thread, threads)] : [thread];
}
