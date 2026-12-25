// The dashboard's backend half (see src/shared/dashboard.ts): what the user does there, and getting
// their answers to the threads that asked. dashboardAgents.ts has the agents' half.

import { randomUUID } from "node:crypto";
import {
  DASHBOARD_LIMITS, holdTarget, isQuestion, QUESTION_MODES,
  type DashboardAnswer, type DashboardAnswerInput, type DashboardAskBackInput, type DashboardItem, type DashboardKeepInput, type DashboardReply,
  type DashboardResult, type DashboardSnapshot, type QuestionBody, type QuestionItem, type QuestionMode,
} from "@shared/dashboard";
import { type Question, questionsIn } from "@shared/questions";
import { isUndone } from "@shared/rollback";
import { NO_PROJECT, type ApprovalRequest, type BackendEvent, type Thread, type ThreadLink } from "@shared/types";
import { answeredLater, answersMessage, dashboardContext, notAnsweredNote, reliedOnNote, saidShortly, SUBAGENT_WHILE_ASLEEP, type Told } from "./dashboardText";
import { isPending, type NewAnswer } from "./dashboardStore";
import { prIdentity } from "@shared/workDecision";
import type { Store } from "./db";
import { DONE_STATES, OPEN_STATES, openWork } from "./links";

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
  /** Whether a thread on a linked computer leads this one. */
  ledElsewhere(id: string): boolean;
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
  /** Where the message waits, the answers in it, and whether it's out of reach: edited by the user, being edited, or being sent. */
  queued(messageId: string): { threadId: string; paused: boolean; answers: DashboardReply[]; touched: boolean } | undefined;
  /** Whether the thread still has work running, or this message to answer. */
  working(threadId: string, messageId: string | null): boolean;
  /** Whether the thread is in no turn, nor about to be in one. */
  idle(threadId: string): boolean;
  /** The last message the thread's turn got, or null if it began by itself. */
  turnMessage(threadId: string): string | null;
  /** Tells a thread something as Nimis if it can be told now, or with `keep`, once a usage stop is over. */
  note(threadId: string, text: string, keep?: boolean): void;
  /** Settles the thread if only its question kept it from settling. */
  autoSettle(threadId: string): void;
  /** Starts a thread on this message, which can be `hidden` from linked desktops. Reports it through `delivered`. */
  createThread(projectId: string, text: string, title: string, answers: DashboardReply[], hidden: boolean): Promise<Thread>;
  approval(id: string): ApprovalRequest | undefined;
  /** Ends a native question unanswered, with this message to its agent. */
  putOff(approvalId: string, message: string): void;
  /** Starts the thread an agent suggested (see DashboardNotes.start). */
  startSuggestion(id: string): Promise<Thread>;
}

const REPLACED = "You replaced it before it was sent.";
const undecided = ({ body }: DashboardItem): boolean => body.kind === "question" && !body.decided;
const onAgent = ({ state, unconfirmed }: DashboardItem): boolean => state === "asked-back" || (state === "changing" && !unconfirmed);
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

  /**
   * Puts away an outcome, suggestion or note. A question needs an answer, or its agent to withdraw it. One
   * being changed can go once its thread stopped without confirming that, and an answer can if it wasn't sent.
   */
  dismiss(id: string): void {
    const item = this.store.dashboard.get(id);
    if (!item) return;
    const unsent = item.answer?.delivery === "unsent";
    if (item.state === "closed" && !unsent) return;
    if (item.body.kind === "question" && item.state !== "closed" && !(item.state === "changing" && (item.unconfirmed || unsent))) throw new Error("Answer this question, or put it on hold.");
    this.store.dashboard.close(id, "dismissed", this.host.now());
    this.changed();
  }

  /** Brings back an item closed by mistake: from chat, with its thread, or put away. */
  reopen(id: string): DashboardItem {
    const item = this.store.dashboard.get(id);
    if (!item) throw new Error("That item is no longer on the dashboard.");
    if (item.state !== "closed") return item;
    if (!["chat", "settled", "dismissed", "unreviewed"].includes(item.closed!.reason)) throw new Error("Change its answer instead.");
    const chat = item.closed!.reason === "chat";
    // What another thread took for an answer mustn't reach the one that asked.
    if (chat) {
      this.checkReplaceable(id);
      this.takeBack(id);
    }
    const open = this.store.dashboard.reopen(id, this.host.now());
    if (isQuestion(open)) this.checkReview(open);
    // Its thread went ahead on an answer the user says they didn't give.
    if (chat && item.answer?.delivery === "sent" && isQuestion(open) && open.threadId) this.host.note(open.threadId, notAnsweredNote(open), true);
    this.changed();
    return open;
  }

  /** Throws if the thread can't ask that way. */
  checkMode(threadId: string, mode: QuestionMode | null): void {
    if (mode !== "ask" && this.host.ledElsewhere(threadId)) throw new Error("A thread on a linked computer leads this one, so it always stops and asks. Its questions only get there that way.");
  }

  setMode(threadId: string, mode: QuestionMode | null): void {
    if (mode !== null && !QUESTION_MODES.includes(mode)) throw new Error("Choose how the thread asks questions.");
    this.checkMode(threadId, mode);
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
    const { stage, state } = this.store.dashboard.get(id) ?? {};
    if (said.replaces || state === "asked-back") this.checkReplaceable(id);
    const told = this.toldOf(id);
    const { status, item } = this.store.dashboard.answer(id, revision, { ...said, device: device ?? null, client: typeof client === "string" ? client : null }, this.host.now(), told);
    if (status !== "done") return { status, item: this.shown(item) };
    const { body } = this.question(id);
    const answer = item.answer!;
    // Keeping a choice costs no turn, unless there's more to hear, merging its PR waited for this, or its thread took a chat for the answer.
    if (answer.kind === "keep" && !answer.note && !(stage === "soon" && body.decided?.costLater)
      && !this.store.dashboard.answers(id).some((a) => a.kind === "chat" && told.has(a.id) && a.revision === answer.revision)) {
      this.store.dashboard.setDelivery([answer.id], "quiet");
      this.takeBack(id, answer.id);
    } else this.deliver(answer);
    this.closed(item);
    return { status, item: this.shown(this.store.dashboard.get(id)!) };
  }

  /** Throws if the last answer isn't one to what the item asks now. */
  private checkCurrent(item: QuestionItem): void {
    if (item.answer?.revision !== item.revision) throw new Error("The question has changed since you answered it.");
  }

  resend(answerId: string): DashboardItem {
    const answer = this.store.dashboard.getAnswer(answerId);
    const item = answer && this.question(answer.itemId);
    if (!item || item.answer?.id !== answerId) throw new Error("That answer no longer stands.");
    this.checkCurrent(item);
    if (answer.delivery === "unsent") {
      this.store.dashboard.takeOut(item.id);
      this.deliver(answer);
      this.changed();
    }
    return this.shown(this.question(item.id));
  }

  /** Starts a thread on work an agent suggested, or on an answer no thread can take, which has the question from then on. */
  async start(id: string): Promise<Thread> {
    if (this.store.dashboard.get(id)?.body.kind === "suggestion") return this.host.startSuggestion(id);
    const item = this.question(id);
    const { answer } = item;
    if (this.starting.has(id)) throw new Error("A thread is already starting for this.");
    if (!answer) throw new Error("You haven't answered this.");
    if (answer.delivery !== "unsent") throw new Error("Its thread has the answer.");
    this.checkCurrent(item);
    if (!item.projectId) throw new Error("Its project was removed from Nimis.");
    const { dashboard } = this.store;
    this.starting.add(id);
    try {
      // An assistant's project holds only the assistant.
      const project = this.store.getProject(item.projectId)?.assistant ? NO_PROJECT : item.projectId;
      // Its title says what was asked, which linked desktops aren't shown while any thread is hidden.
      const thread = await this.host.createThread(project, answersMessage([this.told(item, answer, "it's gone")]), item.body.question, [this.reply(item, answer)],
        this.store.hasHiddenThreads());
      dashboard.takeOut(id);
      return thread;
    } catch (err) {
      if (dashboard.getAnswer(answer.id)?.delivery === "sent") dashboard.setDelivery([answer.id], "unsent", { problem: "The new thread couldn't start." });
      throw err;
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
    const message = this.takeQuestions(request, questions);
    this.host.putOff(approvalId, message.text);
    this.changed();
    return message.items;
  }

  /**
   * A native question asked while the user sleeps: moves it here, so its thread carries on, and returns what its
   * agent is told. Null for one that has to wait where it is, since an agent on a linked computer answers it there.
   */
  whileAsleep(request: ApprovalRequest): string | null {
    const questions = questionsIn(request.toolName, request.input);
    if (!questions || this.host.ledElsewhere(request.threadId)) return null;
    if (request.agentId) return SUBAGENT_WHILE_ASLEEP;
    const { text } = this.takeQuestions(request, questions);
    this.changed();
    return text;
  }

  private takeQuestions(request: ApprovalRequest, questions: Question[]) {
    const about = this.about(this.host.thread(request.threadId));
    const items = questions.map(({ question, header, options, multiSelect }) => {
      const body: QuestionBody = {
        kind: "question", question, context: header, options: options.map(({ label, description }) => ({ label, consequence: description })), ...(multiSelect && { multiSelect }),
        recommended: null, why: null, held: null, carryingOn: null, decided: null,
      };
      return this.store.dashboard.add({ body, ...about, toolUseId: request.toolUseId }, this.host.now());
    });
    return { items, text: answeredLater(items.map((i) => i.id)) };
  }

  /** What an item keeps of the thread it's from. */
  about(thread: Thread) {
    const project = this.store.getProject(thread.projectId);
    return { threadId: thread.id, threadTitle: thread.title, projectId: project?.id ?? (thread.projectId === NO_PROJECT ? NO_PROJECT : null), projectName: project?.name ?? "No project", leadId: thread.parentId };
  }

  // Getting answers to threads

  /** Sends an answer to the thread that asked, else to the one coordinating it, with what already waits there. `from` told it, so it knows. */
  deliver(answer: DashboardAnswer, from?: string): void {
    const { dashboard } = this.store;
    const item = this.question(answer.itemId);
    const asker = from === item.threadId ? null : this.unreachable(item);
    const to = asker === null ? item.threadId : item.leadId && this.host.unreachable(item.leadId) === null ? item.leadId : null;
    if (to && to === from) {
      this.takeBack(item.id, answer.id);
      dashboard.assign(item.id, to);
      return dashboard.setDelivery([answer.id], "sent", { messageId: this.host.turnMessage(to) });
    }
    this.takeBack(item.id, answer.id, to && this.host.waiting(to)?.id);
    if (!to) return dashboard.setDelivery([answer.id], "unsent", { problem: asker });
    const waiting = this.host.waiting(to);
    this.compose(to, waiting?.id ?? randomUUID(), [...this.others(waiting?.answers, item.id), answer]);
  }

  private others(answers: readonly DashboardReply[] = [], itemId: string): DashboardAnswer[] {
    return answers.flatMap((a) => (a.itemId === itemId ? [] : this.store.dashboard.getAnswer(a.answerId) ?? []));
  }

  /** The answers to an item, except `by`, that no thread has yet. */
  private replaced(itemId: string, by?: string): DashboardAnswer[] {
    return this.store.dashboard.answers(itemId).filter((a) => a.id !== by && isPending(a));
  }

  /** Throws if the earlier answer is in a message that can't be changed from here, and would reach the thread after this one. */
  private checkReplaceable(itemId: string): void {
    if (this.replaced(itemId).some((a) => a.messageId && this.host.queued(a.messageId)?.touched)) {
      throw new Error("Your earlier answer is in a message you edited, or that's being sent, in its thread's queue. Change it there, or remove it and answer again.");
    }
  }

  /** Takes an item's answers, except the new one (`by`), out of the queues they wait in, except from the message (`into`) that's about to be rewritten. */
  private takeBack(itemId: string, by?: string, into?: string | null): void {
    for (const { id: old, messageId } of this.replaced(itemId, by)) {
      const at = messageId ? this.host.queued(messageId) : undefined;
      if (at?.touched) continue;
      const rest = this.others(at?.answers, itemId);
      if (at && messageId !== into && !rest.length) this.host.unqueue(messageId!);
      this.store.dashboard.setDelivery([old], "unsent", { problem: REPLACED });
      if (at && messageId !== into && rest.length) this.compose(at.threadId, messageId!, rest);
    }
  }

  private compose(to: string, messageId: string, answers: DashboardAnswer[]): void {
    const told = answers.map((a) => {
      const about = this.question(a.itemId);
      return this.told(about, a, about.threadId === to ? null : this.unreachable(about) ?? "it's busy");
    });
    // First, so a quit before it's queued sends it again rather than losing it, and one after doesn't.
    this.store.dashboard.setDelivery(answers.map((a) => a.id), "queued", { messageId });
    this.host.send(to, messageId, answersMessage(told), told.map(({ item, answer }) => this.reply(item, answer)));
  }

  private reply({ id, body }: QuestionItem, answer: DashboardAnswer): DashboardReply {
    return { answerId: answer.id, itemId: id, kind: answer.kind, question: body.question, answer: saidShortly(answer) };
  }

  private unreachable({ threadId }: DashboardItem): string | null {
    return threadId ? this.host.unreachable(threadId) : "The thread was deleted.";
  }

  /** The answers to an item that its thread was sent and still has. It can have acted on one it isn't known to have read. */
  private toldOf(itemId: string): Set<string> {
    const { dashboard } = this.store;
    const answers = dashboard.answers(itemId);
    if (!answers.length) return new Set();
    const thread = dashboard.get(itemId)?.threadId;
    const undone = thread ? this.store.undone(thread) : [];
    const sent = thread ? this.store.dashboardAnswersTold(thread).filter(({ seq }) => !isUndone(undone, seq)) : [];
    return new Set([...sent.map((a) => a.answerId), ...answers.filter((a) => a.delivery === "sent").map((a) => a.id)]);
  }

  private told(item: QuestionItem, answer: DashboardAnswer, passedOn: string | null): Told {
    const others = this.store.dashboard.answers(item.id).filter((a) => a.id !== answer.id && a.revision === answer.revision && a.kind !== "ask-back" && !a.takenBack);
    const sent = others.length ? this.toldOf(item.id) : new Set();
    const earlier = others.filter((a) => sent.has(a.id));
    const state = this.store.dashboard.prState(item.id);
    return {
      item, answer, passedOn, before: earlier.at(-1) ?? null,
      pr: state === "merged" ? "merged" : OPEN_STATES.has(state) ? "open" : null,
      stacked: answer.kind === "change" && item.pr ? this.stackedOn(item.pr) : [],
    };
  }

  /** The PRs based on this one's branch, as far as threads' links show. */
  private stackedOn(ref: string): string[] {
    const links = this.store.listThreads().flatMap((t) => t.links.filter((l) => l.kind === "github-pr"));
    const target = links.find((l) => prIdentity(l.ref) === prIdentity(ref) && l.pr?.target)?.pr!.target;
    return !target ? [] : [...new Set(links.filter((l) => !DONE_STATES.has(l.state) && l.pr?.target?.repo === target.repo && l.pr.target.base === target.branch).map((l) => l.ref))];
  }

  /** Other threads whose work was said to rely on a choice hear that it changed. Best effort: its own thread checks them. */
  private tellRelied(answerId: string): void {
    const answer = this.store.dashboard.getAnswer(answerId);
    const item = answer && this.store.dashboard.get(answer.itemId);
    if (!item || !isQuestion(item)) return;
    const relied = (item.body.decided?.reliedOnBy ?? []).filter((r) => r.threadId && r.threadId !== item.threadId);
    for (const { threadId, label } of relied.slice(0, MAX_RELIED_TOLD)) this.host.note(threadId!, reliedOnNote({ item, answer }, label));
  }

  /** A message with these answers reached a thread, which has their questions from then on if another one asked. */
  delivered(answers: readonly DashboardReply[], messageId: string, threadId: string): void {
    const { dashboard } = this.store;
    dashboard.setDelivery(answers.map((a) => a.answerId), "sent", { messageId });
    for (const { itemId } of answers) dashboard.assign(itemId, threadId);
    // Not when it's sent again.
    const changes = answers.filter((a) => a.kind === "change");
    const told = changes.length ? this.store.dashboardAnswersTold(threadId) : [];
    for (const { answerId } of changes) if (told.filter((a) => a.answerId === answerId).length === 1) this.tellRelied(answerId);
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

  /** The agent may not have read these messages: the user stopped the turn they were sent into, or it never ran or was cut off. */
  unread(messageIds: readonly string[], stopped = false): void {
    const { dashboard } = this.store;
    // Not what a tool told the agent, or it told a tool, while it was at one of them.
    const sent = messageIds.length ? dashboard.sentIn(messageIds).filter((a) => this.carried(a)) : [];
    if (!sent.length) return;
    dashboard.setDelivery(sent.map((a) => a.id), "unsent", { problem: stopped ? "The thread was stopped, and may not have read it." : "The thread's turn was cut off, and it may not have read it." });
    this.changed();
  }

  /** Whether the answer went to its thread in a message, rather than through a tool. */
  private carried({ id, itemId, messageId }: DashboardAnswer): boolean {
    const threadId = this.store.dashboard.get(itemId)?.threadId;
    return !threadId || !!this.store.userMessage(threadId, messageId!)?.dashboardAnswers?.some((a) => a.answerId === id);
  }

  /** The thread was rolled back, or that was undone: what its agent has read changes with it. */
  rolledBack(threadId: string): void {
    const { dashboard } = this.store;
    const messages = this.store.messagesUndone(threadId);
    let any = false;
    for (const answer of dashboard.answersIn("sent", "unsent", "quiet")) {
      const { id, itemId, revision, kind, note, delivery, messageId } = answer;
      // One that isn't sent keeps its message only from a rollback.
      const undone = messageId ? messages.get(messageId) : undefined;
      // The user answers the wording there is now, not one from before.
      if (undone === undefined || dashboard.get(itemId)!.revision !== revision) continue;
      // What the agent took from the chat goes with the chat.
      if (kind === "chat" && !this.carried(answer)) {
        if (!dashboard.unquote(answer, undone)) continue;
        this.checkReview(this.question(itemId));
        any = true;
        continue;
      }
      if (undone === (delivery !== "sent")) continue;
      dashboard.setDelivery([id], !undone ? "sent" : kind === "keep" && !note ? "quiet" : "unsent", { messageId, problem: undone ? "The turn that had it was rolled back." : null });
      any = true;
    }
    if (any) this.changed();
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
      const got = messageId && [item.threadId, item.leadId].find((to) => to && this.store.userMessage(to, messageId));
      if (got) {
        dashboard.setDelivery([id], "sent", { messageId });
        dashboard.assign(item.id, got);
      } else if (item.answer?.id !== id) dashboard.setDelivery([id], "unsent", { problem: REPLACED });
      else this.deliver(answer);
    }
    if (any) this.changed();
    this.returnLost();
  }

  /** What the user changed or asked back goes back to them if a quit, or its thread's end, left nobody at it. */
  private returnLost(): void {
    const { dashboard } = this.store;
    const lost = dashboard.open().filter(onAgent);
    const gone = lost.filter((i) => !i.threadId && i.answer?.delivery === "sent");
    dashboard.setDelivery(gone.map((i) => i.answer!.id), "unsent", { problem: "The thread was deleted." });
    if (gone.length) this.changed();
    for (const id of new Set(lost.flatMap((i) => i.threadId ?? []))) if (this.host.idle(id)) this.stopped(id);
  }

  /** The thread's agent was told the answer by a tool. */
  read(answer: DashboardAnswer, threadId: string): void {
    // One from chat that has its thread's message is a quote from that thread's own (see rolledBack), and another thread passed this one on.
    this.store.dashboard.setDelivery([answer.id], "sent", { messageId: answer.kind === "chat" ? null : this.host.turnMessage(threadId) });
    this.changed();
  }

  /** What goes along with the thread's next message, and the kept choices in it to pass to `heard` once a turn has read it. */
  context(threadId: string, fromUser: boolean): { text: string; kept: string[] } {
    const { dashboard } = this.store;
    const kept = dashboard.quiet(threadId).filter(isQuestion);
    const waiting = fromUser ? dashboard.around(threadId).filter(isQuestion).filter((i) => i.state === "open") : [];
    // Its own first: a coordinator can have many more of its workers'.
    waiting.sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId));
    return { text: dashboardContext(threadId, kept, waiting.slice(0, MAX_REMINDED), Math.max(0, waiting.length - MAX_REMINDED)), kept: kept.map((k) => k.answer!.id) };
  }

  /** The thread has read that the user kept these choices. */
  heard(answers: readonly string[], messageId: string): void {
    const quiet = answers.filter((id) => this.store.dashboard.getAnswer(id)?.delivery === "quiet");
    if (!quiet.length) return;
    this.store.dashboard.setDelivery(quiet, "sent", { messageId });
    this.changed();
  }

  // Following threads and PRs

  /** The thread's questions and choices that aren't answered yet. */
  openOf(threadId: string): QuestionItem[] {
    return this.store.dashboard.open({ threadId }).filter(isQuestion).filter(onUser);
  }

  /** The thread's questions that wait for the user, which it isn't done without. Choices made for now don't count. */
  waitingOn(threadId: string): QuestionItem[] {
    return this.openOf(threadId).filter(undecided);
  }

  /** The thread stopped working: what the user changed or asked it, and it didn't get to, goes back to them. */
  stopped(threadId: string): void {
    const { dashboard } = this.store;
    let any = false;
    for (const { id, state, answer } of dashboard.open({ threadId }).filter(onAgent)) {
      if (answer?.delivery !== "sent") continue;
      if (this.host.working(threadId, answer.messageId)) continue;
      if (state === "changing") dashboard.setUnconfirmed(id);
      else {
        dashboard.returnToUser(id);
        this.checkReview(this.question(id));
      }
      any = true;
    }
    if (any) this.changed();
  }

  /** The item was answered or closed, which can have been all its thread waited for. */
  closed({ threadId }: DashboardItem): void {
    this.changed();
    if (threadId) this.host.autoSettle(threadId);
  }

  /** The thread was settled: its questions leave the list, and its choices without a PR do in a week. */
  settled(threadId: string): void {
    const { dashboard } = this.store;
    const now = this.host.now();
    const items = this.openOf(threadId);
    for (const item of items) {
      if (undecided(item)) dashboard.close(item.id, "settled", now);
      else if (!item.pr) dashboard.setFold(item.id, now + REVIEW_MS);
    }
    if (items.length) this.changed();
  }

  unsettled(threadId: string): void {
    for (const item of this.store.dashboard.open({ threadId })) if (!item.pr) this.store.dashboard.setFold(item.id, null);
  }

  /** Before a thread is deleted: nobody settled it first, perhaps. */
  deleting(threadId: string): void {
    for (const item of this.openOf(threadId)) if (!undecided(item) && !item.pr) this.store.dashboard.setFold(item.id, this.host.now() + REVIEW_MS);
  }

  /** The thread took on a PR. Its choices that a merge makes expensive are about that one, unless it has others open. */
  tookOn({ threadId, ref }: Pick<ThreadLink, "threadId" | "ref">): void {
    const open = openWork(this.store.getThread(threadId)!.links);
    if (open.length === 1 && open[0].ref === ref && this.store.dashboard.attachPr(threadId, ref)) this.changed();
  }

  /** A PR was seen, for a thread's link or an item of its own (see prs). */
  sawPr(link: Pick<ThreadLink, "kind" | "ref" | "state" | "pr">): void {
    if (link.kind !== "github-pr" || link.state === null) return;
    const { dashboard } = this.store;
    let any = dashboard.sawPr(link);
    for (const item of dashboard.open({ pr: link.ref })) {
      if (!isQuestion(item)) continue;
      this.checkReview(item);
      const outdated = undecided(item) && DONE_STATES.has(link.state) ? `Its PR was ${link.state}.` : null;
      if (item.outdated === outdated) continue;
      dashboard.setOutdated(item.id, outdated);
      any = true;
    }
    if (any) this.changed();
  }

  /** A choice whose PR is done or, without one, whose thread is settled or gone waits for the user a week longer. */
  checkReview(item: QuestionItem): void {
    if (undecided(item)) return;
    const thread = item.threadId ? this.store.getThread(item.threadId) : undefined;
    const done = item.pr ? DONE_STATES.has(this.store.dashboard.prState(item.id)) : !thread || thread.settledAt !== null;
    this.store.dashboard.setFold(item.id, done ? this.host.now() + REVIEW_MS : null);
  }

  /** The PRs items are about that aren't known to be done, with a folder to ask GitHub from: no open thread may have them linked. */
  prs(): { ref: string; cwd: string }[] {
    const { dashboard } = this.store;
    const found = new Map<string, { ref: string; cwd: string }>();
    for (const { id, pr, projectId } of dashboard.open()) {
      const cwd = projectId && this.store.getProject(projectId)?.path;
      if (pr && cwd && !DONE_STATES.has(dashboard.prState(id))) found.set(prIdentity(pr)!, { ref: pr, cwd });
    }
    return [...found.values()];
  }
}
