import { createHash, randomUUID } from "node:crypto";
import { isBusy, replyText, type Settings, type Thread, type ThreadLink } from "@shared/types";
import { compactReports, frameWatchNote, watchNoteLines } from "@shared/watchNote";
import { parseWatchLine, type WorkerUpdate } from "@shared/watchUpdate";
import { prIdentity } from "@shared/workDecision";
import type { Approvals } from "./approvals";
import type { Store, StoredQueuedMessage, ThreadWatch } from "./db";
import type { Desktops } from "./desktops";
import { OPEN_STATES } from "./links";
import { type PrRoute, ROUTINE_PR_REPLY, routinePrReply } from "./prFollowUps";
import { type AssistantUpdater, type UpdateItem, updateRef, updatesActive, updatesQuiet } from "./proactive";
import type { Snoozing } from "./snoozing";
import { newsEvent, type WatchEvent, type WatchNews, watchReport } from "./watches";

export interface WatchItem {
  update?: WorkerUpdate;
  github?: UpdateItem;
  legacyGoal?: string;
  status?: Extract<WatchNews, { head: string }>;
  event: WatchEvent;
  source: string;
  key: string;
  line: string;
  urgent: boolean;
  seq?: number;
  /** The worker's turn came only from GitHub updates. */
  fromUpdates?: true;
  /** What became of checks the thread itself watched (see checkWatches.ts): final, so it's never rechecked. */
  checks?: true;
}

interface QueuedWatch {
  /** Absent on older versions, which indexed turn sequences by rendered line. */
  reports?: WatchItem[];
  hash: string;
  /** Rows to discard when the open editor releases the original note unchanged. */
  omit?: number[];
  /** Message sequence when each report was generated, keyed by a digest of its row. */
  sequences?: Record<string, number>;
  snoozed?: boolean;
}

interface HeldNews extends WatchItem {
  worker: string;
  watcher: string;
  editorRow?: string;
  ref?: string;
}

interface WatchBatch {
  threads: Map<string, WatchItem[]>;
  timer?: ReturnType<typeof setTimeout>;
  flushing?: boolean;
  retryMs?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

const WATCH_QUEUE = "watchQueue.v1";
const watchDigest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Compatibility boundary for old authenticated notes and previously held rows. */
function legacyReport(line: string, sequences?: QueuedWatch["sequences"]): WatchItem {
  const raw = "- " + line;
  const row = parseWatchLine(raw);
  const base = { line, urgent: false, key: line };
  if (!row || "goal" in row) return { ...base, event: "finished", source: line, legacyGoal: row?.id };
  const worker = { ...base, update: row };
  if (row.rollup) {
    const { ref, head, kind } = row.rollup;
    const event = kind === "ci" ? "pr-ci" : "pr-review";
    return { ...worker, event, source: event + ":" + ref.toLowerCase(), status: { kind: event, ref, head } };
  }
  if (row.status === "Finished" || row.status === "Failed" || row.status === "Stopped") {
    return { ...worker, event: row.status.toLowerCase() as WatchEvent, source: "turn", seq: sequences?.[watchDigest(raw)] };
  }
  if (row.approvalId) return { ...worker, event: "needs-input", source: row.approvalId };
  const ref = /(?:^| |\[)([\w.-]+\/[\w.-]+#\d+)(?:\]\(\S+\))?$/.exec(row.pr ?? "")?.[1];
  return { ...worker, event: "pr", source: ref ?? "", key: row.status === "Needs follow-up" ? "stalled" : row.status.toLowerCase() };
}

export function watchFields(reports?: WatchItem[]) {
  if (!reports?.length || !(reports.every(item => item.update || item.github) || reports.some(item => item.checks))) return {};
  return { watchUpdates: reports.map(item => item.update ?? { github: item.line, warning: item.urgent }) };
}

/** What telling watchers needs from the rest of the backend. */
export interface WatchDeliveryHost {
  settings(): Settings;
  now(): number;
  /** Whether nimis is still taking up what it quit in the middle of. */
  launching(): boolean;
  quitting(): boolean;
  /** How long routine news is gathered before it's told. */
  batchMs(): number;
  /** The thread, unless it's settled, settling once its turn ends, being deleted or disabled. One about to settle for its merged PRs still hears news. */
  eligibleWatcher(id: string): Thread | undefined;
  inTurn(id: string): boolean;
  /** The thread's questions on the dashboard that wait for the user. */
  asks(id: string): { id: string; question: string; at: number }[];
  /** Whether the thread's last turn was stopped or cut off. */
  turnStopped(id: string): boolean;
  /** Whether the thread's turn, or the sub-agent `news` is about, works on what the user asked it for directly. */
  directTurn(id: string, news: WatchNews): boolean;
  /** What's known of the thread's turn for reports: whether its assistant was told, and the last event before a background report. */
  reportOrigin(id: string): { announced?: true; after?: number } | undefined;
  /** The assistant watching the thread hears of its result now, and needn't again. */
  setAnnounced(id: string): void;
  /** Whether the user is still owed an alert about the thread's result. */
  owesAlert(id: string): boolean;
  /** Whether only GitHub updates led to the thread's turn, or to the sub-agent's work. */
  fromUpdates(id: string, agentId?: string): boolean;
  /** Whether nimis has the thread resolve the PR's conflict itself. */
  handlesConflict(thread: Thread, link: ThreadLink): boolean;
  /**
   * The issues and PRs (lowercase refs) GitHub hasn't answered about since a reopening, for a worker or for one watch ("worker:watcher").
   * "conflict:" before one means only whether it conflicts is still unknown.
   */
  unchecked(key: string): ReadonlySet<string> | undefined;
  /** What the thread's project is called in a note. */
  projectName(projectId: string): string | undefined;
  /** Whether the user has the queued message open in the editor. */
  editing(messageId: string): boolean;
  queuePaused(id: string): boolean;
  clearEmptyPause(id: string): void;
  /** The queued message being sent to the thread right now. */
  sending(id: string): string | undefined;
  /** Whether the thread waits to be resumed after a restart. */
  resuming(id: string): boolean;
  emitQueue(id: string): void;
  forgetQueuedItem(item: StoredQueuedMessage): void;
  /** Whether nimis queued the message as watch news and nobody has edited it. */
  queuedAsNews(messageId: string): boolean;
  markAsNews(messageId: string): void;
  /** Throws if there's no such thread or it can't be sent a message now. A usage stop isn't checked (see usageStopped). */
  checkCanSend(id: string): void;
  /** Whether the thread's provider is stopped at the user's weekly usage limit. */
  usageStopped(id: string): boolean;
  /** Pauses the thread's queue for that stop, until it's resumed. */
  pauseForUsage(id: string): void;
  /** Sends the thread a note of news, or queues it. */
  deliver(id: string, text: string, reports: WatchItem[]): void;
  /** The PR follow-up on the worker, if any. */
  followUp(worker: string): PrRoute | undefined;
  approvals(): Pick<Approvals, "get">;
  assistantUpdater(): Pick<AssistantUpdater, "restoreItem" | "restoreRequest">;
  desktops(): Pick<Desktops, "remotePrNews">;
  snoozing(): Pick<Snoozing, "rejoin" | "resumeNews" | "resuming">;
}

/** Tells threads the news of those they watch: gathers it, holds it while either is snoozed, and keeps the notes waiting in queues current. */
export class WatchDelivery {
  // Held reports carry no authority. Explicit PR assignments persist separately.
  private heldNews: HeldNews[] = [];
  // Restart restores data for pruning and display, never editing authority.
  private queuedWatches = new Map<string, QueuedWatch>();
  /** Pending news in first-seen thread order for each watcher. */
  private watchNews = new Map<string, WatchBatch>();

  constructor(
    private store: Pick<Store, "dequeue" | "enqueue" | "finalReply" | "getAssistantThread" | "getQueued" | "getThread" | "getValue" | "inputsSince" | "lastMessageAt" | "lastSuccessfulEnd" | "listMessageEvents" | "listQueue" | "setQueuedOrigin" | "setSetting" | "snoozedRefs" | "updateQueuedMessage" | "watchersOf" | "watching">,
    private host: WatchDeliveryHost,
  ) {}

  /** Takes up the notes still queued from before a restart. */
  restoreQueued(): void {
    const notes = this.store.getValue<Record<string, QueuedWatch>>(WATCH_QUEUE) ?? {};
    for (const [id, note] of Object.entries(notes)) {
      const item = this.store.getQueued(id);
      if (!item || item.attachments.length || note.hash !== watchDigest(item.text)) continue;
      note.reports ??= watchNoteLines(item.text)?.map(line => legacyReport(line.slice(2), note.sequences));
      if (note.reports) this.queuedWatches.set(id, note);
    }
    for (const [id, note] of this.queuedWatches) {
      if (note.omit) this.releaseWatchNote(this.store.getQueued(id)!, note);
    }
  }

  /** Takes up the news held before a restart. */
  restoreHeld(): void {
    this.heldNews = this.store.getValue<HeldNews[]>("snoozedNews") ?? [];
    for (const row of this.heldNews) {
      // Older held turns used serialized news, including the full reply, as their key.
      if (row.source === "turn" && !row.update) row.key = watchDigest(row.key);
    }
  }

  /** The news held until its watcher and worker are awake, or its note is no longer being edited. */
  get held(): readonly HeldNews[] {
    return this.heldNews;
  }

  holdsFor(watcher: string): boolean {
    return this.heldNews.some(row => row.watcher === watcher);
  }

  /** Whether news for the watcher is being gathered, to go as one note. */
  gathering(watcher: string): boolean {
    return this.watchNews.has(watcher);
  }

  /** Whether any batch being gathered has news of the worker that `matches`. */
  gathers(worker: string, matches: (item: WatchItem) => boolean): boolean {
    return [...this.watchNews.values()].some(batch => batch.threads.get(worker)?.some(matches));
  }

  /** What a queued message made of news reports, if it's one. */
  note(messageId: string): QueuedWatch | undefined {
    return this.queuedWatches.get(messageId);
  }

  /** Holds everything being gathered. */
  holdAll(): void {
    for (const watcher of [...this.watchNews.keys()]) this.holdBatches(watcher);
  }

  /** The approval was answered, so news of it still being gathered isn't told. */
  forgetApproval(id: string, approvalId: string): void {
    for (const watcherId of this.watchNews.keys()) {
      this.filterWatchNews(watcherId, id, (item) => item.source !== approvalId);
    }
  }

  /** Drops the news held for a thread being deleted, or about it. */
  forgetThread(threadId: string): void {
    if (this.heldNews.length) this.saveHeld(this.heldNews.filter(row => row.watcher !== threadId && row.worker !== threadId));
  }

  sleeping({ watcher, worker }: HeldNews): boolean {
    return this.store.getThread(watcher)?.snoozedUntil != null || this.store.getThread(worker)?.snoozedUntil != null;
  }

  // Older versions could queue proactive GitHub lines behind a busy assistant.
  // Only inspect the fixed prefix of an authenticated generated row.
  private githubSource(line: string): string | undefined {
    const match = /^GitHub ([\w.-]+\/[\w.-]+): (?:new issue|issue|new PR|you're asked to review PR|new commits on PR) #(\d+) /.exec(line);
    return match ? prIdentity(match[1] + "#" + match[2]) : undefined;
  }

  private saveHeld(rows: HeldNews[]): void {
    this.store.setSetting("snoozedNews", rows);
    const previous = new Set(this.heldNews.map(row => row.watcher));
    this.heldNews = rows;
    for (const id of previous) {
      this.host.clearEmptyPause(id);
    }
  }

  private hold(watcher: string, worker: string, item: WatchItem, editorRow?: string): void {
    const ref = item.status?.ref ?? (item.event === "pr" ? item.source : undefined);
    const seq = item.seq;
    if (seq !== undefined && this.heldNews.some(row => row.watcher === watcher && row.worker === worker
      && row.source === item.source && (row.seq ?? 0) > seq)) return;
    // A cancelled follow-up needs the coordinator more than the conflict it finds there anyway.
    if (item.key === "conflicts" && this.heldNews.some(row => row.watcher === watcher && row.worker === worker
      && row.source === item.source && row.key === "stalled")) return;
    const rows = this.heldNews.filter(row => row.watcher !== watcher || row.worker !== worker || row.source !== item.source);
    this.saveHeld([...rows, { ...item, watcher, worker, ref, seq, editorRow }]);
    // Held until after usage resets, it mustn't start a turn by itself then either (see deliverWatchNews).
    // GitHub updates, held under the assistant's own id, go back to their outbox.
    if (worker !== watcher && this.host.usageStopped(watcher)) this.host.pauseForUsage(watcher);
  }

  holdBatches(id: string): void {
    for (const [watcher, batch] of this.watchNews) {
      for (const [worker, items] of batch.threads) {
        if (watcher !== id && worker !== id) continue;
        for (const item of items) this.hold(watcher, worker, item);
        batch.threads.delete(worker);
      }
      if (!batch.threads.size) this.takeWatchBatch(watcher);
    }
  }

  // Peel only matching rows from untouched generated notes. Edited messages
  // belong to the user, and unrelated rows retain their place in the queue.
  holdQueuedUpdates(id: string, githubOnly = false): void {
    const changed = new Set<string>();
    const refs = new Set(this.store.getThread(id)?.links.map(l => prIdentity(l.ref)));
    for (const [key, note] of this.queuedWatches) {
      const item = this.store.getQueued(key);
      if (!item || item.attachments.length || note.hash !== watchDigest(item.text)) continue;
      const watcher = item.threadId;
      const omit = new Set(note.omit);
      note.reports?.forEach((update, index) => {
        if (omit.has(index)) return;
        // When switching recipients, leave worker reports and user messages in place.
        if (githubOnly && (watcher !== id || update.update || (!update.github && !/^GitHub[ :]/.test(update.line)))) return;
        const worker = update.update?.id ?? watcher;
        if (watcher !== id && worker !== id) {
          if (update.update) return;
          const github = update.github;
          const ref = github ? updateRef(github) : this.githubSource(update.line);
          if (!ref || !refs.has(ref)) return;
        }
        if (update.source === "turn") {
          // Older generated notes lack provenance. Only keep a matching current result.
          if (update.seq === undefined) {
            const t = this.store.getThread(worker);
            const last = this.store.listMessageEvents(worker, 1)[0];
            if (!t || !last || last.at > item.createdAt) {
              omit.add(index);
              return;
            }
            update.seq = last.seq;
          }
        }
        if (update.source) this.hold(watcher, worker, update, this.host.editing(key) ? key : undefined);
        omit.add(index);
      });
      if (omit.size === (note.omit?.length ?? 0)) continue;
      note.snoozed = true;
      note.omit = [...omit];
      if (this.host.editing(key)) this.saveQueuedWatches();
      else {
        this.releaseWatchNote(item, note);
        changed.add(watcher);
      }
    }
    for (const watcher of changed) this.host.emitQueue(watcher);
  }

  // The former recipient's snooze and reset must not delay or erase GitHub
  // updates for the new recipient. A summary alone cannot be revalidated.
  reclaimGithubReports(): void {
    if (!this.heldNews.length) return;
    const updates = this.host.settings().assistantUpdates;
    const target = this.store.getAssistantThread(updates.assistantId);
    const keep = this.heldNews.filter(row => {
      if (row.checks || row.worker !== row.watcher || row.watcher === target?.id || (row.editorRow && this.host.editing(row.editorRow))) return true;
      if (updatesActive(updates)) {
        if (row.github) this.host.assistantUpdater().restoreItem(row.github);
        else this.host.assistantUpdater().restoreRequest(row.line);
      }
      return false;
    });
    if (keep.length !== this.heldNews.length) this.saveHeld(keep);
  }

  /** Whether the thread was sent anything after `seq`, all of it by the user. */
  private onlyUserSince(threadId: string, seq: number | undefined): boolean {
    const inputs = seq === undefined ? [] : this.store.inputsSince(threadId, seq);
    return !!inputs?.length && inputs.every((e) => e.fromUser || e.directEdit);
  }

  // Wait for an actual response on open PRs. A cached head or a conflict
  // carried forward through an unknown GitHub answer cannot release a report.
  releaseNews(fresh = new Set<string>()): void {
    if (!this.heldNews.length || this.host.quitting() || this.host.snoozing().resuming || this.host.launching()) return;
    const deliver = new Map<string, HeldNews[]>();
    const subscriptions = new Map<string, ThreadWatch[]>();
    const asleep = this.store.snoozedRefs();
    const settings = this.host.settings();
    const quiet = updatesQuiet(settings, this.host.now());
    const keep: HeldNews[] = [];
    for (const row of this.heldNews) {
      const { worker, watcher, event, status, source, ref, key } = row;
      const t = this.store.getThread(worker);
      const recipient = worker === watcher ? t : this.host.eligibleWatcher(watcher);
      if (!t || !recipient) continue;
      if ((row.editorRow && this.host.editing(row.editorRow)) || t.snoozedUntil !== null || recipient.snoozedUntil !== null) {
        keep.push(row);
        continue;
      }
      let report = row;
      if (worker !== watcher && !row.update && !status) {
        report = { ...row, update: legacyReport(row.line).update };
      }
      if (row.checks) {
        // Nothing to recheck.
      } else if (worker === watcher) {
        if (!updatesActive(settings.assistantUpdates)) continue;
        if (row.github ? this.host.assistantUpdater().restoreItem(row.github) : this.host.assistantUpdater().restoreRequest(row.line)) continue;
        // Summaries have no repository to recheck. Never send one to an old destination.
        if (!this.host.eligibleWatcher(watcher) || this.store.getAssistantThread(settings.assistantUpdates.assistantId)?.id !== watcher) continue;
        const ref = row.github ? undefined : this.githubSource(row.line);
        if ((ref && asleep.has(ref)) || quiet) {
          keep.push(row);
          continue;
        }
      } else {
        if (!subscriptions.has(watcher)) subscriptions.set(watcher, this.store.watching(watcher));
        const watch = subscriptions.get(watcher)!.find(w => w.threadId === worker);
        if (!watch?.events.includes(event) || (status && watch.verbosePr && watch.verbosePr !== ref)) continue;
        if (source === "turn") {
          // An assistant isn't told of the user's own turns, so no later report replaces this one.
          if (!recipient.assistant || !this.onlyUserSince(worker, row.seq)) {
            if (this.host.inTurn(worker) || isBusy(t.status) || row.seq !== this.store.listMessageEvents(worker, 1)[0]?.seq) continue;
            if ((event === "failed") !== (t.status === "error")) continue;
          }
        } else if (event === "needs-input") {
          if (this.host.approvals().get(source)?.threadId !== worker) continue;
        } else if (ref) {
          const link = t.links.find(l => l.ref === ref);
          if (!link || (event === "pr" && link.role !== "implementing")) continue;
          if (key === "merged" || key === "closed") {
            if (link.state !== key) continue;
            if (key === "closed" && fresh.has("obsolete:" + link.id)) continue;
            if (key === "closed" && !fresh.has("closed:" + link.id)) {
              keep.push(row);
              continue;
            }
          } else {
            if (t.settledAt !== null || !OPEN_STATES.has(link.state)) continue;
            const prefix = key === "stalled" ? "observed:" : key === "conflicts" ? "known:" : key === "conflict-limit" ? "conflicts:" : "";
            if (!fresh.has(prefix + link.id)) {
              keep.push(row);
              continue;
            }
            if (key === "conflicts" && !link.pr?.conflicts) continue;
            if (key === "conflict-limit" && (!link.pr?.conflicts || link.conflictResolution?.attempts !== 3)) continue;
            if (key === "stalled" && this.host.followUp(worker)?.linkId === link.id) continue;
            if (status) {
              const current = watchReport(t, status, this.host.projectName(t.projectId));
              if (!current) {
                if (status.kind === "pr-ci" && link.pr?.head === status.head) keep.push(row);
                continue;
              }
              report = { ...row, ...current };
            }
          }
        }
      }
      const rows = deliver.get(watcher) ?? [];
      rows.push(report);
      deliver.set(watcher, rows);
    }
    for (const [watcher, rows] of deliver) {
      try {
        this.deliverWatchNews(watcher, rows.map(({ event, source, key, line, urgent, seq, status, update, github, legacyGoal, fromUpdates, checks }) =>
          ({ event, source, key, line, urgent, seq, status, update, github, legacyGoal, fromUpdates, checks })));
      } catch {
        keep.push(...rows);
      }
    }
    if (keep.length !== this.heldNews.length) this.saveHeld(keep);
  }

  recordWatchNote(id: string, text: string, reports: WatchItem[]): void {
    this.host.markAsNews(id);
    this.queuedWatches.set(id, { hash: watchDigest(text), reports });
    this.saveQueuedWatches();
  }

  private saveQueuedWatches(): void {
    this.store.setSetting(WATCH_QUEUE, Object.fromEntries(this.queuedWatches));
  }

  finishHeldEdit(id: string, unchanged: boolean): void {
    const held = this.heldNews.filter(row => row.editorRow === id);
    if (!held.length) return;
    if (!unchanged) {
      this.saveHeld(this.heldNews.filter(row => row.editorRow !== id));
      return;
    }
    for (const row of held) {
      delete row.editorRow;
      this.host.snoozing().rejoin(row.worker);
    }
    this.saveHeld(this.heldNews);
    this.reclaimGithubReports();
    queueMicrotask(() => this.host.snoozing().resumeNews());
  }

  forgetWatchNote(id: string): void {
    if (this.queuedWatches.delete(id)) this.saveQueuedWatches();
  }

  releaseWatchNote(item: StoredQueuedMessage, note: QueuedWatch): void {
    if (item.attachments.length || note.hash !== watchDigest(item.text)) return;
    const reports = note.reports?.filter((_, index) => !note.omit?.includes(index));
    if (!reports) return;
    if (reports.length) {
      const text = frameWatchNote(reports.map(item => item.line));
      this.store.updateQueuedMessage(item.id, text, []);
      this.queuedWatches.set(item.id, { hash: watchDigest(text), reports });
      this.saveQueuedWatches();
    } else {
      this.store.dequeue(item.id);
      this.host.forgetQueuedItem(item);
    }
  }

  /** Drop only the affected rows from mixed batches. A worker's final outcome
   * still belongs to an active parent, even when the worker auto-settles. */
  pruneQueuedNews(watcher: string, worker?: string, keepFinal = true): void {
    if (!this.queuedWatches.size) return;
    let changed = false;
    for (const item of this.store.listQueue(watcher)) {
      const note = this.queuedWatches.get(item.id);
      if (!note || item.attachments.length || this.host.sending(watcher) === item.id) continue;
      const omit = new Set(note.omit);
      note.reports?.forEach(({ update, checks, source, event, key }, index) => {
        if (!(update || checks) || (worker && update?.id !== worker)) return;
        if (worker && keepFinal && (source === "turn" || (event === "pr" && (key === "merged" || key === "closed")))) return;
        omit.add(index);
      });
      if (!omit.size) continue;
      note.omit = [...omit];
      if (this.host.editing(item.id)) this.saveQueuedWatches();
      else {
        this.releaseWatchNote(item, note);
        changed = true;
      }
    }
    if (changed) this.host.emitQueue(watcher);
  }

  suspendWatches(id: string): ThreadWatch[] {
    if (this.takeWatchBatch(id)) this.host.clearEmptyPause(id);
    if (this.heldNews.length) this.saveHeld(this.heldNews.filter(row => row.watcher !== id));
    this.pruneQueuedNews(id);
    const watchers = this.store.watchersOf(id);
    for (const { threadId: watcher } of watchers) {
      this.filterWatchNews(watcher, id, item => item.source === "turn" ||
        (item.event === "pr" && (item.key === "merged" || item.key === "closed")));
      this.pruneQueuedNews(watcher, id);
    }
    return watchers;
  }

  // What suspendWatches drops: held and batched updates, and update rows in its queued watch notes.
  undeliveredNews(id: string): number {
    let dropped = this.heldNews.filter(row => row.watcher === id).length
      + [...(this.watchNews.get(id)?.threads.values() ?? [])].reduce((n, items) => n + items.length, 0);
    for (const item of this.store.listQueue(id)) {
      const note = this.queuedWatches.get(item.id);
      if (!note || item.attachments.length || this.host.sending(id) === item.id) continue;
      const omit = new Set(note.omit);
      dropped += note.reports?.filter((report, index) => (report.update || report.checks) && !omit.has(index)).length ?? 0;
    }
    return dropped;
  }

  /**
   * The line a watcher's note gives PR `news` of `threadId` that waited, rechecked as held news is
   * before release (see releaseNews): "wait" while a CI rollup on the same head is still pending,
   * nothing once the news no longer holds.
   */
  currentPrNews(threadId: string, news: Extract<WatchNews, { ref: string }>): string | "wait" | undefined {
    const t = this.store.getThread(threadId);
    const link = t?.links.find(l => l.ref === news.ref);
    if (!t || !link || (news.kind === "pr" && link.role !== "implementing")) return;
    if (news.kind === "pr" && (news.change === "merged" || news.change === "closed")) {
      if (link.state !== news.change) return;
    } else {
      if (t.settledAt !== null || !OPEN_STATES.has(link.state)) return;
      if (news.kind === "pr" && news.change === "conflicts" && !link.pr?.conflicts) return;
      if (news.kind === "pr" && news.change === "stalled") {
        if (news.conflictLimit ? !link.pr?.conflicts || link.conflictResolution?.attempts !== 3 : this.host.followUp(threadId)?.linkId === link.id) return;
      }
    }
    const line = watchReport(t, news, this.host.projectName(t.projectId))?.line;
    return line ?? (news.kind === "pr-ci" && link.pr?.head === news.head ? "wait" : undefined);
  }

  /** How the turn of a thread that just stopped working ended, for its watchers. */
  turnNews(thread: Thread, cutShort: boolean, automatic = this.host.followUp(thread.id)?.automatic): WatchNews {
    const settled = thread.settledAt !== null;
    if (thread.status === "error") return { kind: "failed", error: thread.error, settled };
    // Otherwise it would look done.
    const asks = this.host.asks(thread.id);
    const waiting = asks.length ? { asks: asks.map(({ id, question }) => ({ id, question })) } : {};
    if (cutShort || this.host.turnStopped(thread.id)) return { kind: "stopped", settled, ...waiting };
    // Its coordinator knows of the others already. An automatic turn on its PR begins with a message of its own.
    const asked = asks.length > 0 && Math.max(...asks.map((a) => a.at)) >= this.store.lastMessageAt(thread.id);
    const waits = { ...waiting, ...(asked && { asked }) };
    // Its last message, if that's a reply: a turn that ended without one (on a tool call, say) has nothing to quote.
    const last = this.store.listMessageEvents(thread.id, 1)[0];
    // A report need not produce any text. Never quote the previous turn.
    const after = this.host.reportOrigin(thread.id)?.after ?? 0;
    const lastReply = last && last.seq > after ? replyText(last.event) || null : null;
    // A marker in commentary or before a tool call cannot suppress a handoff.
    if (automatic && lastReply?.trim() === ROUTINE_PR_REPLY
        && !this.store.finalReply(thread.id, this.store.lastSuccessfulEnd(thread.id), last)) {
      return { kind: "finished", lastReply: null, settled, ...waits };
    }
    return { kind: "finished", lastReply, settled, ...waits };
  }

  private awaitingConflict(worker: string, watcher: string, ref: string): boolean {
    return !!this.host.unchecked(worker + ":" + watcher)?.has("conflict:" + ref.toLowerCase());
  }

  /** An emptied batch must not lend its deadline to unrelated future news. */
  filterWatchNews(watcherId: string, threadId: string, keep: (item: WatchItem) => boolean): void {
    const kept = this.heldNews.filter(row => row.watcher !== watcherId || row.worker !== threadId || keep(row));
    if (kept.length !== this.heldNews.length) this.saveHeld(kept);
    const batch = this.watchNews.get(watcherId);
    const items = batch?.threads.get(threadId);
    if (!batch || !items) return;
    const remaining = items.filter(keep);
    if (remaining.length) batch.threads.set(threadId, remaining);
    else batch.threads.delete(threadId);
    if (!batch.threads.size) {
      this.takeWatchBatch(watcherId);
      this.host.clearEmptyPause(watcherId);
    }
  }

  /**
   * The first routine item sets the deadline. Urgent news brings the whole batch forward. `except` hear nothing: they know.
   * Returns who is told now, without those it's held for.
   */
  tellWatchers(threadId: string, news: WatchNews, except?: ReadonlySet<string | undefined>, assistantOnly = false, durable = false): string[] {
    if ((this.host.launching() && !durable) || this.host.quitting()) return [];
    // Watchers on paired desktops fetch PR news (see Desktops.remotePrNews).
    const unrepaired = news.kind === "pr" && news.unrepaired;
    // They heard of the conflict itself, unless they follow the pull request.
    if ("ref" in news && !unrepaired) {
      try {
        this.host.desktops().remotePrNews(threadId, news);
      } catch (error) {
        console.error("Couldn't keep PR news for paired desktops:", error);
      }
    }
    const event = newsEvent(news);
    // Filter at collection, before batching or retry can cross a turn boundary.
    // PR changes are independent of whoever sent the last message.
    const snoozed = new Set<string>();
    const watchers = this.store.watchersOf(threadId, true).filter(({ threadId: id, events }) => {
      if (except?.has(id) || !events.includes(event)) return false;
      const watcher = this.host.eligibleWatcher(id);
      if (!watcher) return false;
      if (watcher.snoozedUntil !== null) snoozed.add(id);
      if (!watcher.assistant) return !assistantOnly;
      if ("ref" in news) return true;
      if (news.kind === "finished" && this.host.reportOrigin(threadId)?.announced) return false;
      return !this.host.directTurn(threadId, news);
    });
    if (!watchers.length) return [];
    const thread = this.store.getThread(threadId);
    if (!thread || thread.assistant) return [];
    if (thread.settledAt !== null && !("settled" in news && news.settled)) return [];
    const told: string[] = [];
    const urgent = event === "needs-input" || event === "failed" || (news.kind === "pr" && news.change !== "merged" && news.change !== "closed");
    const source = "head" in news ? `${event}:${news.ref.toLowerCase()}` : news.kind === "pr" ? news.ref : "approvalId" in news ? news.approvalId : "turn";
    const key = news.kind === "pr" ? (news.conflictLimit ? "conflict-limit" : news.change) : "approvalId" in news ? news.kind : watchDigest(JSON.stringify(news));
    const report = "head" in news ? undefined : watchReport(thread, news, this.host.projectName(thread.projectId));
    const seq = source === "turn" ? this.store.listMessageEvents(threadId, 1)[0]?.seq : undefined;
    for (const { threadId: watcherId, verbosePr } of watchers) {
      const route = this.host.followUp(threadId);
      if ("ref" in news && this.host.unchecked(threadId + ":" + watcherId)?.has(news.ref.toLowerCase())) continue;
      if (unrepaired ? watcherId !== thread.parentId : news.kind === "pr" && news.change === "conflicts" && watcherId === thread.parentId
          && thread.links.some(l => l.ref === news.ref && this.host.handlesConflict(thread, l))) continue;
      if (news.kind === "pr" && news.change === "conflicts" && this.awaitingConflict(threadId, watcherId, news.ref)) continue;
      if ("head" in news && verbosePr && verbosePr !== news.ref) continue;
      if (route?.parent === watcherId && verbosePr !== route.ref) {
        if (news.kind === "pr" && news.change === "conflicts" && !unrepaired && route.ref === news.ref) continue;
        if (route.automatic && routinePrReply(news)) continue;
      }
      // A task stopping without a report can repeat the attention check
      // after the original batch has already been delivered.
      if (assistantOnly && news.kind === "finished") this.host.setAnnounced(threadId);
      // A turn on an update can end with a result of the user's own, which the watcher hears of as theirs too.
      const fromUpdates = !(source === "turn" && this.host.owesAlert(threadId))
        && this.host.fromUpdates(threadId, "approvalId" in news ? this.host.approvals().get(news.approvalId)?.agentId : undefined);
      const item = { event, source, key, line: report?.line ?? "", update: report?.update, urgent, seq, status: "head" in news ? news : undefined,
        ...(fromUpdates && { fromUpdates }) };
      if (durable || thread.snoozedUntil !== null || snoozed.has(watcherId)
        || this.heldNews.some(r => r.worker === threadId && r.watcher === watcherId && r.source === source)) {
        this.hold(watcherId, threadId, item);
        continue;
      }
      told.push(watcherId);
      let batch = this.watchNews.get(watcherId);
      if (!batch) {
        batch = { threads: new Map() };
        this.watchNews.set(watcherId, batch);
      }
      const items = batch.threads.get(threadId) ?? [];
      // Repeated requests keep their identity even with other approvals in between.
      // A turn can legitimately return to the same state after another transition.
      const previous = items.findLast(item => item.source === source);
      if (previous?.key === key && previous.seq === seq) continue;
      // Only the latest routine status per PR and category is useful within a batch.
      if ("head" in news) {
        const previous = items.findIndex((item) => item.source === source);
        if (previous >= 0) items.splice(previous, 1);
      }
      items.push(item);
      batch.threads.set(threadId, items);
      if (batch.flushing) continue;
      if (urgent) {
        clearTimeout(batch.timer);
        batch.flushing = true;
        queueMicrotask(() => {
          if (this.watchNews.get(watcherId) === batch) this.sendWatchNews(watcherId);
        });
      } else if (!batch.timer) {
        // Race the routine deadline against any pending retry. Neither delays the other.
        batch.timer = setTimeout(() => this.sendWatchNews(watcherId), this.host.batchMs());
      }
    }
    return told;
  }

  private takeWatchBatch(watcherId: string) {
    const batch = this.watchNews.get(watcherId);
    this.watchNews.delete(watcherId);
    if (!batch) return;
    clearTimeout(batch.timer);
    clearTimeout(batch.retryTimer);
    return batch;
  }

  private sendWatchNews(watcherId: string): void {
    const batch = this.takeWatchBatch(watcherId);
    if (!batch || this.host.quitting()) return;
    try {
      this.deliverBatch(watcherId, batch);
    } finally {
      // A filtered or withdrawn batch may have been the last thing paused.
      this.host.clearEmptyPause(watcherId);
    }
  }

  private deliverBatch(watcherId: string, batch: WatchBatch): void {
    if (!this.host.eligibleWatcher(watcherId)) return;
    // Watches may have changed during the window or while delivery was blocked.
    const watching = new Map(this.store.watching(watcherId).map((watch) => [watch.threadId, watch.events]));
    const seen = new Set<string>();
    const items = [...batch.threads].flatMap(([id, group]) => group.filter((item) => {
      if (!watching.get(id)?.includes(item.event)) return false;
      if (!item.status) return true;
      // Render from the latest observation. During a batch or retry the PR may
      // move, CI may restart, or some review threads may already be resolved.
      const thread = this.store.getThread(id);
      if (!thread || thread.settledAt !== null) return false;
      const report = watchReport(thread, item.status, this.host.projectName(thread.projectId));
      if (!report) return false;
      Object.assign(item, report);
      const key = `${item.source}:${item.status.head}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }));
    if (!items.length) return;
    try {
      this.deliverWatchNews(watcherId, items);
    } catch (err) {
      console.warn(`[nimis] Couldn't tell thread ${watcherId} about the threads it watches: ${err instanceof Error ? err.message : String(err)}`);
      if (!items.some((item) => item.urgent)) return;
      // Keep earlier context with the urgent items. A new request still gets an immediate attempt.
      batch.flushing = false;
      batch.retryMs = Math.min((batch.retryMs ?? 2000) * 2, 60_000);
      batch.timer = undefined;
      batch.retryTimer = setTimeout(() => this.sendWatchNews(watcherId), batch.retryMs);
      this.watchNews.set(watcherId, batch);
    }
  }

  /** Only grow the untouched tail, so news never jumps over a queued message. */
  deliverWatchNews(watcherId: string, incoming: WatchItem[] | string[]): void {
    const last = this.store.listQueue(watcherId).at(-1);
    const previous = last && this.host.queuedAsNews(last.id) && !last.attachments.length &&
      !this.host.editing(last.id) && this.host.sending(watcherId) !== last.id
      ? this.queuedWatches.get(last.id) : undefined;
    const append = last && previous?.reports && previous.hash === watchDigest(last.text);
    const items = incoming.map(item => typeof item === "string" ? legacyReport(item) : item);
    const reports = compactReports(append ? [...previous.reports!, ...items] : items);
    const text = frameWatchNote(reports.map(item => item.line));
    const stopped = this.host.usageStopped(watcherId);
    if (append) {
      this.store.updateQueuedMessage(last.id, text, last.attachments);
      // Sent as of its latest report, which is the news the agent reads it for.
      this.store.setQueuedOrigin(last.id, { ...last.origin, sentAt: Date.now() });
      this.recordWatchNote(last.id, text, reports);
      if (stopped) this.host.pauseForUsage(watcherId);
      this.host.emitQueue(watcherId);
      return;
    }
    // Behind messages the user left paused, it waits with them rather than going ahead. In a turn that's
    // to be resumed it would be taken for a message the turn was cut off on. At a usage stop it waits for
    // the user to resume the queue, so that nothing starts a turn by itself once usage resets.
    if (stopped || this.host.queuePaused(watcherId) || this.host.resuming(watcherId)) {
      this.host.checkCanSend(watcherId);
      const id = randomUUID();
      this.store.enqueue({ id, threadId: watcherId, text, attachments: [], createdAt: Date.now() });
      this.recordWatchNote(id, text, reports);
      if (stopped) this.host.pauseForUsage(watcherId);
      this.host.emitQueue(watcherId);
      return;
    }
    this.host.deliver(watcherId, text, reports);
  }
}
