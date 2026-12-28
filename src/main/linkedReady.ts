// A human dashboard gets only the ready PRs of visible workers. No thread history,
// approval grants, dashboard answers or local item IDs travel with this list.
import { createHash } from "node:crypto";
import { openReviews, type DashboardAction } from "@shared/dashboardReview";
import { latestLink, mergeRevision } from "@shared/readyMerges";
import { notesByPr, prReady } from "@shared/dashboard";
import type { LinkedReady } from "@shared/desktop";
import type { Thread, ThreadLink } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";

// A decision stays with its worker even while blocked, marked not ready or
// dismissed. This also keeps an old duplicate on another desktop out of view.
function readyOwners(store: Store, visible: Thread[]) {
  const marks = notesByPr(store.dashboard.open());
  const owners = new Map<string, string>();
  const latest = new Map<string, ThreadLink>();
  const links: ThreadLink[] = [];
  for (const [key, linked] of openReviews(visible)) {
    latest.set(key, latestLink(linked));
    links.push(...linked.map(l => l.link));
    const mark = marks.get(key);
    const owner = mark ? mark.threadId : store.getValue<string>("dismissedReady:" + key);
    if (owner && linked.some(l => l.thread.id === owner)) owners.set(key, owner);
  }
  return { owners, marks, latest, links };
}

export function linkedReady(store: Store, visible: Thread[], grant: string, control: boolean,
    requests: () => { actions: DashboardAction[]; edits: Record<string, string> }) {
  const { owners, marks, latest, links } = readyOwners(store, visible);
  // Keep pending reviews out of Ready without sharing the request or its status.
  // Bind the opaque row token to withdrawals so a delayed reply cannot undo one.
  const current = owners.size ? requests() : undefined;
  const pending = new Set(current?.actions.flatMap(a => a.reviews.map(r => r.ref)));
  const items: { row: LinkedReady; id: string; afterEdit?: string }[] = [];
  for (const [key, id] of owners) {
    if (pending.has(key) || store.prs.wasMerged(key)) continue;
    const afterEdit = current?.edits[key];
    const thread = visible.find(t => t.id === id)!;
    const item = marks.get(key);
    if (!item || item.body.kind !== "ready" || item.body.notReady) continue;
    const link = latest.get(key)!;
    if (!prReady(link) || link.pr?.below === undefined) continue;
    // A coordinator can reword another thread's note. As for tool results in
    // DesktopView, keep that free text here whenever a thread could be hidden.
    const row: LinkedReady = {
      readyAt: item.updatedAt, ref: link.ref, title: link.title ?? link.ref, threadId: thread.id,
      below: link.pr.below, into: link.pr.into,
      noChecks: link.pr.checks === null, reviewRequired: link.pr.review === "review-required",
      snoozed: thread.snoozedUntil !== null || undefined,
      note: store.hasHiddenThreads() || thread.snoozedUntil !== null ? undefined : item.body,
      dismiss: control && thread.snoozedUntil === null ? createHash("sha256").update(JSON.stringify([grant, item.id, item.revision, mergeRevision(link), afterEdit])).digest("hex") : undefined,
    };
    items.push({ row, id: item.id, afterEdit });
  }
  return { owners: [...owners], items, marks, latest, links };
}

/** Resolve stack dependencies only after choosing the home for each PR.
 * A snoozed prerequisite counts. Missing prerequisites and cycles block. */
export function readyStack(rows: LinkedReady[]) {
  const candidates = new Map(rows.map(row => [prIdentity(row.ref)!, row]));
  const ready = new Map<string, LinkedReady>();
  const visited = new Set<string>();
  function include(key: string): boolean {
    if (visited.has(key)) return ready.has(key);
    visited.add(key);
    const row = candidates.get(key);
    if (!row || (row.below && !include(key.replace(/\d+$/, String(row.below))))) return false;
    ready.set(key, row);
    return true;
  }
  for (const key of candidates.keys()) include(key);
  return ready;
}
