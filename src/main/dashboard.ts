// The dashboard's backend half (see src/shared/dashboard.ts).

import {
  DASHBOARD_LIMITS, holdTarget, QUESTION_MODES,
  type DashboardAnswerInput, type DashboardAskBackInput, type DashboardItem, type DashboardKeepInput, type DashboardResult, type DashboardSnapshot, type QuestionMode,
} from "@shared/dashboard";
import type { BackendEvent, Thread } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";

const SEEN_KEY = "dashboardSeenAt";
/** Nothing calls these until the engine that delivers answers is in. */
const unavailable = (): never => { throw new Error("Answering from the dashboard isn't available yet."); };

/** What the dashboard needs from the rest of the backend. */
export interface DashboardHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  now(): number;
  update(id: string, patch: Partial<Thread>): void;
  emit(event: BackendEvent): void;
}

export class Dashboard {
  constructor(private readonly store: Store, private readonly host: DashboardHost) {}

  /** Tells every page to read the dashboard again. */
  changed(): void {
    this.host.emit({ type: "dashboard-changed" });
  }

  snapshot(): DashboardSnapshot {
    const { dashboard } = this.store;
    return { items: dashboard.open(), closed: dashboard.closed(), holds: dashboard.holds(), seenAt: this.store.getValue<number>(SEEN_KEY) };
  }

  item(id: string): DashboardItem | null {
    return this.store.dashboard.get(id) ?? null;
  }

  seen(): void {
    this.store.setSetting(SEEN_KEY, this.host.now());
    this.changed();
  }

  hold(target: string, held: boolean, note?: string): void {
    const at = target.indexOf(":");
    const id = target.slice(at + 1);
    // One spelling per PR, so a hold covers it wherever it's linked.
    const key = target.startsWith("pr:") ? holdTarget.pr(prIdentity(id)!) : target;
    if (held) {
      if (note !== undefined && (typeof note !== "string" || note.length > DASHBOARD_LIMITS.note)) throw new Error("That note is too long.");
      if (key.startsWith("item:")) {
        if (this.store.dashboard.get(id)?.state !== "open") throw new Error("Only an open item can be put on hold.");
      } else if (key.startsWith("thread:")) {
        if (!this.store.getThread(id)) throw new Error("That thread no longer exists.");
      } else if (!/^pr:[^/\s]+\/[^/\s#]+#\d+$/.test(key)) throw new Error("Choose an item, PR or thread to hold.");
      this.store.dashboard.hold(key, note?.trim() || null, this.host.now());
    } else this.store.dashboard.release(key);
    this.changed();
  }

  /** Puts away an outcome, suggestion or note. A question needs an answer, or its agent to withdraw it. */
  dismiss(id: string): void {
    const item = this.store.dashboard.get(id);
    if (!item || item.state === "closed") return;
    if (item.body.kind === "question") throw new Error("Answer this question, or put it on hold.");
    this.store.dashboard.close(id, "dismissed", this.host.now());
    this.changed();
  }

  /** Brings back an item closed by mistake: from chat, with its thread, or put away. */
  reopen(id: string): DashboardItem {
    const item = this.store.dashboard.get(id);
    if (!item) throw new Error("That item is no longer on the dashboard.");
    if (item.state !== "closed") return item;
    if (!["chat", "settled", "dismissed"].includes(item.closed!.reason)) throw new Error("Change its answer instead.");
    const open = this.store.dashboard.reopen(id);
    this.changed();
    return open;
  }

  setMode(threadId: string, mode: QuestionMode | null): void {
    if (mode !== null && !QUESTION_MODES.includes(mode)) throw new Error("Choose how the thread asks questions.");
    const thread = this.host.thread(threadId);
    if ((thread.questionMode ?? null) !== mode) this.host.update(threadId, { questionMode: mode, updatedAt: thread.updatedAt });
  }

  answer(_input: DashboardAnswerInput): DashboardResult { return unavailable(); }
  keep(_input: DashboardKeepInput): DashboardResult[] { return unavailable(); }
  askBack(_input: DashboardAskBackInput): DashboardResult { return unavailable(); }
  resend(_answerId: string): DashboardItem { return unavailable(); }
  start(_id: string): Promise<Thread> { return unavailable(); }
  answerLater(_approvalId: string): DashboardItem[] { return unavailable(); }
}
