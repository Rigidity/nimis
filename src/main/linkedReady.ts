// A human dashboard gets only the ready PRs of visible workers. No thread history,
// approval grants, dashboard answers or local item IDs travel with this list.
import { createHash } from "node:crypto";
import { prReady, type DashboardItem } from "@shared/dashboard";
import type { LinkedReady } from "@shared/desktop";
import type { Thread } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";

export function linkedReady(store: Store, visible: Thread[], grant: string, control: boolean) {
  const active = new Map(visible.filter(t => t.settledAt === null).map(t => [t.id, t]));
  const marks = new Map<string, DashboardItem>();
  for (const item of store.dashboard.open()) {
    if (item.body.kind === "ready" && item.pr && !item.held) marks.set(prIdentity(item.pr)!, item);
  }
  const candidates = new Map<string, { row: LinkedReady; id: string; snoozed: boolean }>();
  for (const [key, item] of marks) {
    const thread = item.threadId && active.get(item.threadId);
    if (!thread || item.body.kind !== "ready" || item.body.notReady) continue;
    const link = thread.links.find(l => l.kind === "github-pr" && l.role === "implementing" && prIdentity(l.ref) === key);
    if (!link || !prReady(link) || link.pr?.below === undefined) continue;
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
  return [...result.values()].filter(item => !item.snoozed);
}
