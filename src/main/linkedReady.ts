// A human dashboard gets only the ready PRs of visible workers. No thread history,
// approval grants, dashboard answers or local item IDs travel with this list.
import { createHash } from "node:crypto";
import { prReady, type DashboardItem } from "@shared/dashboard";
import type { LinkedReady } from "@shared/desktop";
import type { Thread, ThreadLink } from "@shared/types";
import { isOrdinary } from "@shared/privacy";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";

// A decision stays with its worker even while blocked, marked not ready or
// dismissed. This also keeps an old duplicate on another desktop out of view.
export function readyOwners(store: Store, visible: Thread[]) {
  const active = visible.filter(t => t.settledAt === null && isOrdinary(t));
  const marks = new Map<string, DashboardItem>();
  for (const item of store.dashboard.open()) {
    if (item.body.kind === "ready" && item.pr) marks.set(prIdentity(item.pr)!, item);
  }
  const owners = new Map<string, string>();
  const latest = new Map<string, ThreadLink>();
  for (const thread of active) {
    for (const link of thread.links) {
      if (link.kind !== "github-pr" || link.role !== "implementing" || link.state === "merged" || link.state === "closed") continue;
      const key = prIdentity(link.ref)!;
      const last = latest.get(key);
      if (!last || link.updatedAt > last.updatedAt) latest.set(key, link);
      const mark = marks.get(key);
      const owner = mark ? mark.threadId : store.getValue("dismissedReady:" + key);
      if (owner === thread.id) owners.set(key, thread.id);
    }
  }
  return { owners, marks, latest };
}

export function linkedReady(store: Store, visible: Thread[], grant: string, control: boolean) {
  const { owners, marks, latest } = readyOwners(store, visible);
  const candidates = new Map<string, { row: LinkedReady; id: string; snoozed: boolean }>();
  for (const [key, id] of owners) {
    const thread = visible.find(t => t.id === id)!;
    const item = marks.get(key);
    if (!item || item.held || item.body.kind !== "ready" || item.body.notReady) continue;
    const link = latest.get(key)!;
    if (!prReady(link) || link.pr?.below === undefined) continue;
    // A coordinator can reword another thread's note. As for tool results in
    // DesktopView, keep that free text here whenever a thread could be hidden.
    const row: LinkedReady = {
      ref: link.ref, title: link.title ?? link.ref, threadId: thread.id,
      below: link.pr.below, into: link.pr.into,
      note: store.hasHiddenThreads() ? undefined : item.body,
      dismiss: control ? createHash("sha256").update(JSON.stringify([grant, item.id, item.revision, link.pr.head])).digest("hex") : undefined,
    };
    candidates.set(key, { row, id: item.id, snoozed: thread.snoozedUntil !== null });
  }
  // The PR below must itself be ready, even if snoozed. Visit it first.
  const result: typeof candidates = new Map();
  const visited = new Set<string>();
  function include(key: string): boolean {
    if (visited.has(key)) return result.has(key);
    visited.add(key);
    const match = candidates.get(key);
    if (!match || (match.row.below && !include(key.replace(/\d+$/, String(match.row.below))))) return false;
    result.set(key, match);
    return true;
  }
  for (const key of candidates.keys()) include(key);
  return { owners: [...owners], items: [...result.values()].filter(item => !item.snoozed) };
}
