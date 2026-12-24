// The dashboard's saved items, answers and holds (see src/shared/dashboard.ts). Items outlive their
// thread, so they keep its names, and forget its id when it's deleted.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  choiceStage, holdTarget, isQuestion, MAX_CLOSED_SHOWN,
  type AnswerDelivery, type DashboardAnswer, type DashboardBody, type DashboardCloseReason, type DashboardHold, type DashboardItem, type DashboardResult, type DashboardState,
} from "@shared/dashboard";
import type { ThreadLink } from "@shared/types";
import { prIdentity } from "@shared/workDecision";

/**
 * Appended once, for the whole feature. Thread ids have no foreign keys: a deleted thread's is still
 * needed to tell whether it was hidden, and the queries see that it's gone.
 */
export const DASHBOARD_TABLES = `CREATE TABLE dashboard_items (
     id TEXT PRIMARY KEY,
     state TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     lead_id TEXT,
     project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
     thread_title TEXT NOT NULL,
     project_name TEXT NOT NULL,
     pr TEXT,
     -- The PR as last seen, kept after its thread and link are gone.
     pr_seen TEXT,
     tool_use_id TEXT,
     revision INTEGER NOT NULL DEFAULT 1,
     body TEXT NOT NULL,
     outdated TEXT,
     unconfirmed INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     -- When an unanswered choice counts as not reviewed: a week after its PR merged, or its thread settled without one.
     fold_at INTEGER,
     closed_at INTEGER,
     close_reason TEXT,
     close_note TEXT
   );
   CREATE INDEX dashboard_items_state ON dashboard_items(state, closed_at);
   CREATE INDEX dashboard_items_thread ON dashboard_items(thread_id);
   CREATE INDEX dashboard_items_lead ON dashboard_items(lead_id);
   CREATE TABLE dashboard_answers (
     id TEXT PRIMARY KEY,
     item_id TEXT NOT NULL REFERENCES dashboard_items(id) ON DELETE CASCADE,
     revision INTEGER NOT NULL,
     kind TEXT NOT NULL,
     choice TEXT,
     note TEXT NOT NULL,
     device TEXT,
     client TEXT,
     replaces TEXT,
     at INTEGER NOT NULL,
     delivery TEXT NOT NULL,
     problem TEXT,
     message_id TEXT
   );
   CREATE INDEX dashboard_answers_item ON dashboard_answers(item_id);
   CREATE INDEX dashboard_answers_message ON dashboard_answers(message_id);
   -- The names an item keeps are the last ones.
   CREATE TRIGGER dashboard_thread_gone BEFORE DELETE ON threads BEGIN
     UPDATE dashboard_items SET thread_title = old.title WHERE thread_id = old.id;
   END;
   CREATE TRIGGER dashboard_project_gone BEFORE DELETE ON projects BEGIN
     UPDATE dashboard_items SET project_name = old.name WHERE project_id = old.id;
   END;
   CREATE TABLE dashboard_holds (target TEXT PRIMARY KEY, note TEXT, at INTEGER NOT NULL) WITHOUT ROWID;
   ALTER TABLE threads ADD COLUMN question_mode TEXT;
   -- Kept when the parent is deleted, so the thread stays in the same group of Settings.questionModes.
   ALTER TABLE threads ADD COLUMN started_by_agent INTEGER NOT NULL DEFAULT 0;
   UPDATE threads SET started_by_agent = 1 WHERE assistant = 1 OR id IN (SELECT thread_id FROM thread_leads);
   CREATE TRIGGER threads_started_by AFTER INSERT ON threads WHEN new.assistant = 1 OR new.parent_id IS NOT NULL BEGIN
     UPDATE threads SET started_by_agent = 1 WHERE id = new.id;
   END;`;

type Row = Record<string, unknown>;
type SeenPr = Pick<ThreadLink, "kind" | "state" | "pr">;

export interface NewItem {
  body: DashboardBody;
  threadId: string;
  threadTitle: string;
  projectId: string | null;
  projectName: string;
  leadId?: string | null;
  pr?: string | null;
  toolUseId?: string | null;
}

/** `kind`: `answer` becomes `keep` or `change` for a choice made for now. */
export type NewAnswer = Pick<DashboardAnswer, "choice" | "note" | "device" | "client"> & { kind: "answer" | "ask-back" | "chat"; replaces?: string | null };

const text = (value: unknown) => (value as string | null) ?? null;

/** Whether the thread has yet to get the answer. */
export const isPending = ({ delivery }: Pick<DashboardAnswer, "delivery">): boolean => delivery === "saved" || delivery === "queued";

/** The labels in `choice`, or null if it has one that isn't an option, or several where one is wanted. */
function pickedOptions(choice: string, labels: readonly string[], several: boolean): string[] | null {
  if (labels.includes(choice)) return [choice];
  if (!several) return null;
  // Labels can have commas of their own, so it's matched against the options in their order, as answerText joins them.
  let rest = choice;
  const picked = labels.filter((label) => {
    if (rest !== label && !rest.startsWith(label + ", ")) return false;
    rest = rest.slice(label.length + 2);
    return true;
  });
  return rest || !picked.length ? null : picked;
}

function toAnswer(r: Row): DashboardAnswer {
  return {
    id: String(r.id), itemId: String(r.item_id), revision: Number(r.revision), kind: r.kind as DashboardAnswer["kind"],
    choice: text(r.choice), note: String(r.note), device: text(r.device), client: text(r.client), replaces: text(r.replaces),
    at: Number(r.at), delivery: r.delivery as AnswerDelivery, problem: text(r.problem), messageId: text(r.message_id),
  };
}

const ITEMS = `SELECT i.*, t.id AS live_id, l.id AS live_lead, t.title AS live_title, p.name AS live_project, h.at AS held_at, h.note AS held_note
  FROM dashboard_items i LEFT JOIN threads t ON t.id = i.thread_id LEFT JOIN threads l ON l.id = i.lead_id LEFT JOIN projects p ON p.id = i.project_id
  LEFT JOIN dashboard_holds h ON h.target = 'item:' || i.id`;

export class DashboardStore {
  constructor(private readonly db: DatabaseSync) {}

  private toItem(r: Row): DashboardItem {
    const id = String(r.id);
    const body = JSON.parse(String(r.body)) as DashboardBody;
    const seen = r.pr_seen ? JSON.parse(String(r.pr_seen)) as SeenPr : null;
    // rowid settles two answers in one millisecond.
    const answer = this.db.prepare("SELECT * FROM dashboard_answers WHERE item_id = ? ORDER BY rowid DESC LIMIT 1").get(id);
    return {
      id, body, state: r.state as DashboardState, revision: Number(r.revision),
      threadId: text(r.live_id), threadTitle: String(r.live_title ?? r.thread_title),
      projectId: text(r.project_id), projectName: String(r.live_project ?? r.project_name),
      leadId: text(r.live_lead), pr: text(r.pr), toolUseId: text(r.tool_use_id),
      stage: body.kind === "question" && body.decided ? choiceStage(body.decided, seen) : null,
      outdated: text(r.outdated), unconfirmed: r.unconfirmed === 1,
      answer: answer ? toAnswer(answer) : null,
      held: r.held_at == null ? null : { at: Number(r.held_at), note: text(r.held_note) },
      closed: r.closed_at == null ? null : { at: Number(r.closed_at), reason: r.close_reason as DashboardCloseReason, note: text(r.close_note) },
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  /** Runs `change` whole or not at all, inside a transaction already open too. */
  private atomic<T>(change: () => T): T {
    this.db.exec("SAVEPOINT dashboard");
    try {
      const result = change();
      this.db.exec("RELEASE dashboard");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK TO dashboard; RELEASE dashboard");
      throw err;
    }
  }

  get(id: string): DashboardItem | undefined {
    const row = this.db.prepare(`${ITEMS} WHERE i.id = ?`).get(id);
    return row && this.toItem(row);
  }

  private must(id: string): DashboardItem {
    const item = this.get(id);
    if (!item) throw new Error("That item is no longer on the dashboard.");
    return item;
  }

  /** Everything not closed, oldest first. */
  open(): DashboardItem[] {
    return this.db.prepare(`${ITEMS} WHERE i.state <> 'closed' ORDER BY i.created_at, i.rowid`).all().map((r) => this.toItem(r));
  }

  closed(): DashboardItem[] {
    return this.db.prepare(`${ITEMS} WHERE i.state = 'closed' ORDER BY i.closed_at DESC, i.rowid DESC LIMIT ?`).all(MAX_CLOSED_SHOWN).map((r) => this.toItem(r));
  }

  /** A PR as its links last had it, for an item that's just come to be about it. */
  private lastSeen(pr: string | null): SeenPr | null {
    const row = pr && this.db.prepare(`SELECT state, pr_status FROM thread_links WHERE kind = 'github-pr' AND state IS NOT NULL AND pr_key(ref) = pr_key(?)
      ORDER BY state = 'merged' DESC, updated_at DESC LIMIT 1`).get(pr);
    return row ? { kind: "github-pr", state: text(row.state), pr: row.pr_status ? JSON.parse(String(row.pr_status)) : null } : null;
  }

  add(item: NewItem, now: number): DashboardItem {
    const id = randomUUID();
    const pr = item.pr ?? null;
    const seen = this.lastSeen(pr);
    this.db.prepare(`INSERT INTO dashboard_items (id, state, thread_id, lead_id, project_id, thread_title, project_name, pr, pr_seen, tool_use_id, body, created_at, updated_at)
      VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, item.threadId, item.leadId ?? null, item.projectId, item.threadTitle, item.projectName, pr, seen && JSON.stringify(seen), item.toolUseId ?? null, JSON.stringify(item.body), now, now);
    return this.must(id);
  }

  /**
   * The agent rewords an item, which puts it back on the user, answered or not: an answer can leave part of
   * it open. Its earlier answers stay in its history. Not while the thread has yet to get the last one.
   */
  reword(id: string, body: DashboardBody, now: number, pr = this.must(id).pr): DashboardItem {
    return this.atomic(() => {
      const item = this.must(id);
      if (item.body.kind !== body.kind) throw new Error(`That item is a ${item.body.kind}, not a ${body.kind}.`);
      if (item.answer && isPending(item.answer)) throw new Error("The user has just answered this. Their answer is on its way to you.");
      const samePr = prIdentity(pr) === prIdentity(item.pr);
      const known = this.db.prepare("SELECT pr_seen FROM dashboard_items WHERE id = ?").get(id)!.pr_seen;
      const seen = samePr && known ? String(known) : JSON.stringify(this.lastSeen(pr));
      this.setState(id, "open");
      this.db.prepare("UPDATE dashboard_items SET body = ?, pr = ?, pr_seen = nullif(?, 'null'), revision = revision + 1, updated_at = ?, outdated = NULL WHERE id = ?")
        .run(JSON.stringify(body), pr, seen, now, id);
      return this.must(id);
    });
  }

  /** Only an item that's open can be on hold, or wait to be folded away. */
  private setState(id: string, state: DashboardState, closed?: { at: number; reason: DashboardCloseReason; note: string | null }): void {
    this.db.prepare("UPDATE dashboard_items SET state = ?, closed_at = ?, close_reason = ?, close_note = ?, unconfirmed = 0, fold_at = NULL WHERE id = ?")
      .run(state, closed?.at ?? null, closed?.reason ?? null, closed?.note ?? null, id);
    if (state !== "open") this.release(holdTarget.item(id));
  }

  /** Closes an item that isn't yet. One that is keeps its reason. */
  close(id: string, reason: DashboardCloseReason, now: number, note: string | null = null): DashboardItem {
    if (this.must(id).state !== "closed") this.setState(id, "closed", { at: now, reason, note });
    return this.must(id);
  }

  /** Puts an item back on the user, as it was worded. */
  reopen(id: string): DashboardItem {
    this.must(id);
    this.setState(id, "open");
    return this.must(id);
  }

  /**
   * Saves an answer to a question if it's still the one the user saw, before anything is sent. The first
   * answer wins; changing it takes its id. Picking what was already chosen for now keeps it.
   */
  answer(id: string, revision: number, input: NewAnswer, now: number): DashboardResult {
    return this.atomic(() => {
      const item = this.must(id);
      if (!isQuestion(item)) throw new Error("Only a question takes an answer.");
      const { decided, options, recommended, multiSelect } = item.body;
      // Asking back doesn't answer it, so the user can still go ahead without waiting for the reply.
      const answered = item.answer && item.answer.kind !== "ask-back" ? item.answer : null;
      if (item.closed && item.closed.reason !== "unreviewed" && (!answered || item.closed.reason === "withdrawn")) return { status: "closed", item };
      const free = item.state === "open" || item.state === "asked-back" || (item.closed?.reason === "unreviewed" && !answered);
      if (input.replaces ? item.answer?.id !== input.replaces : !free) return { status: "answered", item };
      if (item.revision !== revision) return { status: "reworded", item };
      const picked = input.choice === null ? null : pickedOptions(input.choice, options.map((o) => o.label), !!multiSelect);
      if (input.choice !== null && !picked) throw new Error("That isn't one of the question's choices.");
      if (!picked && !input.note.trim()) throw new Error("Pick a choice or write an answer.");
      // Once it was changed, going back to the agent's choice is a change too.
      const kept = input.choice === recommended && !this.answers(id).some((a) => a.kind === "change" && a.revision === revision);
      const kind = input.kind !== "answer" || !decided ? input.kind : kept ? "keep" : "change";
      this.db.prepare(`INSERT INTO dashboard_answers (id, item_id, revision, kind, choice, note, device, client, replaces, at, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved')`)
        .run(randomUUID(), id, revision, kind, input.choice, input.note, input.device, input.client, input.replaces ?? null, now);
      if (kind === "change") this.setState(id, "changing");
      else if (kind === "ask-back") this.setState(id, "asked-back");
      else this.setState(id, "closed", { at: now, reason: kind === "keep" ? "kept" : kind === "chat" ? "chat" : "answered", note: kind === "chat" ? input.note : null });
      return { status: "done", item: this.must(id) };
    });
  }

  /** Every answer to the item, oldest first. */
  answers(itemId: string): DashboardAnswer[] {
    return this.db.prepare("SELECT * FROM dashboard_answers WHERE item_id = ? ORDER BY rowid").all(itemId).map(toAnswer);
  }

  getAnswer(id: string): DashboardAnswer | undefined {
    const row = this.db.prepare("SELECT * FROM dashboard_answers WHERE id = ?").get(id);
    return row && toAnswer(row);
  }

  answersIn(...deliveries: AnswerDelivery[]): DashboardAnswer[] {
    return this.db.prepare(`SELECT * FROM dashboard_answers WHERE delivery IN (${deliveries.map(() => "?").join()}) ORDER BY rowid`).all(...deliveries).map(toAnswer);
  }

  setDelivery(ids: readonly string[], delivery: AnswerDelivery, how: { messageId?: string | null; problem?: string | null } = {}): void {
    const set = this.db.prepare("UPDATE dashboard_answers SET delivery = ?, message_id = ?, problem = ? WHERE id = ?");
    this.atomic(() => ids.forEach((id) => set.run(delivery, how.messageId ?? null, how.problem ?? null, id)));
  }

  /** Notes how a PR stands for every item about it, closed ones too since they can come back. Returns whether any now shows a different stage. */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state" | "pr">): boolean {
    if (link.kind !== "github-pr" || link.state === null) return false;
    const seen = JSON.stringify({ kind: link.kind, state: link.state, pr: link.pr } satisfies SeenPr);
    const about = this.db.prepare(`${ITEMS} WHERE i.pr IS NOT NULL AND pr_key(i.pr) = pr_key(?) AND i.pr_seen IS NOT ?`).all(link.ref, seen).map((r) => this.toItem(r));
    const set = this.db.prepare("UPDATE dashboard_items SET pr_seen = ? WHERE id = ?");
    for (const item of about) set.run(seen, item.id);
    return about.some((i) => i.stage !== this.must(i.id).stage);
  }

  /** An assistant's thread is replaced by a new one, which its items belong to from here on. */
  moveThread(from: string, to: string): void {
    this.db.prepare("UPDATE dashboard_items SET thread_id = ? WHERE thread_id = ?").run(to, from);
    this.db.prepare("UPDATE dashboard_items SET lead_id = ? WHERE lead_id = ?").run(to, from);
  }

  setOutdated(id: string, why: string | null): void {
    this.db.prepare("UPDATE dashboard_items SET outdated = ? WHERE id = ?").run(why, id);
  }

  setUnconfirmed(id: string, unconfirmed: boolean): void {
    this.db.prepare("UPDATE dashboard_items SET unconfirmed = ? WHERE id = ?").run(unconfirmed ? 1 : 0, id);
  }

  /** The PRs on hold. Items carry theirs. */
  holds(): DashboardHold[] {
    return this.db.prepare("SELECT target, note, at FROM dashboard_holds WHERE target LIKE 'pr:%' ORDER BY at, target").all()
      .map((r) => ({ target: String(r.target), note: text(r.note), at: Number(r.at) }));
  }

  hold(target: string, note: string | null, now: number): void {
    this.db.prepare("INSERT INTO dashboard_holds (target, note, at) VALUES (?, ?, ?) ON CONFLICT (target) DO UPDATE SET note = excluded.note").run(target, note, now);
  }

  release(target: string): void {
    this.db.prepare("DELETE FROM dashboard_holds WHERE target = ?").run(target);
  }

  /** Forgets items closed before `before`, with their answers. */
  prune(before: number): number {
    return Number(this.db.prepare("DELETE FROM dashboard_items WHERE state = 'closed' AND closed_at < ?").run(before).changes);
  }
}
