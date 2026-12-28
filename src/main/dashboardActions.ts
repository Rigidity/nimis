import { notesByPr } from "@shared/dashboard";
import { openReviews, type DashboardAction } from "@shared/dashboardReview";
import { isOrdinary } from "@shared/privacy";
import { latestLink, mergeRevision } from "@shared/readyMerges";
import { prIdentity } from "@shared/workDecision";
import { eventSentAt } from "./agentTime";
import type { Store } from "./db";

const KEY = "dashboardRequests";
const WITHDRAWALS = "dashboardShipWithdrawals";
type Request = Omit<DashboardAction, "status" | "at"> & {
  message: string;
  edited?: boolean;
  marks: (string | null)[];
  olderCopies?: Record<string, string>;
};

/** Other workers may still have an earlier revision when Ship is sent. A role
 * change alone advances updatedAt, so compare the revision of each copy. */
function olderCopies(store: Store, reviews: DashboardAction["reviews"]) {
  const submitted = new Map(reviews.map(pr => [pr.ref, pr.revision]));
  const copies: Record<string, string> = {};
  for (const thread of store.pollThreads()) {
    if (!isOrdinary(thread)) continue;
    for (const link of thread.links) {
      if (link.kind !== "github-pr" || !link.pr?.head) continue;
      const original = submitted.get(prIdentity(link.ref)!);
      if (!original) continue;
      const revision = mergeRevision(link);
      if (revision !== original) copies[link.id] = revision;
    }
  }
  return Object.keys(copies).length ? copies : undefined;
}

/** Recovery and Send again give a message a new UUID. */
export function requeueAction(store: Store, threadId: string, previous: string, message: string) {
  const saved = store.getValue<Request[]>(KEY);
  const request = saved?.find(a => a.threadId === threadId && a.message === previous);
  if (!request) return false;
  // Send again copies the text but starts a fresh edit history.
  if (request.ship && store.userEvent(threadId, previous)?.editedAt) request.edited = true;
  request.message = message;
  store.setSetting(KEY, saved);
  return true;
}

/** Never dispatch from this index. The queue and session remain the authority. */
export function dashboardActions(store: Store, paused: (id: string) => boolean, working: (id: string, message: string) => boolean, background: (id: string) => boolean, stopped: (id: string) => boolean) {
  const saved = store.getValue<Request[]>(KEY) ?? [];
  const keep: Request[] = [];
  const tracked: DashboardAction[] = [];
  const editedShips = new Set<string>();
  // A withdrawal outlives the sender. Only its PR and opaque message ID
  // are needed to distinguish a fresh confirmation from a delayed tap.
  const edits = store.getValue<Record<string, string>>(WITHDRAWALS) ?? {};
  let changed = false;
  function withdraw(ref: string, message: string) {
    if (edits[ref] === message) return;
    edits[ref] = message;
    changed = true;
  }
  const threads = saved.length ? store.pollThreads() : [];
  const byId = new Map(threads.map(t => [t.id, t]));
  const links = openReviews(threads);
  let notes: ReturnType<typeof notesByPr> | undefined;
  const mark = ({ ref }: { ref: string }) => {
    notes ??= notesByPr(store.dashboard.open());
    const note = notes.get(ref);
    return note ? note.id + ":" + note.revision : null;
  };
  for (const request of saved) {
    const { message, marks, threadId, reviews, ship, item } = request;
    const thread = byId.get(threadId);
    if (!thread) {
      // Cleanup can race the first read after removal. Other workers may
      // be temporarily settled or unlinked, with an old preview still open.
      if (ship && !store.isLocalOnly(threadId)) for (const pr of reviews) withdraw(pr.ref, message);
      continue;
    }
    const queued = store.getQueued(message);
    // Settling hides the thread but preserves its paused queue.
    if (!queued && thread.settledAt !== null && !ship) continue;
    const sent = !queued && store.userEvent(threadId, message);
    if (!queued && !sent && !ship) continue;
    // Keep an edit attached to the review until delivered. A delayed second
    // tap must not send Ship after the user replaced it with a correction.
    const edited = request.edited || queued?.origin?.editedAt || (sent && sent.editedAt);
    let status: DashboardAction["status"] | "edited";
    if (queued) status = paused(threadId) ? "paused" : "queued";
    else if (!sent) status = "edited"; // Removed before delivery.
    else if (working(threadId, message)) status = "sent";
    else {
      const latest = store.noMessageSince(threadId, sent.seq);
      if (latest && thread.status === "error") status = "failed";
      else if (latest && stopped(threadId)) status = "stopped";
      else if (latest && background(threadId)) status = "sent";
      // A follow-up about a different PR isn't confirmation of this merge.
      else if (ship) status = edited ? "edited" : "unconfirmed";
      else continue;
    }
    if (reviews.length && (status === "failed" || status === "stopped" || status === "unconfirmed")) {
      // Settling, unlinking or changing roles hides a review without confirming
      // its merge. Keep guarding the original request when that review returns.
      const unconfirmed = status === "unconfirmed";
      const resolved = unconfirmed ? reviews.every(pr => store.prs.wasMerged(pr.ref)) : !reviews.some(pr => links.has(pr.ref));
      if (resolved || reviews.some((pr, i) => {
        const linked = links.get(pr.ref);
        if (!linked || (unconfirmed && store.prs.wasMerged(pr.ref))) return false;
        if (mark(pr) !== marks[i]) return true;
        const link = latestLink(linked);
        // A restored link has no PR details until the next GitHub read.
        if (unconfirmed && !link.pr?.head) return false;
        const revision = mergeRevision(link);
        return revision !== pr.revision && (!unconfirmed || revision !== request.olderCopies?.[link.id]);
      })) {
        if (!ship || !edited) continue;
        status = "edited";
      }
    }
    // A correction or withdrawal invalidates open previews on all devices.
    // Re-marking an unchanged commit cannot make an old preview current.
    if (status === "edited") {
      for (const pr of reviews) withdraw(pr.ref, message);
      continue;
    }
    keep.push(request);
    if (ship && edited) for (const pr of reviews) editedShips.add(pr.ref);
    // The message knows, so requests from before this was shown have it too.
    const at = queued ? queued.origin?.sentAt ?? queued.createdAt : sent ? eventSentAt({ at: sent.at, event: sent }) : undefined;
    tracked.push({ threadId, reviews, item, ship: ship && !edited, at, status });
  }
  for (const ref of Object.keys(edits)) {
    if (store.prs.wasMerged(ref)) {
      delete edits[ref];
      changed = true;
    }
  }
  if (changed) store.setSetting(WITHDRAWALS, edits);
  if (saved.length !== keep.length) store.setSetting(KEY, keep);
  return {
    tracked, editedShips, mark, edits,
    actions: tracked.filter(a => {
      const shown = (id: string) => byId.get(id)?.snoozedUntil === null && byId.get(id)?.settledAt === null;
      return shown(a.threadId) || a.reviews.some(pr => links.get(pr.ref)?.some(w => shown(w.thread.id)));
    }),
    record({ threadId, reviews, item, ship }: DashboardAction, message: string) {
      // Retrying a failed request supersedes it, even if a later message
      // changes the thread status before the next dashboard read.
      const prior = keep.filter((request, i) => {
        if (request.ship && !tracked[i].ship) return true; // Keep corrections across follow-ups.
        if (tracked[i].status !== "failed" && tracked[i].status !== "stopped") return true;
        return reviews.length ? !request.reviews.some(p => reviews.some(r => r.ref === p.ref))
          : request.threadId !== threadId || request.item !== item || request.reviews.length > 0;
      });
      store.setSetting(KEY, [...prior, {
        threadId, reviews, item, ship, message, marks: reviews.map(mark),
        olderCopies: ship ? olderCopies(store, reviews) : undefined,
      }]);
    },
  };
}
