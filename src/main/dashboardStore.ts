// The dashboard's saved items and answers (see src/shared/dashboard.ts). Items outlive their
// thread, so they keep its names, and forget its id when it's deleted.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  choiceStage, isQuestion, MAX_CLOSED_SHOWN,
  type AnswerDelivery, type DashboardAnswer, type DashboardBody, type DashboardCloseReason, type DashboardItem, type DashboardResult, type DashboardState,
} from "@shared/dashboard";
import type { ThreadLink } from "@shared/types";
import { prIdentity } from "@shared/workDecision";

/**
 * Released, so don't change it: later columns, such as dashboard_answers.taken_back, are added in db.ts. Thread ids have no foreign keys: a deleted thread's is still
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

// Persist references with their revision, but keep them off the text shared with other computers.
type StoredBody = DashboardBody & Pick<DashboardItem, "images">;

export interface NewItem {
  body: StoredBody;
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

/** Whether `choice` is an option's label, or with `several`, the labels of some joined in the options' order as answerText does. */
function isChoice(choice: string, labels: readonly string[], several: boolean): boolean {
  if (labels.includes(choice)) return true;
  // Labels can have commas of their own, so each that fits is tried.
  return several && labels.some((label, i) => choice.startsWith(label + ", ") && isChoice(choice.slice(label.length + 2), labels.slice(i + 1), true));
}

function toAnswer(r: Row): DashboardAnswer {
  return {
    id: String(r.id), itemId: String(r.item_id), revision: Number(r.revision), kind: r.kind as DashboardAnswer["kind"],
    choice: text(r.choice), note: String(r.note), device: text(r.device), client: text(r.client), replaces: text(r.replaces),
    at: Number(r.at), delivery: r.delivery as AnswerDelivery, problem: text(r.problem), messageId: text(r.message_id),
  };
}

const ITEMS = `SELECT i.*, t.id AS live_id, l.id AS live_lead, t.title AS live_title, p.name AS live_project
  FROM dashboard_items i LEFT JOIN threads t ON t.id = i.thread_id LEFT JOIN threads l ON l.id = i.lead_id LEFT JOIN projects p ON p.id = i.project_id`;

export class DashboardStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Dismissal survives the dashboard history window. Only return live implementing links. */
  dismissedPrs(): string[] {
    return this.db.prepare(`SELECT DISTINCT pr_key(l.ref) AS ref FROM thread_links l
      JOIN settings s ON s.key = 'dismissedReady:' || pr_key(l.ref) AND json_extract(s.value, '$') = l.thread_id
      JOIN threads t ON t.id = l.thread_id AND t.settled_at IS NULL
      WHERE l.kind = 'github-pr' AND l.role = 'implementing' AND l.dismissed = 0 AND l.state = 'open'`).all().map(r => String(r.ref));
  }

  /** Keep respecting PRs the user put on hold before the dashboard changed. */
  heldPrs(): string[] {
    return this.db.prepare("SELECT target FROM dashboard_holds WHERE target LIKE 'pr:%'").all().map(r => String(r.target));
  }

  private toItem(r: Row): DashboardItem {
    const id = String(r.id);
    const { images, ...body } = JSON.parse(String(r.body)) as StoredBody;
    const seen = r.pr_seen ? JSON.parse(String(r.pr_seen)) as SeenPr : null;
    // rowid settles two answers in one millisecond. One the user says they didn't give is none of theirs.
    const answer = this.db.prepare("SELECT * FROM dashboard_answers WHERE item_id = ? AND taken_back = 0 ORDER BY rowid DESC LIMIT 1").get(id);
    return {
      id, body, ...(images && { images }), state: r.state as DashboardState, revision: Number(r.revision),
      threadId: text(r.live_id), threadTitle: String(r.live_title ?? r.thread_title),
      projectId: text(r.project_id), projectName: String(r.live_project ?? r.project_name),
      leadId: text(r.live_lead), pr: text(r.pr), toolUseId: text(r.tool_use_id),
      stage: body.kind === "question" && body.decided ? choiceStage(body.decided, seen) : null,
      outdated: text(r.outdated), unconfirmed: r.unconfirmed === 1,
      answer: answer ? toAnswer(answer) : null,
      closed: r.closed_at == null ? null : { at: Number(r.closed_at), reason: r.close_reason as DashboardCloseReason, note: text(r.close_note) },
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  /** Runs `change` whole or not at all, inside a transaction already open too. */
  atomic<T>(change: () => T): T {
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

  private items(where: string, ...values: (string | number)[]): DashboardItem[] {
    return this.db.prepare(`${ITEMS} WHERE ${where}`).all(...values).map((r) => this.toItem(r));
  }

  /** Everything not closed, oldest first, or only what's a thread's or about a PR. */
  open({ threadId, pr }: { threadId?: string; pr?: string } = {}): DashboardItem[] {
    const order = "ORDER BY i.created_at, i.rowid";
    if (threadId !== undefined) return this.items(`i.state <> 'closed' AND i.thread_id = ? ${order}`, threadId);
    if (pr !== undefined) return this.items(`i.state <> 'closed' AND i.pr IS NOT NULL AND pr_key(i.pr) = pr_key(?) ${order}`, pr);
    return this.items(`i.state <> 'closed' ${order}`);
  }

  /** The thread's items whose latest answer it gets with its next message. */
  quiet(threadId: string): DashboardItem[] {
    return this.items("i.thread_id = ? AND EXISTS (SELECT 1 FROM dashboard_answers a WHERE a.item_id = i.id AND a.delivery = 'quiet') ORDER BY i.rowid", threadId).filter((i) => i.answer!.delivery === "quiet");
  }

  /** The open items a thread asked, or that are from threads it coordinates. */
  around(threadId: string): DashboardItem[] {
    return this.items("i.state <> 'closed' AND (i.thread_id = ? OR i.lead_id = ?) ORDER BY i.created_at, i.rowid", threadId, threadId);
  }

  /**
   * The newest closed items, only the thread's own if given, or with `led`, also those from threads it coordinates.
   * However old, one whose answer its thread hasn't got is among them, as the user may have to send it (see dashboardCards).
   */
  closed(threadId?: string, led = false): DashboardItem[] {
    const whose = threadId === undefined ? "" : led ? "AND ? IN (i.thread_id, i.lead_id, t.parent_id)" : "AND i.thread_id = ?";
    const closed = (which: string, limit = "") =>
      this.items(`i.state = 'closed' ${whose} ${which} ORDER BY i.closed_at DESC, i.rowid DESC ${limit}`, ...(threadId === undefined ? [] : [threadId]));
    const newest = closed("", `LIMIT ${MAX_CLOSED_SHOWN}`);
    if (newest.length < MAX_CLOSED_SHOWN) return newest;
    const listed = new Set(newest.map((i) => i.id));
    return [...newest, ...closed(`AND i.close_reason IN ('answered', 'kept', 'chat')
      AND (SELECT a.delivery FROM dashboard_answers a WHERE a.item_id = i.id AND a.taken_back = 0 ORDER BY a.rowid DESC LIMIT 1) IN ('unsent', 'saved', 'queued')`).filter((i) => !listed.has(i.id))];
  }

  /** Older versions could re-open a superseded note. Keep the one the page
   * showed, and save past dismissals before history ages out. */
  normalizeReady(save: (key: string, owner: string) => void, now: number) {
    const seen = new Set<string>();
    for (const item of this.open().reverse()) {
      if (item.body.kind !== "ready" || !item.pr) continue;
      const key = prIdentity(item.pr)!;
      if (seen.has(key)) this.close(item.id, "withdrawn", now);
      seen.add(key);
    }
    for (const row of this.db.prepare(`SELECT pr_key(pr) AS ref, thread_id FROM dashboard_items
        WHERE close_reason = 'dismissed' AND pr IS NOT NULL AND json_extract(body, '$.kind') = 'ready'
        ORDER BY closed_at DESC, rowid DESC`).all()) {
      save("dismissedReady:" + row.ref, String(row.thread_id));
    }
  }

  /** Every suggestion ever made for the project, whatever became of it, newest first. */
  suggestions(projectId: string): DashboardItem[] {
    return this.db.prepare(`${ITEMS} WHERE i.project_id = ? AND json_extract(i.body, '$.kind') = 'suggestion' ORDER BY i.rowid DESC`).all(projectId).map((r) => this.toItem(r));
  }

  /** The thread an item came from, or was passed on to since, even if it's been deleted. */
  author(id: string): string {
    return String(this.db.prepare("SELECT thread_id FROM dashboard_items WHERE id = ?").get(id)!.thread_id);
  }

  /** A PR as its links last had it, for an item that's just come to be about it. */
  private lastSeen(pr: string | null): SeenPr | null {
    const row = pr && this.db.prepare(`SELECT state, pr_status FROM thread_links WHERE kind = 'github-pr' AND state IS NOT NULL AND pr_key(ref) = pr_key(?)
      ORDER BY state = 'merged' DESC, dismissed, updated_at DESC LIMIT 1`).get(pr);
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

  /** A replacement worker takes responsibility for the whole note, including its visibility. */
  markReady(before: DashboardItem | undefined, item: NewItem, now: number): DashboardItem {
    if (!before) return this.add(item, now);
    if (before.threadId === item.threadId) return this.reword(before.id, item.body, now);
    return this.atomic(() => {
      this.close(before.id, "withdrawn", now);
      return this.add(item, now);
    });
  }

  /** Throws if the agent hasn't heard the item's latest answer, which it would act against. */
  private mustBeHeard(item: DashboardItem): void {
    const { answer } = item;
    if (!answer || answer.delivery === "sent") return;
    throw new Error(isPending(answer) ? "The user has just answered this. Their answer is on its way to you." : "The user answered this, and you haven't been told yet.");
  }

  /**
   * The agent rewords an item, which puts it back on the user, answered or not: an answer can leave part of
   * it open. Its earlier answers stay in its history. Not while the thread has yet to get the last one.
   */
  reword(id: string, body: StoredBody, now: number, pr = this.must(id).pr): DashboardItem {
    return this.atomic(() => {
      const item = this.must(id);
      if (item.body.kind !== body.kind) throw new Error(`That item is a ${item.body.kind}, not a ${body.kind}.`);
      this.mustBeHeard(item);
      const samePr = prIdentity(pr) === prIdentity(item.pr);
      const known = this.db.prepare("SELECT pr_seen FROM dashboard_items WHERE id = ?").get(id)!.pr_seen;
      const seen = samePr && known ? String(known) : JSON.stringify(this.lastSeen(pr));
      this.setState(id, "open");
      this.db.prepare("UPDATE dashboard_items SET body = ?, pr = ?, pr_seen = nullif(?, 'null'), revision = revision + 1, updated_at = ?, outdated = NULL WHERE id = ?")
        .run(JSON.stringify(body), pr, seen, now, id);
      return this.must(id);
    });
  }

  /** Only an item that's open can wait to be folded away. */
  private setState(id: string, state: DashboardState, closed?: { at: number; reason: DashboardCloseReason; note: string | null }): void {
    this.db.prepare("UPDATE dashboard_items SET state = ?, closed_at = ?, close_reason = ?, close_note = ?, unconfirmed = 0, fold_at = NULL WHERE id = ?")
      .run(state, closed?.at ?? null, closed?.reason ?? null, closed?.note ?? null, id);
    if (state !== "open") this.db.prepare("DELETE FROM dashboard_holds WHERE target = ?").run(`item:${id}`);
  }

  /** Closes an item that isn't yet. One that is keeps its reason, unless the user puts it away. An agent can't close one on an answer it hasn't heard. */
  close(id: string, reason: DashboardCloseReason, now: number, note: string | null = null): DashboardItem {
    const item = this.must(id);
    if (item.state === "closed" && reason !== "dismissed") return item;
    if (reason === "withdrawn" || reason === "changed") this.mustBeHeard(item);
    this.setState(id, "closed", { at: now, reason, note });
    return this.must(id);
  }

  /** Where an item stands once it has an answer. */
  private setAnswered(id: string, kind: DashboardAnswer["kind"], note: string, now: number): void {
    if (kind === "change") this.setState(id, "changing");
    else if (kind === "ask-back") this.setState(id, "asked-back");
    else this.setState(id, "closed", { at: now, reason: kind === "keep" ? "kept" : kind === "chat" ? "chat" : "answered", note: kind === "chat" ? note : null });
  }

  /** Brings back an answer the user put away, as it's sent after all. */
  takeOut(id: string): void {
    const { answer, closed } = this.must(id);
    if (answer && closed?.reason === "dismissed") this.setAnswered(id, answer.kind, answer.note, closed.at);
  }

  /** Puts a question back on the user, whose question back the agent didn't answer. */
  returnToUser(id: string): void {
    this.setState(id, "open");
  }

  /** Brings an item back as it was worded: on the user, or on the agent if what the user last said is still to be dealt with. */
  reopen(id: string, now: number): DashboardItem {
    const before = this.must(id);
    if (before.body.kind === "ready" && before.pr) {
      // Undo must not resurrect a second note underneath a newer one. A
      // dismissal offered before this undo must not dismiss it again either.
      const current = this.open({ pr: before.pr }).findLast(i => i.body.kind === "ready");
      if (current) return current;
      this.db.prepare("UPDATE dashboard_items SET revision = revision + 1 WHERE id = ?").run(id);
    }
    if (before.closed?.reason === "chat") this.db.prepare("UPDATE dashboard_answers SET taken_back = 1, denied_at = ? WHERE id = ?").run(now, before.answer!.id);
    const { answer, revision } = this.must(id);
    const last = answer?.revision === revision ? answer : null;
    this.setState(id, last?.kind === "change" ? "changing" : last?.kind === "ask-back" && last.delivery !== "sent" ? "asked-back" : "open");
    // Its thread knows, and nobody is at it any more.
    if (last?.kind === "change" && last.delivery === "sent") this.setUnconfirmed(id);
    return this.must(id);
  }

  /** Opens an item again whose answer an agent took from a chat that's now `undone`, or closes it on that answer again. Returns whether it did. */
  unquote({ id, itemId, at, note }: DashboardAnswer, undone: boolean): boolean {
    const { state, closed } = this.must(itemId);
    const last = this.answers(itemId).at(-1)!;
    if (last.id !== id || last.takenBack !== (undone ? null : "undone") || (undone ? closed?.reason !== "chat" : state !== "open")) return false;
    this.db.prepare("UPDATE dashboard_answers SET taken_back = ? WHERE id = ?").run(undone ? 2 : 0, id);
    this.setState(itemId, undone ? "open" : "closed", undone ? undefined : { at, reason: "chat", note });
    return true;
  }

  /**
   * Saves an answer to a question if it's still the one the user saw, before anything is sent. The first
   * answer wins; changing it takes its id. Picking what was already chosen for now keeps it. `told` has the
   * answers its thread was sent, whether or not it's known to have read them.
   */
  answer(id: string, revision: number, input: NewAnswer, now: number, told: ReadonlySet<string> = new Set()): DashboardResult {
    return this.atomic(() => {
      const item = this.must(id);
      if (!isQuestion(item)) throw new Error("Only a question takes an answer.");
      const { decided, options, recommended, multiSelect } = item.body;
      if (item.closed && ["withdrawn", "settled"].includes(item.closed.reason)) return { status: "closed", item };
      // Asking back doesn't answer it, so the user can still go ahead without waiting for the reply.
      const free = item.state === "open" || item.state === "asked-back" || item.closed?.reason === "unreviewed";
      if (input.replaces ? item.answer?.id !== input.replaces : !free) return { status: "answered", item };
      if (item.revision !== revision) return { status: "reworded", item };
      if (input.choice !== null && !isChoice(input.choice, options.map((o) => o.label), !!multiSelect)) throw new Error("That isn't one of the question's choices.");
      if (input.choice === null && !input.note.trim()) throw new Error("Pick a choice or write an answer.");
      // Once the thread heard of a change, here or in chat, going back to its choice is one too. Not if the user took back what it heard in chat.
      const kept = input.choice === recommended
        && !this.answers(id).some((a) => a.revision === revision && (a.delivery === "sent" || told.has(a.id)) && (a.kind === "change" || (a.kind === "chat" && !a.takenBack)));
      const kind = input.kind !== "answer" || !decided ? input.kind : kept ? "keep" : "change";
      this.db.prepare(`INSERT INTO dashboard_answers (id, item_id, revision, kind, choice, note, device, client, replaces, at, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved')`)
        .run(randomUUID(), id, revision, kind, input.choice, input.note, input.device, input.client, input.replaces ?? null, now);
      this.setAnswered(id, kind, input.note, now);
      return { status: "done", item: this.must(id) };
    });
  }

  /** Whether anything is saved at all. */
  any(): boolean {
    return !!this.db.prepare("SELECT 1 FROM dashboard_items LIMIT 1").get();
  }

  /** Every answer to the item, oldest first, and whether the user says they didn't give it (`denied`, at `deniedAt`) or a rollback undid the quote it was (`undone`). */
  answers(itemId: string): (DashboardAnswer & { takenBack: "denied" | "undone" | null; deniedAt: number | null })[] {
    return this.db.prepare("SELECT * FROM dashboard_answers WHERE item_id = ? ORDER BY rowid").all(itemId).map((r) => ({
      ...toAnswer(r), takenBack: r.taken_back === 1 ? "denied" as const : r.taken_back === 2 ? "undone" as const : null, deniedAt: r.denied_at === null ? null : Number(r.denied_at),
    }));
  }

  getAnswer(id: string): DashboardAnswer | undefined {
    const row = this.db.prepare("SELECT * FROM dashboard_answers WHERE id = ?").get(id);
    return row && toAnswer(row);
  }

  answersIn(...deliveries: AnswerDelivery[]): DashboardAnswer[] {
    return this.db.prepare(`SELECT * FROM dashboard_answers WHERE delivery IN (${deliveries.map(() => "?").join()}) ORDER BY rowid`).all(...deliveries).map(toAnswer);
  }

  /** The answers sent in these messages, less those to an earlier wording: an agent can only reword what it has the answer to. */
  sentIn(messageIds: readonly string[]): DashboardAnswer[] {
    return this.db.prepare(`SELECT a.* FROM dashboard_answers a JOIN dashboard_items i ON i.id = a.item_id AND i.revision = a.revision
      WHERE a.delivery = 'sent' AND a.message_id IN (${messageIds.map(() => "?").join()}) ORDER BY a.rowid`).all(...messageIds).map(toAnswer);
  }

  setDelivery(ids: readonly string[], delivery: AnswerDelivery, how: { messageId?: string | null; problem?: string | null } = {}): void {
    const set = this.db.prepare("UPDATE dashboard_answers SET delivery = ?, message_id = ?, problem = ? WHERE id = ?");
    this.atomic(() => ids.forEach((id) => set.run(delivery, how.messageId ?? null, how.problem ?? null, id)));
  }

  /** The user sent an answer again, so it's what they say now. */
  saidAgain(id: string, at: number, client: string | null): void {
    this.db.prepare("UPDATE dashboard_answers SET at = ?, client = ? WHERE id = ?").run(at, client, id);
  }

  /** Notes how a PR stands for every item about it, closed ones too since they can come back. Returns whether any now shows a different stage. */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state" | "pr">): boolean {
    const seen = JSON.stringify({ kind: link.kind, state: link.state, pr: link.pr } satisfies SeenPr);
    const about = this.items("i.pr IS NOT NULL AND pr_key(i.pr) = pr_key(?) AND i.pr_seen IS NOT ?", link.ref, seen);
    const set = this.db.prepare("UPDATE dashboard_items SET pr_seen = ? WHERE id = ?");
    for (const item of about) set.run(seen, item.id);
    return about.some((i) => i.stage !== this.must(i.id).stage);
  }

  /** An assistant's thread is replaced by a new one, which its items belong to from here on. */
  moveThread(from: string, to: string): void {
    this.db.prepare("UPDATE dashboard_items SET thread_id = ? WHERE thread_id = ?").run(to, from);
    this.db.prepare("UPDATE dashboard_items SET lead_id = ? WHERE lead_id = ?").run(to, from);
  }

  /** Hands an item to the thread that takes over its question. */
  assign(id: string, threadId: string): void {
    this.db.prepare("UPDATE dashboard_items SET thread_id = ? WHERE id = ?").run(threadId, id);
  }

  /** Gives the thread's choices that a merge makes expensive the PR it opened since. Whether there were any. */
  attachPr(threadId: string, ref: string): boolean {
    return this.db.prepare(`UPDATE dashboard_items SET pr = ? WHERE thread_id = ? AND pr IS NULL AND state <> 'closed'
      AND json_extract(body, '$.decided.until') = 'merge'`).run(ref, threadId).changes > 0;
  }

  /** The item's PR state as last seen. */
  prState(id: string): string | null {
    return text(this.db.prepare("SELECT json_extract(pr_seen, '$.state') AS state FROM dashboard_items WHERE id = ?").get(id)?.state);
  }

  /** When an unanswered choice stops waiting for the user, or null while it does. One already set stands. */
  setFold(id: string, at: number | null): void {
    this.db.prepare("UPDATE dashboard_items SET fold_at = CASE WHEN ? IS NULL THEN NULL ELSE coalesce(fold_at, ?) END WHERE id = ?").run(at, at, id);
  }

  /** Closes the choices whose time is up as not reviewed, except any the user put on hold when they could, before the dashboard had one reply field. */
  fold(now: number): void {
    for (const { id } of this.db.prepare("SELECT id FROM dashboard_items i WHERE state = 'open' AND fold_at <= ? AND NOT EXISTS (SELECT 1 FROM dashboard_holds WHERE target = 'item:' || i.id)").all(now)) this.close(String(id), "unreviewed", now);
  }

  setOutdated(id: string, why: string | null): void {
    this.db.prepare("UPDATE dashboard_items SET outdated = ? WHERE id = ?").run(why, id);
  }

  /** Until its state changes. */
  setUnconfirmed(id: string): void {
    this.db.prepare("UPDATE dashboard_items SET unconfirmed = 1 WHERE id = ?").run(id);
  }

  /** Forgets items closed before `before`, with their answers. */
  prune(before: number): number {
    return Number(this.db.prepare("DELETE FROM dashboard_items WHERE state = 'closed' AND closed_at < ?").run(before).changes);
  }
}
