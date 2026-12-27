import { notesByPr } from "@shared/dashboard";
import type { DashboardAction } from "@shared/dashboardReview";
import { implementations, latestLink, mergeRevision } from "@shared/readyMerges";
import type { Store } from "./db";

const KEY = "dashboardRequests";
type Request = Omit<DashboardAction, "status"> & { message: string; marks: (string | null)[] };

/** A queue entry keeps its id all the way into the turn, including across restart.
 * Never dispatch from this index. The queue and session remain the authority. */
export function dashboardActions(store: Store, paused: (id: string) => boolean, working: (id: string, message: string) => boolean, stopped: (id: string) => boolean) {
  const saved = store.getValue<Request[]>(KEY) ?? [];
  const keep: Request[] = [];
  const actions: DashboardAction[] = [];
  const threads = store.pollThreads();
  const byId = new Map(threads.map(t => [t.id, t]));
  const links = implementations(threads);
  const notes = notesByPr(store.dashboard.open());
  const mark = ({ ref }: { ref: string }) => {
    const note = notes.get(ref);
    return note ? note.id + ":" + note.revision : null;
  };
  for (const request of saved) {
    const { message, marks, threadId, reviews, ship, item } = request;
    const thread = byId.get(threadId);
    if (!thread || thread.settledAt !== null) continue;
    const queued = store.getQueued(message);
    const sent = !queued && store.userEvent(threadId, message);
    // A replacement in the queue is no longer the action the user submitted.
    if (queued?.origin?.editedAt || (!queued && (!sent || sent.editedAt))) continue;
    let status: DashboardAction["status"];
    if (queued) status = paused(threadId) ? "paused" : "queued";
    else if (working(threadId, message)) status = "sent";
    else {
      if (!sent || !store.noMessageSince(threadId, sent.seq)) continue;
      if (thread.status === "error") status = "failed";
      else if (stopped(threadId)) status = "stopped";
      // Successful delivery doesn't establish a merge. Require fresh evidence before
      // offering Ship again on the same review.
      else if (ship) status = "unconfirmed";
      else continue;
      if (reviews.length && !reviews.some((pr, i) => {
        const linked = links.get(pr.ref);
        return linked && mergeRevision(latestLink(linked)) === pr.revision && mark(pr) === marks[i];
      })) continue;
    }
    keep.push(request);
    if (thread.snoozedUntil === null) actions.push({ threadId, reviews, item, ship, status });
  }
  if (saved.length !== keep.length) store.setSetting(KEY, keep);
  return {
    actions,
    record({ threadId, reviews, item, ship }: DashboardAction, message: string) {
      store.setSetting(KEY, [...keep, { threadId, reviews, item, ship, message, marks: reviews.map(mark) }]);
    },
  };
}
