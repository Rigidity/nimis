import { isQuestion, marksReady, notesByPr, type QuestionImage } from "@shared/dashboard";
import { openReviews, type ReviewTarget } from "@shared/dashboardReview";
import { latestLink, mergeRevision } from "@shared/readyMerges";

import type { Backend } from "./backend";
import type { Thread } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { DashboardItem, DashboardSnapshot } from "@shared/dashboard";
import type { DashboardLive } from "@shared/dashboardPage";

/** Human directory only. Derive both the projection and action eligibility from current sharing. */
export function linkedDashboard(b: Backend, threads: Thread[], hidden: boolean): { snapshot: DashboardSnapshot; live: DashboardLive } {
  const view = b.desktopView;
  const visible = new Set(threads.map((t) => t.id));
  const refs = new Set(threads.flatMap((t) => t.links.map((l) => prIdentity(l.ref))));
  const snapshot = b.getDashboard();
  // Only the viewer knows when their previous visit ended.
  const live = b.dashboardLive(false, 0);
  const filter = (items: DashboardItem[]) =>
    items.flatMap<DashboardItem>((i) => {
      if (i.images) i = { ...i, images: sharedImages(i.images) };
      if (!i.threadId || !visible.has(i.threadId) || (isQuestion(i) && i.threadId === i.leadId)) return [];
      if (i.leadId && !visible.has(i.leadId)) i = { ...i, leadId: null };
      if (i.body.kind === "question" && i.body.decided) {
        const decided = i.body.decided;
        i = {
          ...i,
          body: {
            ...i.body,
            decided: {
              ...decided,
              reliedOnBy: decided.reliedOnBy.map((r) => (r.threadId && !visible.has(r.threadId) ? { label: r.label } : r)),
            },
          },
        };
      }
      // The withdrawal reason may be written by a coordinator who is now hidden.
      if (hidden && i.closed?.note) i = { ...i, closed: { ...i.closed, note: null } };
      if (hidden && i.answer?.kind === "chat") i = { ...i, answer: { ...i.answer, note: "" } };
      if (view.mentions(i)) return [];
      if (i.body.kind === "ready" && hidden) {
        const { kind, reviewedHead, noCi, notReady } = i.body;
        return [
          {
            ...i,
            images: undefined,
            body: { kind, reviewedHead, noCi, changed: null, tested: null, lookClosely: null, notReady: notReady ? "Not ready" : null },
          },
        ];
      }
      return [i];
    });
  // Whose files they were is this computer's business. One of a hidden thread's shows as unavailable, with this for its description.
  const sharedImages = (images: QuestionImage[]) => images.map(({ from, ...image }) =>
    from?.some((id) => view.hidesOwner(id)) ? { file: "not-shared", alt: "It isn't shared with linked computers.", option: image.option } : image);
  const known = <T>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([key]) => refs.has(key)));
  return {
    snapshot: {
      items: filter(snapshot.items),
      closed: filter(snapshot.closed),
      dismissed: snapshot.dismissed?.filter((k) => refs.has(k)),
      stale: snapshot.stale?.filter((k) => refs.has(k)),
      edits: known(snapshot.edits),
      actions: snapshot.actions.filter((a) => visible.has(a.threadId) && !view.mentions(a)),
    },
    live: {
      since: live.since,
      merged: known(live.merged),
      open: Object.fromEntries(
        Object.entries(live.open)
          .filter(([id]) => visible.has(id))
          .map(([id, o]) => [
            id,
            {
              stopped: o.stopped,
              coordinators: o.coordinators.filter((t) => visible.has(t)),
              heardBy: o.heardBy.filter((t) => visible.has(t)),
              attendedBy: o.attendedBy?.filter((t) => visible.has(t.id)),
            },
          ]),
      ),
    },
  };
}

/** Check the complete order, then this computer's portion against its current dashboard. */
export function validateReview(prs: ReviewTarget[], threads: Thread[], snapshot: DashboardSnapshot, ship: boolean, current?: ReturnType<typeof openReviews>) {
  const changed = () => Error("The review changed. Check the whole stack, commits and open questions again.");
  const links = openReviews(threads);
  const notes = notesByPr(snapshot.items);
  const included = new Set(prs.map((p) => p.ref));
  if (!prs.length || prs.length > 50 || included.size !== prs.length) throw changed();
  for (const [index, p] of prs.entries()) {
    const [key, head, , , , , below] = JSON.parse(p.revision);
    if (key !== p.ref || prIdentity(p.ref) !== key) throw changed();
    if (
      ship &&
      (!/^[a-f0-9]{40}$/.test(head) ||
        (index === 0 ? below !== null : !below || p.ref.replace(/\d+$/, String(below)) !== prs[index - 1].ref))
    )
      throw changed();
    if (ship && snapshot.stale?.includes(key)) throw changed();
    if (p.threadId === "external") continue;
    const workers = links.get(key);
    if (!workers?.some((w) => w.thread.id === p.threadId && w.thread.snoozedUntil === null)) throw changed();
    const link = latestLink(workers);
    if (mergeRevision(link) !== p.revision) throw changed();
    // A second implementer may have seen a newer head, failed check or merge
    // since the preview, even while the elected worker still reports passing.
    const latest = (current ?? links).get(key);
    const visible = latest && latestLink(latest);
    const mark = notes.get(key);
    if (
      ship &&
      (!mark ||
        (p.mark !== undefined && p.mark !== mark.revision) ||
        (p.markId !== undefined && p.markId !== mark.id) ||
        mark.threadId !== p.threadId ||
        !marksReady(mark.body, link) ||
        link.pr?.below === undefined ||
        !visible || visible.pr?.below === undefined ||
        mergeRevision(visible) !== p.revision || !marksReady(mark.body, visible) ||
        snapshot.edits?.[key] !== p.afterEdit)
    )
      throw changed();
  }
  if (!ship) return;
  if (
    snapshot.items.some(
      (q) => isQuestion(q) && !q.body.decided && (q.pr ? included.has(prIdentity(q.pr)!) : prs.some((p) => p.threadId === q.threadId)),
    )
  )
    throw changed();
  if (snapshot.actions?.some((a) => a.reviews.some((r) => included.has(r.ref)))) throw changed();
  for (const [ref, workers] of links) {
    const below = latestLink(workers).pr?.below;
    if (below && !included.has(ref) && included.has(ref.replace(/\d+$/, String(below)))) throw changed();
  }
}
