import { setTimeout as sleep } from "node:timers/promises";
import type { BackendEvent, Thread } from "@shared/types";
import type { Store, ThreadWatch } from "./db";
import type { Desktops } from "./desktops";
import { OPEN_STATES } from "./links";
import { coversFollowUp, passingHead, type PrFollowUps, type PrRoute } from "./prFollowUps";
import type { WatchDelivery } from "./watchDelivery";
import { ASSISTANT_UNWATCHED, WATCH_CIRCLE, type WatchEvent } from "./watches";
import type { RemoteLead } from "./workerReviews";

class WorkerBusy extends Error {}

/** The PR linked to `thread` as `ref` (owner/repo#number, any case). */
function linkedPr(thread: Thread, ref: string) {
  const link = thread.links.find(l => l.kind === "github-pr" && l.ref.toLowerCase() === ref.toLowerCase());
  if (!link) throw new Error("Choose a linked PR by owner/repo#number.");
  return link;
}

/** What choosing whom to watch needs from the rest of the backend. */
export interface WatchingHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  /** The thread, or undefined if there's none or it's withheld. */
  getThread(id: string): Thread | undefined;
  now(): number;
  /** Whether `owner`, on the paired desktop `device` if given, started the worker. */
  childOf(worker: Thread, owner: string, device?: string): boolean;
  /** The issues and PRs (lowercase refs) GitHub hasn't answered about since a reopening, for a worker or for one watch ("worker:watcher", with ":paired" after it for a watcher on another desktop). */
  unchecked(key: string): ReadonlySet<string> | undefined;
  hasActiveTasks(id: string): boolean;
  /** Stops nimis having the PR's conflicts resolved. */
  pauseConflict(ref: string): void;
  /** Stops nimis having the worker resolve conflicts. */
  holdWorkerConflicts(id: string): void;
  /** Throws, when called, if the turn the thread is in now is over, or its instructions changed. */
  turnGuard(id: string, signal?: AbortSignal): () => void;
  emit(event: BackendEvent): void;
  desktops(): Pick<Desktops, "pairedWatching" | "watchCircle">;
}

/** Which threads watch which, for what news, and with which PR to follow up on. */
export class Watching {
  private pendingFollows = new Map<string, { owner: string }>();

  constructor(
    private store: Pick<Store, "getThread" | "removeWatch" | "setWatch" | "watchersOf" | "watching">,
    private followUps: Pick<PrFollowUps, "assign" | "checkFollowQueue" | "checkFollowSession" | "followProblem" | "get" | "removePrRoute">,
    private delivery: Pick<WatchDelivery, "filterWatchNews" | "pruneQueuedNews">,
    private host: WatchingHost,
  ) {}

  /** As watchThread, once the worker is idle if it's to follow up on a PR, and no circle goes through other desktops. */
  async watchWhenIdle(owner: string, id: string, events: WatchEvent[], options: Parameters<Watching["watchThread"]>[3], signal?: AbortSignal) {
    let pending: { owner: string; recheck: () => void } | undefined;
    // Only one lead can own paid follow-up. A later watch or revocation wins during either wait.
    const reserve = () => {
      if (pending) return;
      pending = { owner, recheck: this.host.turnGuard(owner, signal) };
      this.pendingFollows.set(id, pending);
    };
    const recheck = () => {
      signal?.throwIfAborted();
      if (pending) {
        if (this.pendingFollows.get(id) !== pending) throw new Error("PR follow-up was cancelled or replaced.");
        pending.recheck();
      }
    };
    try {
      for (;;) {
        recheck();
        try {
          // Validate the watch and wait for an idle worker before reading other desktops.
          const { exits, tookOver } = this.watchThread(owner, id, events, options, true);
          if (!exits) return tookOver;
          if (options?.followPr) reserve();
          if (await this.host.desktops().watchCircle(owner, exits)) throw new Error(WATCH_CIRCLE);
          recheck();
          return this.watchThread(owner, id, events, options).tookOver;
        } catch (error) {
          if (!(error instanceof WorkerBusy)) throw error;
          reserve();
          await sleep(250, undefined, { signal });
        }
      }
    } finally {
      if (pending && this.pendingFollows.get(id) === pending) this.pendingFollows.delete(id);
    }
  }

  /** The linked PR `ref` names on `threadId`, as watch_thread takes verbosePr. */
  linkedPrRef(threadId: string, ref: string): string {
    return linkedPr(this.host.thread(threadId), ref).ref;
  }

  /**
   * Has `watcherId` watch `watchedId` for these kinds of news (in place of any it watched for before):
   * it hears from nimis when that thread finishes, fails or is stopped, needs an answer, or its PR is
   * merged, closed or starts to conflict, as chosen. Refuses a watch that would make news go round in
   * a circle (a thread watching itself, or one that hears about it), where each thread's turn on the
   * news could end in news for the next, for ever.
   */
  watchThread(watcherId: string, watchedId: string, events: WatchEvent[],
    options: { verbosePr?: string; maxTurns?: number; followPr?: string; continueOnPass?: boolean; userRequested?: boolean } = {},
    deferPaired = false, paired?: RemoteLead & { key: string; stale: boolean }): { exits?: string[]; tookOver?: boolean } {
    const parent = paired ? undefined : this.host.thread(watcherId);
    const worker = this.host.thread(watchedId);
    if (worker.assistant) throw new Error(ASSISTANT_UNWATCHED);
    if (!events.length) throw new Error("Choose at least one kind of news to watch for (unwatch stops watching).");
    if (watcherId === watchedId) throw new Error("A thread can't watch itself.");
    const paths = this.watchPaths(watchedId);
    if (paths.local.has(watcherId)) throw new Error(WATCH_CIRCLE);
    const linked = (ref: string) => linkedPr(worker, ref);
    const verbose = options.verbosePr === undefined ? undefined : linked(options.verbosePr).ref;
    const follow = options.followPr === undefined ? undefined : linked(options.followPr);
    if (options.continueOnPass && !follow) throw new Error("Choose followPr first.");
    const watcherKey = watchedId + ":" + watcherId + (paired ? ":paired" : "");
    if (follow && [watchedId, watcherKey].some(key => this.host.unchecked(key)?.has(follow.ref.toLowerCase())))
      throw new Error("Wait for a successful PR refresh after reopening before assigning follow-up.");
    // On the user's request, any implementing worker, not just the watcher's own child.
    // A thread that took it over that way keeps managing it without asserting the request again.
    const previous = this.followUps.get(watchedId);
    const same = previous?.parent === watcherId && previous.paired?.device === paired?.device;
    const requested = !!follow && !this.host.childOf(worker, watcherId, paired?.device) && (!!options.userRequested || (!!previous?.requested && same));
    if (follow) {
      const problem = this.followUps.followProblem(parent, worker, requested, paired && { ...paired, owner: watcherId });
      if (problem) throw new Error(problem);
      if (parent) this.followUps.checkFollowSession(parent, watchedId, follow.ref);
      if (paired?.stale) throw new Error("Instructions changed. Recheck the assignment.");
      this.followUps.checkFollowQueue(worker, watchedId);
      if (!OPEN_STATES.has(follow.state)) throw new Error("The PR must be open.");
      if (!follow.pr?.head) throw new Error("Refresh the PR to verify its head.");
      if (follow.role !== "implementing") throw new Error("The worker must implement this PR.");
      if (!coversFollowUp(events)) throw new Error("Watch finished, failed, stopped, needs-input and pr.");
      // Follow-up the user handed to another thread stays there until they ask otherwise, even for the worker's parent.
      if (previous?.requested && !same && !options.userRequested)
        throw new Error("Another thread follows this worker's PR because the user asked it to. Pass userRequested only if the user asked you to take it back.");
      if (worker.status === "awaiting-approval") throw new Error("Worker needs input. Resolve the pending request first.");
      if (worker.status !== "idle" || this.host.hasActiveTasks(watchedId)) throw new WorkerBusy("Waiting for the worker to finish.");
    }
    if (parent && deferPaired && paths.exits.length && !parent.assistant && !this.store.watching(watcherId).some(w => w.threadId === watchedId))
      return { exits: paths.exits };
    if (!paired) this.store.setWatch(watcherId, watchedId, events, this.host.now(), verbose);
    if (follow || this.pendingFollows.get(watchedId)?.owner === watcherId) this.pendingFollows.delete(watchedId);
    if (follow) {
      // Following another thread's route takes it over with a fresh budget.
      const route: PrRoute = previous?.linkId === follow.id && same ? { ...previous } : {
        parent: watcherId, linkId: follow.id, ref: follow.ref, baseline: follow.pr!,
        remaining: options.maxTurns ?? 3, automatic: false, pass: undefined, blockedSince: undefined, ...(requested && { requested: true as const }),
      };
      if (options.continueOnPass) route.pass ??= { since: this.host.now(), alreadyPassed: passingHead(follow.pr!) };
      else route.pass = undefined;
      if (paired) route.paired = { device: paired.device, key: paired.key };
      if (parent?.snoozedUntil != null || worker.snoozedUntil !== null) route.asleepSince ??= this.host.now();
      this.followUps.assign(watchedId, route);
    } else if (same) {
      this.host.pauseConflict(previous.ref);
      this.followUps.removePrRoute(watchedId);
    }
    // The user's request made this the owner of a worker it didn't delegate, or of a follow-up they'd handed to another thread.
    const tookOver = !!follow && !!options.userRequested && !same && (requested || !!previous?.requested);
    if (paired) return { tookOver };
    this.refreshAssistantWatches(watcherId);
    this.delivery.filterWatchNews(watcherId, watchedId, (item) => events.includes(item.event) && (!item.status || !verbose || item.status.ref === verbose));
    return { tookOver };
  }

  /** Stops `watcherId` watching `watchedId`; whether it was. */
  unwatchThread(watcherId: string, watchedId: string): boolean {
    if (this.store.getThread(watchedId)?.parentId === watcherId) this.host.holdWorkerConflicts(watchedId);
    if (this.followUps.get(watchedId)?.parent === watcherId) this.followUps.removePrRoute(watchedId);
    if (this.pendingFollows.get(watchedId)?.owner === watcherId) this.pendingFollows.delete(watchedId);
    const removed = this.store.removeWatch(watcherId, watchedId);
    if (removed) {
      // Unwatch revokes delivery. Keep pending freshness checks so reassigning
      // before the first successful refresh cannot replay dormant PR activity.
      this.delivery.pruneQueuedNews(watcherId, watchedId, false);
      this.refreshAssistantWatches(watcherId);
    }
    this.delivery.filterWatchNews(watcherId, watchedId, () => false);
    return removed;
  }

  refreshWatchingAssistant(watchers: ThreadWatch[]): void {
    if (!watchers.length) return;
    for (const watcher of watchers) {
      const thread = this.store.getThread(watcher.threadId);
      if (thread?.assistant) this.host.emit({ type: "thread-updated", thread });
    }
  }

  /** After `watcherId`'s watches changed: its PR assignments may have too. */
  refreshAssistantWatches(watcherId: string): void {
    const thread = this.store.getThread(watcherId);
    if (thread?.assistant) this.host.emit({ type: "thread-updated", thread });
    this.host.emit({ type: "assignments-changed" });
  }

  /** The threads `threadId` watches, and those watching it, with the kinds of news each watch is for. */
  watchesOf(threadId: string, activeOnly = false): { watching: ThreadWatch[]; watchedBy: ThreadWatch[] } {
    if (activeOnly && this.store.getThread(threadId)?.settledAt !== null) return { watching: [], watchedBy: [] };
    return { watching: this.store.watching(threadId, activeOnly), watchedBy: this.store.watchersOf(threadId, activeOnly) };
  }

  /** Only a new local edge needs to follow paths through other desktops. */
  checkWatchPaths(owner: string, id: string) {
    const target = this.host.getThread(id);
    if (!target || target.assistant || id === owner || this.host.getThread(owner)?.assistant || this.store.watching(owner).some(w => w.threadId === id)) return;
    const { exits } = this.watchPaths(id);
    if (exits.length) return this.host.desktops().watchCircle(owner, exits);
  }

  /** Follow local watches up to each edge leaving this Mac. Only those exits travel over the wire. */
  watchPaths(from: string) {
    const exits = new Set<string>();
    const seen = new Set([from]);
    const next = [from];
    while (next.length) {
      const current = next.pop()!;
      for (const { threadId } of this.host.desktops().pairedWatching(current)) exits.add(threadId);
      for (const { threadId: id } of this.store.watching(current)) {
        if (!seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
    }
    return { local: seen, exits: [...exits] };
  }
}
