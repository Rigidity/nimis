// The dashboard's backend half (see src/shared/dashboard.ts): what the user does there, and getting
// their answers to the threads that asked. dashboardAgents.ts has the agents' half.

import { randomUUID } from "node:crypto";
import {
  DASHBOARD_LIMITS, holdTarget, isQuestion, QUESTION_MODES,
  type DashboardAnswer, type DashboardAnswerInput, type DashboardAskBackInput, type DashboardItem, type DashboardKeepInput, type DashboardReply,
  type DashboardResult, type DashboardSnapshot, type QuestionBody, type QuestionItem, type QuestionMode,
} from "@shared/dashboard";
import { questionsIn } from "@shared/questions";
import type { ApprovalRequest, BackendEvent, Thread, ThreadLink } from "@shared/types";
import { answeredLater, answersMessage, dashboardContext, notAnsweredNote, reliedOnNote, saidShortly, type Told } from "./dashboardText";
import { isPending, type NewAnswer } from "./dashboardStore";
import type { Store } from "./db";
import { DONE_STATES, OPEN_STATES } from "./links";

const DAY = 24 * 60 * 60_000;
/** How long a choice stays on the user after its PR is done or, without one, its thread is settled. */
const REVIEW_MS = 7 * DAY;
/** How long closed items are kept. */
const KEEP_CLOSED_MS = 30 * DAY;
/** Most threads told that a choice they relied on changed. */
const MAX_RELIED_TOLD = 5;
/** Most open questions a message reminds its thread of. */
const MAX_REMINDED = 5;

/** What the dashboard needs from the rest of the backend. */
export interface DashboardHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  now(): number;
  update(id: string, patch: Partial<Thread>): void;
  emit(event: BackendEvent): void;
  /** Why the thread can't be sent anything, now or once it's free, or null. */
  unreachable(id: string): string | null;
  /** The message with answers that waits in the thread's queue, untouched, if there is one. */
  waiting(threadId: string): { id: string; answers: DashboardReply[] } | undefined;
  /**
   * Puts the message first in the thread's queue, or gives the one waiting there with this id its new text,
   * and sends it if the thread can take it now. Reports it through `delivered`.
   */
  send(threadId: string, messageId: string, text: string, answers: DashboardReply[]): void;
  /** Takes a message off its thread's queue. */
  unqueue(messageId: string): void;
  /** The thread whose queue the message waits in, and whether that queue is paused. */
  queued(messageId: string): { threadId: string; paused: boolean } | undefined;
  /** Whether the thread's timeline has the message. */
  received(threadId: string, messageId: string): boolean;
  /** Whether the thread still has work running, or a message (this one, if given) to answer. */
  working(threadId: string, messageId: string | null): boolean;
  /** Tells a thread something as Nimis, if it can be told now. */
  note(threadId: string, text: string): void;
  /** The PRs based on this one's branch, as far as threads' links show. */
  stackedOn(ref: string): string[];
  /** Settles the thread if only its question kept it from settling. */
  autoSettle(threadId: string): void;
  createThread(projectId: string, prompt: string): Promise<Thread>;
  approval(id: string): ApprovalRequest | undefined;
  /** Ends a native question unanswered, with this message to its agent. */
  putOff(approvalId: string, message: string): void;
}

const undecided = ({ body }: DashboardItem): boolean => body.kind === "question" && !body.decided;
const onUser = ({ state }: DashboardItem): boolean => state === "open" || state === "asked-back";
const asText = (value: unknown, max: number, what: string): string => {
  if (value !== undefined && typeof value !== "string") throw new Error(`${what} must be text.`);
  const text = (value ?? "").trim();
  if (text.length > max) throw new Error(`${what} can be up to ${max} characters.`);
  return text;
};

export class Dashboard {
  /** Items a thread is being started for, so a second tap doesn't start another. */
  private starting = new Set<string>();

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
    this.tidy();
    return { items: dashboard.open().map(this.shown), closed: dashboard.closed().map(this.shown), holds: dashboard.holds() };
  }

  /** Folds away choices nobody reviewed in time, and forgets old closed items. */
  private tidy(): void {
    const now = this.host.now();
    this.store.dashboard.fold(now);
    this.store.dashboard.prune(now - KEEP_CLOSED_MS);
  }

  /** An answer in a queue that's paused waits for the user to resume it. */
  private shown = (item: DashboardItem): DashboardItem => {
    const { answer } = item;
    return answer?.delivery === "queued" && answer.messageId && this.host.queued(answer.messageId)?.paused
      ? { ...item, answer: { ...answer, delivery: "saved" } } : item;
  };

  private question(id: string): QuestionItem {
    const item = this.store.dashboard.get(id);
    if (!item) throw new Error("That item is no longer on the dashboard.");
    if (!isQuestion(item)) throw new Error("Only a question takes an answer.");
    return item;
  }

  // What the user does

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
    // Its thread went ahead on an answer the user says they didn't give.
    if (item.closed!.reason === "chat" && isQuestion(open) && open.threadId) this.host.note(open.threadId, notAnsweredNote(open));
    this.changed();
    return open;
  }

  setMode(threadId: string, mode: QuestionMode | null): void {
    if (mode !== null && !QUESTION_MODES.includes(mode)) throw new Error("Choose how the thread asks questions.");
    const thread = this.host.thread(threadId);
    if ((thread.questionMode ?? null) !== mode) this.host.update(threadId, { questionMode: mode, updatedAt: thread.updatedAt });
  }

  answer(input: DashboardAnswerInput, device?: string): DashboardResult {
    if (input.choice !== null && typeof input.choice !== "string") throw new Error("Pick a choice or write an answer.");
    return this.record(input, { kind: "answer", choice: input.choice, note: asText(input.note, DASHBOARD_LIMITS.answer, "Your answer"), replaces: input.replaces }, device, input.client);
  }

  keep({ items, client }: DashboardKeepInput, device?: string): DashboardResult[] {
    const bodies = items.map(({ id }) => this.question(id).body);
    if (bodies.some((body) => !body.decided)) throw new Error("Only a choice made for now can be kept.");
    return items.map((item, i) => this.record(item, { kind: "answer", choice: bodies[i].recommended, note: asText(item.note, DASHBOARD_LIMITS.answer, "Your note") }, device, client));
  }

  askBack(input: DashboardAskBackInput, device?: string): DashboardResult {
    const note = asText(input.text, DASHBOARD_LIMITS.answer, "Your question");
    if (!note) throw new Error("Write what you want to ask.");
    return this.record(input, { kind: "ask-back", choice: null, note }, device, input.client);
  }

  /** Saves what the user said before anything is sent, so that nothing after this can lose it. */
  private record({ id, revision }: { id: string; revision: number }, said: Omit<NewAnswer, "device" | "client">, device?: string, client?: string): DashboardResult {
    const stage = this.store.dashboard.get(id)?.stage;
    const { status, item } = this.store.dashboard.answer(id, revision, { ...said, device: device ?? null, client: typeof client === "string" ? client : null }, this.host.now());
    if (status !== "done") return { status, item: this.shown(item) };
    const { body } = this.question(id);
    const answer = item.answer!;
    // Keeping a choice costs no turn, unless there's more to hear, or merging its PR waited for this.
    if (answer.kind === "keep" && !answer.note && !(stage === "soon" && body.decided?.costLater)) {
      this.store.dashboard.setDelivery([answer.id], "quiet");
      this.unsend(answer);
    } else this.deliver(answer);
    this.changed();
    if (item.threadId) this.host.autoSettle(item.threadId);
    return { status, item: this.shown(this.store.dashboard.get(id)!) };
  }

  resend(answerId: string): DashboardItem {
    const answer = this.store.dashboard.getAnswer(answerId);
    const item = answer && this.question(answer.itemId);
    if (!item || item.answer?.id !== answerId) throw new Error("That answer was replaced.");
    if (answer.delivery === "unsent") {
      this.deliver(answer);
      this.changed();
    }
    return this.shown(this.question(item.id));
  }

  /** Starts a thread on an answer no thread can take, which has the question from then on. */
  async start(id: string): Promise<Thread> {
    const item = this.question(id);
    const { answer } = item;
    if (this.starting.has(id)) throw new Error("A thread is already starting for this.");
    if (answer?.delivery !== "unsent") throw new Error("Its thread has the answer.");
    if (!item.projectId) throw new Error("Its project was removed from Nimis.");
    const { dashboard } = this.store;
    this.starting.add(id);
    try {
      const thread = await this.host.createThread(item.projectId, answersMessage([this.told(item, answer, "it's gone")]));
      dashboard.assign(id, thread.id);
      dashboard.setDelivery([answer.id], "sent");
      if (answer.kind === "change") this.tellRelied(answer.id);
      return thread;
    } finally {
      this.starting.delete(id);
      this.changed();
    }
  }

  /** "Answer later": moves a native question's questions here and lets its thread carry on. */
  answerLater(approvalId: string): DashboardItem[] {
    const request = this.host.approval(approvalId);
    if (!request) throw new Error("This question was already answered or cancelled.");
    const questions = questionsIn(request.toolName, request.input);
    if (!questions) throw new Error("Only a question can be answered later.");
    if (request.agentId) throw new Error("A sub-agent asks this and can't wait for the answer. Answer it in its thread.");
    const thread = this.host.thread(request.threadId);
    const about = this.about(thread);
    const items = questions.map(({ question, header, options, multiSelect }) => {
      const body: QuestionBody = {
        kind: "question", question, context: header, options: options.map(({ label, description }) => ({ label, consequence: description })), ...(multiSelect && { multiSelect }),
        recommended: null, why: null, held: null, carryingOn: null, decided: null,
      };
      return this.store.dashboard.add({ body, ...about, toolUseId: request.toolUseId }, this.host.now());
    });
    this.host.putOff(approvalId, answeredLater(items.map((i) => i.id)));
    this.changed();
    return items;
  }

  /** What an item keeps of the thread it's from. */
  about(thread: Thread) {
    const project = this.store.getProject(thread.projectId);
    return { threadId: thread.id, threadTitle: thread.title, projectId: project?.id ?? null, projectName: project?.name ?? "No project", leadId: thread.parentId };
  }

  // Getting answers to threads

  /** Sends an answer to the thread that asked, else to the one coordinating it, with what already waits there. `from` told it, so it knows. */
  deliver(answer: DashboardAnswer, from?: string): void {
    const { dashboard } = this.store;
    const item = this.question(answer.itemId);
    this.dropReplaced(answer);
    const asker = this.unreachable(item);
    const to = asker === null ? item.threadId : item.leadId && this.host.unreachable(item.leadId) === null ? item.leadId : null;
    if (!to) return dashboard.setDelivery([answer.id], "unsent", { problem: asker });
    if (to === from) return dashboard.setDelivery([answer.id], "sent");
    const waiting = this.host.waiting(to);
    this.compose(to, waiting?.id ?? randomUUID(), [...this.others(waiting?.answers, item.id), answer]);
  }

  private others(answers: readonly DashboardReply[] = [], itemId: string): DashboardAnswer[] {
    return answers.flatMap((a) => (a.itemId === itemId ? [] : this.store.dashboard.getAnswer(a.answerId) ?? []));
  }

  /** Takes what the user replaced with a quiet answer out of the thread's queue. */
  private unsend(answer: DashboardAnswer): void {
    this.dropReplaced(answer);
    const { threadId, leadId } = this.question(answer.itemId);
    for (const to of [threadId, leadId]) {
      const waiting = to && this.host.waiting(to);
      if (!waiting || !waiting.answers.some((a) => a.itemId === answer.itemId)) continue;
      const rest = this.others(waiting.answers, answer.itemId);
      if (rest.length) this.compose(to, waiting.id, rest);
      else this.host.unqueue(waiting.id);
    }
  }

  private compose(to: string, messageId: string, answers: DashboardAnswer[]): void {
    const told = answers.map((a) => {
      const about = this.question(a.itemId);
      return this.told(about, a, about.threadId === to ? null : this.unreachable(about) ?? "it's busy");
    });
    // First, so a quit before it's queued sends it again rather than losing it, and one after doesn't.
    this.store.dashboard.setDelivery(answers.map((a) => a.id), "queued", { messageId });
    this.host.send(to, messageId, answersMessage(told), told.map(({ item: { id, body }, answer: a }) =>
      ({ answerId: a.id, itemId: id, kind: a.kind, question: body.question, answer: saidShortly(a) })));
  }

  private unreachable({ threadId }: DashboardItem): string | null {
    return threadId ? this.host.unreachable(threadId) : "The thread was deleted.";
  }

  /** An answer the user replaced before its thread got it isn't sent any more. */
  private dropReplaced({ id, itemId }: DashboardAnswer): void {
    const { dashboard } = this.store;
    const replaced = dashboard.answers(itemId).filter((a) => a.id !== id && isPending(a));
    if (replaced.length) dashboard.setDelivery(replaced.map((a) => a.id), "unsent", { problem: "You replaced it before it was sent." });
  }

  private told(item: QuestionItem, answer: DashboardAnswer, passedOn: string | null): Told {
    const earlier = this.store.dashboard.answers(item.id).filter((a) => a.id !== answer.id && a.revision === answer.revision && a.delivery === "sent" && a.kind !== "ask-back");
    const state = this.store.dashboard.prState(item.id);
    return {
      item, answer, passedOn, before: earlier.at(-1) ?? null,
      pr: state === "merged" ? "merged" : OPEN_STATES.has(state) ? "open" : null,
      stacked: answer.kind === "change" && item.pr ? this.host.stackedOn(item.pr) : [],
    };
  }

  /** Other threads whose work was said to rely on a choice hear that it changed. Best effort: its own thread checks them. */
  private tellRelied(answerId: string): void {
    const answer = this.store.dashboard.getAnswer(answerId);
    const item = answer && this.store.dashboard.get(answer.itemId);
    if (!item || !isQuestion(item)) return;
    const relied = (item.body.decided?.reliedOnBy ?? []).filter((r) => r.threadId && r.threadId !== item.threadId);
    for (const { threadId, label } of relied.slice(0, MAX_RELIED_TOLD)) this.host.note(threadId!, reliedOnNote({ item, answer }, label));
  }

  /** A message with these answers reached its thread. */
  delivered(answers: readonly DashboardReply[], messageId: string): void {
    this.store.dashboard.setDelivery(answers.map((a) => a.answerId), "sent", { messageId });
    for (const { answerId, kind } of answers) if (kind === "change") this.tellRelied(answerId);
    this.changed();
  }

  /** A sent message with answers went back to its thread's queue, under this id. */
  requeued(answers: readonly DashboardReply[], messageId: string): void {
    this.store.dashboard.setDelivery(answers.map((a) => a.answerId), "queued", { messageId });
    this.changed();
  }

  /** The user, or an agent they asked, took a message with answers off the queue. */
  removed(answers: readonly DashboardReply[]): void {
    this.store.dashboard.setDelivery(answers.map((a) => a.answerId), "unsent", { problem: "It was taken off the thread's queue." });
    this.changed();
  }

  /** Sends again what was waiting in the queue of a thread that's gone, or that a quit cut off. */
  redeliver(): void {
    const { dashboard } = this.store;
    let any = false;
    for (const { id } of dashboard.answersIn("saved", "queued")) {
      const answer = dashboard.getAnswer(id)!;
      const { messageId } = answer;
      const item = dashboard.get(answer.itemId)!;
      if (messageId && this.host.queued(messageId)) continue;
      any = true;
      if (messageId && [item.threadId, item.leadId].some((to) => to && this.host.received(to, messageId))) dashboard.setDelivery([id], "sent", { messageId });
      else if (item.answer?.id !== id) dashboard.setDelivery([id], "unsent", { problem: "You replaced it before it was sent." });
      else this.deliver(answer);
    }
    if (any) this.changed();
  }

  /** What goes along with the thread's next message, and the kept choices in it to pass to `delivered` once a turn has read it. */
  context(threadId: string, fromUser: boolean): { text: string; answers: string[] } {
    const { dashboard } = this.store;
    const kept = dashboard.answersIn("quiet").flatMap((a) => {
      const item = dashboard.get(a.itemId);
      return item && isQuestion(item) && item.threadId === threadId && item.answer?.id === a.id ? [{ item, id: a.id }] : [];
    });
    const waiting = fromUser ? dashboard.open().filter(isQuestion).filter((i) => onUser(i) && (i.threadId === threadId || i.leadId === threadId)) : [];
    // Its own first: a coordinator can have many more of its workers'.
    waiting.sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId));
    return { text: dashboardContext(kept.map((k) => k.item), waiting.slice(0, MAX_REMINDED), Math.max(0, waiting.length - MAX_REMINDED)), answers: kept.map((k) => k.id) };
  }

  /** The thread has read that the user kept these choices. */
  heard(answers: readonly string[], messageId: string): void {
    const quiet = answers.filter((id) => this.store.dashboard.getAnswer(id)?.delivery === "quiet");
    if (!quiet.length) return;
    this.store.dashboard.setDelivery(quiet, "sent", { messageId });
    this.changed();
  }

  // Following threads and PRs

  /** The thread's questions that wait for the user, which it isn't done without. Choices made for now don't count. */
  waitingOn(threadId: string): QuestionItem[] {
    return this.store.dashboard.open().filter((i): i is QuestionItem => i.threadId === threadId && isQuestion(i) && undecided(i) && onUser(i));
  }

  /** The thread stopped working: what the user changed or asked it, and it didn't get to, goes back to them. */
  stopped(threadId: string): void {
    const { dashboard } = this.store;
    let any = false;
    for (const { id, state, unconfirmed, answer, ...item } of dashboard.open()) {
      if (answer?.delivery !== "sent" || (state !== "asked-back" && (state !== "changing" || unconfirmed))) continue;
      // It can have gone to the coordinating thread. One a new thread was started for has no message.
      if (answer.messageId ? !this.host.received(threadId, answer.messageId) : item.threadId !== threadId) continue;
      if (this.host.working(threadId, answer.messageId)) continue;
      if (state === "changing") dashboard.setUnconfirmed(id, true);
      else dashboard.returnToUser(id);
      any = true;
    }
    if (any) this.changed();
  }

  /** An agent closed the item, which can have been all its thread waited for. */
  closed({ threadId }: DashboardItem): void {
    this.changed();
    if (threadId) this.host.autoSettle(threadId);
  }

  /** The thread was settled: its questions leave the list, and its choices without a PR do in a week. */
  settled(threadId: string): void {
    const { dashboard } = this.store;
    const now = this.host.now();
    const items = dashboard.open().filter((i): i is QuestionItem => i.threadId === threadId && isQuestion(i) && onUser(i));
    for (const item of items) {
      if (undecided(item)) dashboard.close(item.id, "settled", now);
      else if (!item.pr) dashboard.setFold(item.id, now + REVIEW_MS);
    }
    if (items.length) this.changed();
  }

  unsettled(threadId: string): void {
    for (const item of this.store.dashboard.open()) if (item.threadId === threadId && !item.pr) this.store.dashboard.setFold(item.id, null);
  }

  /** Before a thread is deleted: nobody settled it first, perhaps. */
  deleting(threadId: string): void {
    for (const item of this.store.dashboard.open()) if (item.threadId === threadId && isQuestion(item) && !undecided(item) && !item.pr) this.store.dashboard.setFold(item.id, this.host.now() + REVIEW_MS);
  }

  /** A PR was seen, for a thread's link or an item of its own (see prs). */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state" | "pr"> & Partial<Pick<ThreadLink, "threadId" | "role">>): void {
    if (link.kind !== "github-pr") return;
    const { dashboard } = this.store;
    const attached = !!link.threadId && link.role === "implementing" && dashboard.attachPr(link.threadId, link.ref);
    let any = dashboard.sawPr(link) || attached;
    const target = holdTarget.pr(link.ref);
    for (const item of link.state === null ? [] : dashboard.open()) {
      if (!item.pr || holdTarget.pr(item.pr) !== target || !isQuestion(item)) continue;
      this.checkReview(item);
      const outdated = undecided(item) && DONE_STATES.has(link.state) ? `Its PR was ${link.state}.` : null;
      if (item.outdated === outdated) continue;
      dashboard.setOutdated(item.id, outdated);
      any = true;
    }
    if (any) this.changed();
  }

  /** A choice whose PR is done waits for the user a week longer. */
  checkReview(item: QuestionItem): void {
    if (!undecided(item) && item.pr) this.store.dashboard.setFold(item.id, DONE_STATES.has(this.store.dashboard.prState(item.id)) ? this.host.now() + REVIEW_MS : null);
  }

  /** The PRs items are about that aren't known to be done, with a folder to ask GitHub from: no open thread may have them linked. */
  prs(): { ref: string; cwd: string }[] {
    const { dashboard } = this.store;
    return dashboard.open().flatMap(({ id, pr, projectId }) => {
      const cwd = projectId && this.store.getProject(projectId)?.path;
      return pr && cwd && !DONE_STATES.has(dashboard.prState(id)) ? [{ ref: pr, cwd }] : [];
    });
  }
}
