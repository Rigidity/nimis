import { notesByPr } from "@shared/dashboard";
import { openReviews, type DashboardAction } from "@shared/dashboardReview";
import { latestLink, mergeRevision } from "@shared/readyMerges";
import { eventSentAt } from "./agentTime";
import type { Store } from "./db";

const KEY = "dashboardRequests";
const WITHDRAWALS = "dashboardShipWithdrawals";
type Request = Omit<DashboardAction, "status" | "at"> & {
  message: string;
  edited?: boolean;
  marks: (string | null)[];
};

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
      // If its turn ended before the agent read it, what joined that turn after it doesn't count.
      const unread = store.unreadEnds(threadId, sent.seq).findLast(({ event: e }) => (e.kind === "turn-end" || e.kind === "error") && e.unread?.includes(message));
      const latest = store.noMessageSince(threadId, (unread ?? sent).seq);
      if (latest && thread.status === "error") status = "failed";
      else if (latest && stopped(threadId)) status = "stopped";
      else if (latest && background(threadId)) status = "sent";
      // A follow-up about a different PR isn't confirmation of this merge.
      else if (ship) status = edited ? "edited" : "unconfirmed";
      else continue;
    }
    // An unconfirmed Ship records which PRs the user asked about. A new
    // commit, base or ready note neither confirms a merge nor authorizes one.
    if (status === "unconfirmed" && reviews.every(pr => store.prs.wasMerged(pr.ref))) continue;
    if (reviews.length && (status === "failed" || status === "stopped")) {
      // A fresh review can offer a retry after a failed or stopped turn.
      if (!reviews.some(pr => links.has(pr.ref)) || reviews.some((pr, i) => {
        const linked = links.get(pr.ref);
        return linked && (mark(pr) !== marks[i] || mergeRevision(latestLink(linked)) !== pr.revision);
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
      store.setSetting(KEY, [...prior, { threadId, reviews, item, ship, message, marks: reviews.map(mark) }]);
    },
  };
}
