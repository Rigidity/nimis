// The dashboard's backend half (see src/shared/dashboard.ts).

import {
  DASHBOARD_LIMITS, holdTarget, QUESTION_MODES,
  type DashboardAnswerInput, type DashboardAskBackInput, type DashboardItem, type DashboardKeepInput, type DashboardResult, type DashboardSnapshot, type QuestionMode,
} from "@shared/dashboard";
import type { BackendEvent, Thread } from "@shared/types";
import type { Store } from "./db";

/** Nothing calls these until the engine that delivers answers is in. */
const unavailable = (): never => { throw new Error("Answering from the dashboard isn't available yet."); };

/** What the dashboard needs from the rest of the backend. */
export interface DashboardHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  now(): number;
  update(id: string, patch: Partial<Thread>): void;
  emit(event: BackendEvent): void;
  /** Starts the thread an agent suggested (see DashboardNotes.start). */
  startSuggestion(id: string): Promise<Thread>;
}

export class Dashboard {
  constructor(private readonly store: Store, private readonly host: DashboardHost) {}

  /** Tells every page to read the dashboard again. */
  changed(): void {
    this.host.emit({ type: "dashboard-changed" });
  }

  /** A thread or project was renamed or deleted, which items show. */
  namesChanged(): void {
    if (this.store.dashboard.any()) this.changed();
  }

  snapshot(): DashboardSnapshot {
    const { dashboard } = this.store;
    return { items: dashboard.open(), closed: dashboard.closed(), holds: dashboard.holds() };
  }

  hold(target: string, held: boolean, note?: string): void {
    const [, kind, id] = /^(item|pr):(.+)$/.exec(String(target)) ?? [];
    if (!id) throw new Error("Choose an item or PR to hold.");
    const key = kind === "pr" ? holdTarget.pr(id) : holdTarget.item(id);
    if (held) {
      if (note !== undefined && (typeof note !== "string" || note.length > DASHBOARD_LIMITS.note)) throw new Error("That note is too long.");
      if (kind === "item" ? this.store.dashboard.get(id)?.state !== "open" : !/^[^/\s]+\/[^/\s#]+#\d+$/.test(id)) throw new Error("Only an open item or a PR can be put on hold.");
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

  answer(_input: DashboardAnswerInput, _device?: string): DashboardResult { return unavailable(); }
  keep(_input: DashboardKeepInput, _device?: string): DashboardResult[] { return unavailable(); }
  askBack(_input: DashboardAskBackInput, _device?: string): DashboardResult { return unavailable(); }
  resend(_answerId: string): DashboardItem { return unavailable(); }
  start(id: string): Promise<Thread> {
    const item = this.store.dashboard.get(id);
    return item?.body.kind === "question" ? unavailable() : this.host.startSuggestion(id);
  }
  answerLater(_approvalId: string): DashboardItem[] { return unavailable(); }
}
