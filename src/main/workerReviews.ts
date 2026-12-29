import { randomUUID } from "node:crypto";
import { autoSettles, type PermissionMode, permissionWithin, type Schedule, type Settings, type StoredEvent, type Thread } from "@shared/types";
import type { Store } from "./db";
import type { Desktops } from "./desktops";
import { unchangedWorker } from "./git";
import { DONE_STATES } from "./links";
import { watchesReview } from "./watches";

/** The thread on a paired desktop that leads a worker here, and what it may do. */
export type RemoteLead = { device: string; permissionMode: PermissionMode };

/** What reviewing workers needs from the rest of the backend. */
export interface WorkerReviewHost {
  /** The thread, or undefined if there's none or it's withheld. */
  getThread(id: string): Thread | undefined;
  hidden(id: string): boolean;
  settings(): Settings;
  schedules(): Schedule[];
  /** Whether the thread's permissions are being changed right now. */
  changingPermissions(id: string): boolean;
  /** Whether the thread's last turn went well and nothing in it runs, waits or is about to. */
  quiet(id: string): boolean;
  /** Whether the thread has work running, or work it still waits for. */
  pendingWork(thread: Thread): boolean;
  /** Whether `owner`, on the paired desktop `device` if given, started the worker. */
  childOf(worker: Thread, owner: string, device?: string): boolean;
  /** The messages sent to the thread's session that no result has answered yet. */
  turnMessages(threadId: string): readonly { uuid: string }[] | undefined;
  /** Settles the worker for `owner`. */
  settle(id: string, owner: string): Promise<void>;
  desktops(): Pick<Desktops, "checkReport" | "finishReview" | "otherPairedWatcher" | "pairedWatching" | "reviewActive">;
}

/** Workers that finished the one turn they were delegated, and their owners' reviews of them, which settle them. Kept in memory only. */
export class WorkerReviews {
  // Only live, directly delegated, single-turn assignments. A restart, follow-up,
  // explicit settlement or a second turn permanently drops eligibility.
  private assignments = new Map<string, { branch?: string | null; end?: number }>();
  /** `child` is false for another thread's worker, which only the user's request lets `owner` complete. */
  private reviews = new Map<string, { device?: string; confirmed?: boolean; owner: string; turn: string; end: number; token: string; child: boolean; confirmedAfter?: number }>();

  constructor(
    private store: Pick<Store, "finalReply" | "getProject" | "getValue" | "listMessageEvents" | "turnCommit" | "watchersOf" | "watching">,
    private host: WorkerReviewHost,
  ) {}

  /** Whether any worker has a review. */
  get hasReviews(): boolean {
    return this.reviews.size > 0;
  }

  /** A local assignment has no checkout of its own to remove. Worktrees wait for allocation. */
  assign(id: string, workspace: Thread["workspace"]): void {
    this.assignments.set(id, workspace === "local" ? { branch: null } : {});
  }

  endAssignment(id: string): void {
    this.assignments.delete(id);
  }

  /** The thread asked for something after its assignment ended, so it can't be completed by a review any more. */
  stillWorking(id: string): void {
    if (this.assignments.get(id)?.end) this.assignments.delete(id);
  }

  /** The worker's worktree was created on `branch`. */
  allocated(id: string, branch: string): void {
    const assignment = this.assignments.get(id);
    if (assignment && assignment.branch === undefined) assignment.branch = branch;
  }

  /** The worker's worktree was seen on `branch`: any but its own ends the assignment for good. */
  checkedOut(id: string, branch: string | null | undefined): void {
    const assignment = this.assignments.get(id);
    if (assignment && assignment.branch !== null && branch !== assignment.branch) this.assignments.delete(id);
  }

  /** What an event stored for the thread says about its assignment. */
  noticed({ threadId, event, seq }: StoredEvent): void {
    const assignment = this.assignments.get(threadId);
    if (assignment) {
      // Work the worker takes on (an implementing link) ends it too; a PR it only reviews doesn't (see finishedAssignment).
      if (assignment.end || event.kind === "user" || (event.kind === "linked" && event.link.role === "implementing") || event.kind === "interrupted"
        || event.kind === "denied" || event.kind === "error" || (event.kind === "auto-answered" && !event.allowed)) {
        this.assignments.delete(threadId);
      } else if (event.kind === "turn-end") {
        if (assignment.branch !== undefined && event.ok && !event.agent && this.host.quiet(threadId)) assignment.end = seq;
        else this.assignments.delete(threadId);
      }
    }
  }

  /** The thread was settled or deleted. */
  forget(id: string): void {
    this.assignments.delete(id);
    this.reviews.delete(id);
  }

  private coordinatorMode(owner: string) {
    const t = this.host.getThread(owner);
    if (t && t.settledAt === null && !this.host.changingPermissions(owner)) return t.permissionMode;
  }

  /**
   * A delegated worker that finished its one turn and can be settled once its owner reviewed it. Not
   * while it's implementing anything still open (a PR, an issue, a ticket whose state isn't known to be
   * done): that work isn't finished. Nor while it re-reviews a PR on each push, which settling would
   * stop. A one-off review may finish before the PR closes. `anyOwner`, for the user's
   * request, reaches another thread's worker too: its parent no longer holds it.
   */
  private finishedAssignment(owner: string, id: string, anyOwner = false, remote?: RemoteLead) {
    const assignment = this.assignments.get(id);
    if (assignment?.branch === undefined || !assignment.end || !this.host.quiet(id)) return;
    const mode = remote?.permissionMode ?? this.coordinatorMode(owner);
    if (!mode || mode === "plan") return;
    const t = this.host.getThread(id);
    if (!t || (remote && this.host.hidden(id)) || (!anyOwner && !this.host.childOf(t, owner, remote?.device)) || !permissionWithin(t.permissionMode, mode) || this.host.changingPermissions(id) || t.status !== "idle" || t.error || t.settledAt !== null || t.snoozedUntil !== null
      || this.host.pendingWork(t) || !autoSettles(t, this.host.settings())
      || (assignment.branch === null ? t.workspace !== "local" || !!t.worktreePath
        : t.branch !== assignment.branch || !t.worktreePath || t.cwd !== t.worktreePath)
      || t.links.some(l => (l.role === "implementing" && !DONE_STATES.has(l.state)) || l.reviewHead !== undefined)
      || this.store.watching(id).length || this.host.desktops().pairedWatching(id).length
      || this.host.schedules().some(s => s.threadId === id || s.creatorId === id)) return;
    const reviews = t.links.filter(l => l.kind === "github-pr" && l.role === "reviewing" && !DONE_STATES.has(l.state)).map(l => l.ref);
    if (this.host.desktops().otherPairedWatcher(id, owner, remote?.device, anyOwner ? this.store.getValue("pairedLead:" + id) : null, reviews)
      || this.store.watchersOf(id).some(w => watchesReview(w, reviews) || (w.threadId !== owner && !(anyOwner && w.threadId === t.parentId)))) return;
    return { thread: t, branch: assignment.branch, end: assignment.end };
  }

  // The competing review may belong to a turn on another Mac. Only that Mac knows
  // whether the turn is over or its final report is still being verified.
  async reviewForTool(owner: string, id: string, remote?: RemoteLead & { turn: string }) {
    const existing = this.reviews.get(id);
    const worker = this.host.getThread(id);
    if (existing?.device && worker && (existing.owner !== owner || existing.device !== remote?.device)
      && (existing.confirmed || !this.host.childOf(worker, owner, remote?.device))) {
      const turn = remote?.turn ?? this.reviewTurn(owner);
      if (!turn || await this.host.desktops().reviewActive(existing.device, id, existing.token, existing.owner, existing.turn)) return;
      if (this.reviews.get(id) !== existing || (!remote && this.reviewTurn(owner) !== turn)) return;
      this.reviews.delete(id);
    }
    return this.reviewWorker(owner, id, remote);
  }

  /**
   * A full get_thread offers a review token bound to this finished assignment. Another thread's
   * finished worker gets one too, which complete_worker accepts only on the user's request.
   */
  reviewWorker(owner: string, id: string, remote?: RemoteLead & { turn: string }): string | undefined {
    const turn = remote?.turn ?? this.reviewTurn(owner);
    if (!turn) return;
    const assignment = this.finishedAssignment(owner, id, true, remote);
    if (!assignment || !this.store.finalReply(id, assignment.end)) return;
    const child = this.host.childOf(assignment.thread, owner, remote?.device);
    // One review per worker: another thread's confirmed completion stands, and its parent's current review outranks the rest.
    const existing = this.reviews.get(id);
    if (existing && (existing.owner !== owner || existing.device !== remote?.device) && (existing.confirmed || existing.confirmedAfter !== undefined
      || (!child && (existing.device || this.host.turnMessages(existing.owner)?.[0]?.uuid === existing.turn)))) return;
    const token = randomUUID();
    this.reviews.set(id, { owner, device: remote?.device, turn, end: assignment.end, token, child });
    return token;
  }

  reviewTurn(owner: string) {
    const pending = this.host.turnMessages(owner);
    const mode = this.coordinatorMode(owner);
    if (mode && mode !== "plan" && pending?.length === 1) return pending[0].uuid;
  }

  // Keep the report boundary on the lead's Mac. The worker's Mac holds the actual review.
  recordPairedReview(owner: string, id: string, device: string, token: string, turn: string) {
    if (turn !== this.reviewTurn(owner)) throw new Error("The requesting turn changed during setup.");
    this.reviews.set(id, { owner, turn, device, token, end: 0, child: false,
      confirmedAfter: this.store.listMessageEvents(owner, 1)[0].seq });
  }

  /** Returns what the user's request overrode, if anything. */
  confirmWorker(owner: string, id: string, token: string, userRequested = false, remote?: RemoteLead & { turn: string }): string | undefined {
    const review = this.reviews.get(id);
    const turn = remote?.turn ?? this.reviewTurn(owner);
    if (!turn || !review || review.device !== remote?.device || review.owner !== owner || review.token !== token || (!userRequested && turn !== review.turn)
      || this.finishedAssignment(owner, id, !review.child, remote)?.end !== review.end) {
      throw new Error("No current review of this completed assignment. Get a fresh completionToken from get_thread in this turn (if messages joined it, in your next one), or leave the worker active. If the user wants it dropped, settle it with settle_thread instead.");
    }
    if (!review.child && !userRequested) throw new Error("Another thread delegated this worker. If the user asked you to complete it, pass userRequested; otherwise leave it to its parent.");
    const overrode = [...(review.child ? [] : ["another thread delegated it"]), ...(turn === review.turn ? [] : ["your review is from an earlier turn"])];
    review.turn = turn;
    if (remote) review.confirmed = true;
    else review.confirmedAfter = this.store.listMessageEvents(owner, 1)[0].seq;
    return overrode.length ? `Accepted on the user's request although ${overrode.join(" and ")}.` : undefined;
  }

  finishReviews(owner: string, turn: string | undefined, end: number | undefined): void {
    const reviews = [...this.reviews].filter(([, review]) => review.owner === owner && review.confirmedAfter !== undefined);
    if (!reviews.length) return;
    for (const [id] of reviews) this.reviews.delete(id);
    if (!turn || !this.host.quiet(owner)) return;
    const report = this.store.finalReply(owner, end);
    if (!report) return;
    for (const [id, review] of reviews) {
      if (review.turn !== turn || review.confirmedAfter === undefined || report <= review.confirmedAfter) continue;
      const settlement = review.device
        ? this.host.desktops().finishReview(review.device, owner, id, review.token, report)
        : this.settleReviewedWorker(owner, id, report, !review.child);
      void settlement.catch(() => console.warn(`[nimis] Could not verify settlement for ${id}`));
    }
  }

  reportCurrent(owner: string, report: number) {
    return this.host.quiet(owner) && this.host.getThread(owner)?.status === "idle"
      && this.store.listMessageEvents(owner, 1)[0]?.seq === report && this.coordinatorMode(owner);
  }

  async finishPairedReview(owner: string, id: string, remote: RemoteLead, token: string, report: number) {
    const review = this.reviews.get(id);
    if (!review?.confirmed || review.owner !== owner || review.device !== remote.device || review.token !== token) return;
    await this.settleReviewedWorker(owner, id, report, !review.child, { ...remote, token });
  }

  private async settleReviewedWorker(owner: string, id: string, report: number, anyOwner: boolean, remote?: RemoteLead & { token: string }): Promise<void> {
    const assignment = this.finishedAssignment(owner, id, anyOwner, remote);
    if (!assignment) return;
    const { thread, branch, end } = assignment;
    if (remote) {
      const mode = await this.host.desktops().checkReport(remote.device, id, remote.token, report);
      if (!mode || this.reviews.get(id)?.token !== remote.token || !this.host.getThread(id)) return;
      remote.permissionMode = mode;
    }
    // The checkout can change during the network round trip without any thread event.
    if (branch !== null) {
      const repo = this.store.getProject(thread.projectId)?.path;
      const commit = this.store.turnCommit(id, end);
      if (!repo || !commit || !await unchangedWorker(repo, thread.cwd, branch, commit)) return;
    }
    if (remote ? this.reviews.get(id)?.token !== remote.token || !this.host.getThread(id) : !this.reportCurrent(owner, report)) return;
    // No await between the final state check and the worker being marked settled.
    const current = this.finishedAssignment(owner, id, anyOwner, remote);
    if (!current || current.branch !== branch || current.thread.cwd !== thread.cwd) return;
    await this.host.settle(id, owner);
    console.info(`[nimis] Settled worker ${id} after owner report ${report}`);
  }
}
