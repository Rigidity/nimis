import { notesByPr } from "@shared/dashboard";
import { openReviews, type DashboardAction } from "@shared/dashboardReview";
import { latestLink, mergeRevision } from "@shared/readyMerges";
import type { Store } from "./db";

const KEY = "dashboardRequests";
type Request = Omit<DashboardAction, "status"> & { message: string; edited?: boolean; marks: (string | null)[] };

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
  const finishedEdits: Request[] = [];
  const edits: Record<string, string> = {};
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
    if (!thread) continue;
    const queued = store.getQueued(message);
    // Settling hides the thread but preserves its paused queue.
    if (!queued && thread.settledAt !== null) continue;
    const sent = !queued && store.userEvent(threadId, message);
    if (!queued && !sent) continue;
    // Keep an edit attached to the review until delivered. A delayed second
    // tap must not send Ship after the user replaced it with a correction.
    const edited = request.edited || queued?.origin?.editedAt || (sent && sent.editedAt);
    let status: DashboardAction["status"] | "edited";
    if (queued) status = paused(threadId) ? "paused" : "queued";
    else if (working(threadId, message)) status = "sent";
    else {
      if (!sent) continue;
      const latest = store.noMessageSince(threadId, sent.seq);
      if (latest && thread.status === "error") status = "failed";
      else if (latest && stopped(threadId)) status = "stopped";
      else if (latest && background(threadId)) status = "sent";
      // A follow-up about a different PR isn't confirmation of this merge.
      else if (ship) status = edited ? "edited" : "unconfirmed";
      else continue;
      if (reviews.length && status !== "sent") {
        const open = reviews.filter(pr => links.has(pr.ref));
        if (!open.length || reviews.some((pr, i) => {
          const linked = links.get(pr.ref);
          return linked && (mergeRevision(latestLink(linked)) !== pr.revision || mark(pr) !== marks[i]);
        })) continue;
      }
    }
    // A delivered correction retires the row and invalidates any previews
    // left open on other devices. A new preview sees this message ID. The
    // revision/mark check above retires it when the review changes.
    if (status === "edited") {
      finishedEdits.push(request);
      for (const pr of reviews) edits[pr.ref] = message;
      continue;
    }
    keep.push(request);
    if (ship && edited) for (const pr of reviews) editedShips.add(pr.ref);
    tracked.push({ threadId, reviews, item, ship: ship && !edited, status });
  }
  if (saved.length !== keep.length + finishedEdits.length) store.setSetting(KEY, [...finishedEdits, ...keep]);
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
        if (tracked[i].status !== "failed" && tracked[i].status !== "stopped") return true;
        return reviews.length ? !request.reviews.some(p => reviews.some(r => r.ref === p.ref))
          : request.threadId !== threadId || request.item !== item || request.reviews.length > 0;
      });
      store.setSetting(KEY, [...finishedEdits, ...prior, { threadId, reviews, item, ship, message, marks: reviews.map(mark) }]);
    },
  };
}
