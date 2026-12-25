import { randomUUID } from "node:crypto";
import type { AssistantSettingsPreview } from "@shared/assistantPreferences";
import { answers as formAnswers, type Form, type Reply as FormReply } from "@shared/elicitation";
import { checkAnswers, DISMISSED_BY_THREAD, QUESTION_TOOL, questionsIn, type QuestionAnswers } from "@shared/questions";
import { WATCHER_ANSWER, WATCHER_DENIAL } from "@shared/threadRefs";
import type { ApprovalRequest, BackendEvent, PermissionMode, Settings, Thread, ThreadEvent } from "@shared/types";
import type { DesktopAttention } from "./attentionDelivery";
import type { Store, ThreadWatch } from "./db";
import { isScheduleMutation, RELAUNCH_TOOL, WAKE_TOOL } from "./mcp";
import type { ApprovalDecision, Classified, SafetyCheck, UserOnly } from "./runner";
import { WATCH_CIRCLE, type WatchNews } from "./watches";

/** What approvals need from the rest of the backend. */
export interface ApprovalHost {
  /** The thread, withheld ones included. Throws if there's none. */
  thread(id: string): Thread;
  /** Whether the thread is withheld from everything outside the backend. */
  isLocalOnly(id: string): boolean;
  /** What answers Claude Code's safety checks in bypass permissions mode. */
  bypassAsks(): Settings["bypassAsks"];
  /** Whether sleep mode is on. */
  asleep(): boolean;
  /** Puts a question on the dashboard in sleep mode and returns what its agent is told, or null if it must wait. */
  questionWhileAsleep(request: ApprovalRequest): string | null;
  /** Whether a thread on a linked computer leads this one. */
  ledElsewhere(threadId: string): boolean;
  inTurn(threadId: string): boolean;
  /** Whether the thread's session is still there to take another turn. */
  hasSession(threadId: string): boolean;
  update(threadId: string, patch: Partial<Thread>): void;
  appendEvent(threadId: string, event: ThreadEvent): void;
  emit(event: BackendEvent): void;
  attention(): Pick<DesktopAttention, "route" | "nextDecision" | "releaseQuiet">;
  /** The thread asked for something, so its assignment hasn't ended after all. */
  stillWorking(threadId: string): void;
  /** The user answered the turn's question, so what follows is theirs. */
  userAnswered(threadId: string): void;
  drainQueue(threadId: string): void;
  /** Holds the thread's queue because its last turn failed. */
  pauseFailed(threadId: string): void;
  tellWatchers(threadId: string, news: WatchNews): void;
  /** Drops news of a request that no longer waits, for every watcher. */
  forgetNews(threadId: string, approvalId: string): void;
  /** Has `watcherId` watch the thread for needs-input too. `watch` is the watch it already has. */
  watchForInput(watcherId: string, threadId: string, watch: ThreadWatch | undefined): void;
  /** Whether a new watch would make a circle through other desktops, or undefined if there's nothing to check. */
  checkWatchPaths(owner: string, id: string): Promise<boolean> | undefined;
}

/** A change to an assistant's settings that waits for the user (see Backend.proposeAssistantSettings). */
export interface AssistantProposal {
  release: () => void;
  review: () => AssistantSettingsPreview;
  apply: (text: string, creationName?: string) => void | Promise<void> | { cleanup: Promise<void> };
  applying?: boolean;
  profile?: boolean;
  /** A browser profile switch, which paired devices can cancel but not review or apply. */
  browserProfile?: boolean;
  reviewed: boolean;
}

interface PendingApproval {
  form?: Form;
  assistantProposal?: AssistantProposal;
  request: ApprovalRequest;
  resolve: (result: ApprovalDecision) => void;
  /** Which of Claude Code's safety checks asked, if one did. */
  safetyCheck: SafetyCheck | null;
  /** Only the user should allow it, or only on their request (see RunnerHooks.requestApproval). */
  userOnly: UserOnly;
  /** What Claude's own Auto check has to do with it (see RunnerHooks.requestApproval). */
  classified?: Classified;
}

/** The threads that waited for an approval when the user went to sleep. */
const LEFT_WAITING_KEY = "sleepLeftWaiting";

type Asked = Pick<PendingApproval, "request" | "safetyCheck" | "userOnly" | "classified">;

/** The approvals, questions and server forms that wait for an answer, and who may give it. Kept in memory only: a resumed turn asks again. */
export class Approvals {
  private pending = new Map<string, PendingApproval>();
  /** The approvals that waited when the user went to sleep, and the threads where they've answered one since. */
  private bedtime = { asked: new Set<string>(), answered: new Set<string>() };

  constructor(private store: Pick<Store, "getThread" | "watching" | "getValue" | "setSetting">, private host: ApprovalHost) {}

  // Share only a generic notice. Keep the schema and answers off the event stream,
  // and let the first valid watcher or desktop answer close both routes.
  async askServerForm(threadId: string, form: Form, signal: AbortSignal,
    desktop: (signal: AbortSignal) => Promise<FormReply | undefined> | undefined): Promise<FormReply> {
    const id = randomUUID();
    const controller = new AbortController();
    const request = { id, threadId, toolUseId: id, toolName: QUESTION_TOOL, requestedAt: Date.now(),
      input: { questions: [{ question: "Codex MCP form pending. Read get_thread for fields.", options: [] }] } };
    const watcher = new Promise<FormReply>(resolve => {
      this.pending.set(id, { request, form, safetyCheck: null, userOnly: false, resolve: decision =>
        resolve(decision.allow ? { action: "accept", values: decision.input.answers as QuestionAnswers } : { action: "decline" }) });
    });
    const cancel = () => this.settle(id, false, undefined, false);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.host.tellWatchers(threadId, { kind: "question", approvalId: id, question: request.input.questions[0].question });
      const local = desktop(controller.signal);
      // A disconnected port is not a user cancellation. The runner still bounds
      // the watcher by the turn and the form timeout.
      const reply = local && await Promise.race([watcher, local]);
      return reply ?? await watcher;
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      controller.abort();
    }
  }

  pendingForms(self: string, threadId: string) {
    return this.callerAnswerBlocked(self, this.watchesForInput(self, threadId)) ? [] : this.pairedForms(self, threadId).map(f => ({ ...f, canAllow: true }));
  }

  /** The forms no rule keeps `sender` from: for get_thread from a paired desktop, which drops those its caller can't answer (see pendingForms). */
  pairedForms(sender: string, threadId: string) {
    return [...this.pending.values()].flatMap(p => p.form && p.request.threadId === threadId && !this.answerTargetBlocked(sender, p)
      ? [{ approvalId: p.request.id, form: p.form }] : []);
  }

  /** Pending Codex MCP form requests by thread: for paired watchers' needs-input news (see Desktops.pairedWatchNews). */
  pendingFormIds(): Record<string, string[]> {
    const forms: Record<string, string[]> = {};
    for (const { form, request } of this.pending.values()) {
      if (form && !this.host.isLocalOnly(request.threadId)) (forms[request.threadId] ??= []).push(request.id);
    }
    return forms;
  }

  /** What waits for the user, without server forms and withheld threads' requests. */
  list(): ApprovalRequest[] {
    return [...this.pending.values()].filter(a => !a.form).map((a) => a.request).filter((r) => !this.host.isLocalOnly(r.threadId));
  }

  /** The pending request, withheld threads' and forms included. */
  get(id: string): ApprovalRequest | undefined {
    return this.pending.get(id)?.request;
  }

  /** The assistant settings change a pending request proposes. */
  assistantProposal(id: string): AssistantProposal | undefined {
    return this.pending.get(id)?.assistantProposal;
  }

  /** Whether any assistant settings proposal waits for the user. */
  hasAssistantProposal(): boolean {
    return [...this.pending.values()].some(a => a.assistantProposal);
  }

  /** Declines the thread's assistant settings and worker role proposals, once its turn ends. */
  endProposals(threadId: string): void {
    for (const [id, { request }] of this.pending) {
      if (request.threadId === threadId && (request.roleProposal || request.assistantProposal)) this.settle(id, false, "Turn ended.", false);
    }
  }

  request(
    threadId: string,
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    reason: string | undefined,
    signal: AbortSignal,
    agentId?: string,
    safetyCheck: SafetyCheck | null = null,
    userOnly: UserOnly = false,
    roleProposal?: ApprovalRequest["roleProposal"],
    assistantProposal?: AssistantProposal,
    classified: Classified = false,
  ): Promise<ApprovalDecision> {
    // A late approval can open and close while Git is running. Even an
    // allowed call means the worker still has work after its answer.
    this.host.stillWorking(threadId);
    const bypassed = !!safetyCheck && !userOnly && this.host.thread(threadId).permissionMode === "bypassPermissions";
    if (bypassed || this.checkWhileAsleep(threadId, toolName, safetyCheck, userOnly, classified)) {
      const policy = this.host.bypassAsks();
      if (policy === "approve" || policy === "reject") {
        const allowed = policy === "approve";
        this.host.appendEvent(threadId, { kind: "auto-answered", toolUseId, allowed });
        if (allowed) return Promise.resolve({ allow: true, input });
        // @prompt Automatic denial
        const when = bypassed ? "in bypass permissions mode" : "while the user is away";
        const message = safetyCheck === "sandbox"
          ? `Denied by Nimis: its settings reject sandbox requests ${when}. Don't retry it; tell the user what you needed it for.`
          : `Denied by Nimis: its settings reject the calls Claude Code's safety checks ask about ${when}. Don't retry it; tell the user what you needed it for.`;
        // @endprompt
        return Promise.resolve({ allow: false, bypassDenied: true, message });
      }
    }
    const request: ApprovalRequest = { ...(assistantProposal && { assistantProposal: true }), ...(roleProposal && { roleProposal }), id: randomUUID(), threadId, toolUseId, toolName, input, reason, ...(agentId ? { agentId } : {}), requestedAt: Date.now() };
    const unattended = this.whileAsleep({ request, safetyCheck, userOnly, classified });
    if (unattended) return Promise.resolve(unattended);
    return new Promise((resolve) => {
      // Only the first of several approvals at once starts the thread needing the user.
      const alreadyWaiting = this.waiting(threadId);
      this.pending.set(request.id, { request, resolve, safetyCheck, userOnly, classified, assistantProposal });
      signal.addEventListener("abort", () => {
        try {
          this.settle(request.id, false, "Cancelled.", false);
        } catch (err) {
          // Thrown from here, a failed save would end the whole backend.
          console.error(`[nimis] Couldn't record a cancelled approval: ${err instanceof Error ? err.message : String(err)}`);
          resolve({ allow: false, message: "Cancelled." });
        }
      }, { once: true });
      this.host.update(threadId, { status: "awaiting-approval", ...(!alreadyWaiting && { activityAt: Date.now() }) });
      this.host.emit({ type: "approval-requested", request });
      if (!alreadyWaiting && this.store.getThread(threadId)?.snoozedUntil === null) this.host.attention().route(threadId, "approval");
      // The one before it may be waiting for quiet hours to end, which this one may not.
      if (alreadyWaiting) this.host.attention().releaseQuiet();
      // Each one, since a watcher can answer each (see answerForThread).
      const question = questionsIn(toolName, input)?.[0];
      this.host.tellWatchers(threadId, question ? { kind: "question", approvalId: request.id, question: question.question } : { kind: "approval", approvalId: request.id, toolName, input });
    });
  }

  /**
   * Answers a request for the user in sleep mode, or returns undefined for one that waits for them: a question
   * goes to the dashboard, and an ordinary approval in Auto is allowed, as bypass mode would. What only the user
   * should allow (see userOnlyReason), what Claude's own Auto check left to a person and anything in Plan mode
   * wait, except a wake-up alarm, which must get through. With `leaveOrdinary`, ordinary approvals wait too.
   */
  private whileAsleep(asked: Asked, leaveOrdinary = false): ApprovalDecision | undefined {
    const { request } = asked;
    const { threadId, toolName, input, toolUseId } = request;
    if (!this.host.asleep()) return undefined;
    if (toolName === QUESTION_TOOL) {
      const message = !this.host.isLocalOnly(threadId) ? this.host.questionWhileAsleep(request) : null;
      return message === null ? undefined : { allow: false, message, later: true };
    }
    if (toolName === WAKE_TOOL) {
      if (this.userOnlyReason(asked) && !this.alarmAnyway(asked)) return undefined;
    } else if (leaveOrdinary || asked.classified || this.userOnlyReason(asked) || !this.answersFor(threadId)) return undefined;
    this.host.appendEvent(threadId, { kind: "auto-answered", toolUseId, allowed: true, asleep: true });
    return { allow: true, input };
  }

  /**
   * Whether the bypassAsks setting answers this call's safety or sandbox check in Auto, as it does in bypass mode,
   * because sleep mode is on. Not where a rule, limit or tool of the user's, or Claude's own Auto check, keeps the
   * call for them too. Codex leaves every request in Auto to them, so for its sandbox requests that alone doesn't count.
   */
  private checkWhileAsleep(threadId: string, toolName: string, safetyCheck: SafetyCheck | null, userOnly: UserOnly, classified: Classified): boolean {
    if (!safetyCheck || classified || !this.host.asleep()) return false;
    return (!userOnly || (userOnly === true && safetyCheck === "sandbox" && this.host.thread(threadId).provider === "codex"))
      && !isScheduleMutation(toolName) && toolName !== RELAUNCH_TOOL && this.answersFor(threadId);
  }

  /** Whether sleep mode answers approvals in this thread at all. */
  private answersFor(threadId: string): boolean {
    return this.host.thread(threadId).permissionMode === "auto" && !this.host.ledElsewhere(threadId) && !this.leftWaiting().includes(threadId);
  }

  /**
   * Whether an alarm reserved for the user has no rule, limit or safety check of theirs behind it: Codex leaves
   * every Plan request to them, and Claude what its own Auto check blocked or couldn't look at.
   */
  private alarmAnyway({ request, safetyCheck, userOnly, classified }: Asked): boolean {
    return !safetyCheck && userOnly === true && (classified === "only" || this.host.thread(request.threadId).provider === "codex");
  }

  /**
   * The user goes to sleep: moves the questions already waiting to the dashboard and lets alarms ring. The other
   * approvals they left waiting stay theirs, also if a restart has the thread ask again.
   */
  fellAsleep(): void {
    const left = new Set<string>();
    for (const pending of [...this.pending.values()]) {
      if (pending.form) continue;
      const { id, threadId } = pending.request;
      const decision = this.whileAsleep(pending, true);
      if (!decision) left.add(threadId);
      else if (decision.allow) this.settle(id, true, undefined, false);
      else this.putOff(id, decision.message);
    }
    this.bedtime = { asked: new Set(this.pending.keys()), answered: new Set() };
    this.store.setSetting(LEFT_WAITING_KEY, [...left]);
  }

  /**
   * Those of LEFT_WAITING_KEY whose approvals the user hasn't dealt with: answered one themselves, with none of the
   * others still open. After a restart nothing says which those were, so what's left then stays theirs until sleep
   * mode ends.
   */
  private leftWaiting(): string[] {
    const open = new Set([...this.pending.values()].flatMap(({ request }) => (this.bedtime.asked.has(request.id) ? [request.threadId] : [])));
    return (this.store.getValue<string[]>(LEFT_WAITING_KEY) ?? []).filter((id) => open.has(id) || !this.bedtime.answered.has(id));
  }

  resolve(id: string, allow: boolean, message?: string): void {
    const pending = this.pending.get(id);
    if (pending?.form) throw new Error("Answer in the server form.");
    if (pending?.assistantProposal) throw new Error("Review or cancel assistant settings from its proposal.");
    if (allow && pending?.request.roleProposal) throw new Error("Review the role before applying it.");
    // Allowing a question without its answers would run it with none; it's answered with answerQuestion.
    if (allow && pending && questionsIn(pending.request.toolName, pending.request.input)) throw new Error("Answer this question rather than allowing it.");
    this.settle(id, allow, typeof message === "string" ? message : undefined, true);
  }

  /**
   * Answers a pending approval or question of `threadId`'s for the agent of `fromThread`, which must
   * watch it for "needs-input" (see Watching.watchThread): allows or denies the call, or answers its questions
   * (`answers`) or dismisses them. Its own permission mode already decided whether it could make the
   * call that asks this, which names `threadId` so that decision can see whose it is. It can deny, but
   * not allow, what only the user should (see userOnlyReason).
   *
   * `paired`: `fromThread` is on a paired desktop, which checks its own side (see
   * callerAnswerBlocked) and keeps its watch there. Its refusal, if any, comes after this
   * Mac's own checks, so the same error shows as for a local caller.
   */
  answerForThread(fromThread: string, threadId: string, approvalId: string, decision: { allow: boolean; message?: string; answers?: QuestionAnswers },
    userRequested = false, paired?: { callerBlocked?: string; permissionMode: PermissionMode; lengthError?: string }, circle = false): ApprovalRequest {
    const pending = this.pending.get(approvalId);
    if (!pending || pending.request.threadId !== threadId) throw new Error("That thread has no approval or question with that id waiting. It may have been answered or cancelled already; get_thread shows what's waiting.");
    const { request } = pending;
    // On the user's request, set up the needs-input watch answering requires once every other check passes.
    // An existing watch keeps its own events and options.
    let watch: ThreadWatch | undefined, watching = false, callerBlocked: string | null;
    if (paired) callerBlocked = paired.callerBlocked ?? null;
    else {
      watch = this.store.watching(fromThread).find((w) => w.threadId === threadId);
      watching = userRequested && !watch?.events.includes("needs-input");
      callerBlocked = this.callerAnswerBlocked(fromThread, watching || this.watchesForInput(fromThread, threadId));
    }
    const blocked = this.answerTargetBlocked(fromThread, pending) ?? callerBlocked;
    if (blocked) throw new Error(blocked);
    const questions = questionsIn(request.toolName, request.input);
    if (decision.allow && questions && decision.answers === undefined) throw new Error("Answer this question with answer_question rather than allowing it.");
    const userOnly = decision.allow && this.userOnlyBlocked(paired?.permissionMode ?? this.host.thread(fromThread).permissionMode, pending, userRequested);
    if (userOnly) throw new Error(userOnly);
    if (paired?.lengthError) throw new Error(paired.lengthError);
    // A provider otherwise renders a watcher's response exactly like the user's.
    if (pending.form && decision.allow && !formAnswers(pending.form, decision.answers)) {
      throw new Error("Invalid or sensitive MCP form response. Check the fields in get_thread.");
    }
    const answered = decision.answers !== undefined && !pending.form ? checkAnswers(request.input, decision.answers) : undefined;
    if (circle) throw new Error(WATCH_CIRCLE);
    if (watching) this.host.watchForInput(fromThread, threadId, watch);
    const updatedInput = pending.form ? { answers: decision.answers } : answered && { ...request.input, answers: Object.fromEntries(
      // @prompt Answers and denials from a watcher
      Object.entries(answered).map(([key, value]) => [key, `${WATCHER_ANSWER}${fromThread}: ${value}`]),
    ) };
    const message = decision.allow ? undefined : questions ? DISMISSED_BY_THREAD : `${WATCHER_DENIAL}${fromThread})${decision.message?.trim() ? `: ${decision.message.trim()}` : "."}`;
      // @endprompt
    this.settle(approvalId, decision.allow, message, fromThread, updatedInput);
    return request;
  }

  async answerLocal(from: string, id: string, approvalId: string, decision: Parameters<Approvals["answerForThread"]>[3],
    userRequested?: boolean, signal?: AbortSignal) {
    const pending = this.pending.get(approvalId);
    const check = userRequested && pending?.request.threadId === id && !this.answerTargetBlocked(from, pending)
      && !this.callerAnswerBlocked(from, true) && this.host.checkWatchPaths(from, id);
    const circle = check ? await check : false;
    signal?.throwIfAborted();
    return this.answerForThread(from, id, approvalId, decision, userRequested, undefined, circle);
  }

  /**
   * Why `fromThread` can't allow this pending approval, or answer its questions, through
   * answerForThread, or null if it can. The same checks answerForThread enforces, for get_thread.
   */
  allowBlocked(fromThread: string, approvalId: string): string | null {
    const pending = this.pending.get(approvalId);
    if (!pending) return "It's no longer waiting.";
    return this.answerTargetBlocked(fromThread, pending) ?? this.callerAnswerBlocked(fromThread, this.watchesForInput(fromThread, pending.request.threadId))
      ?? this.userOnlyBlocked(this.host.thread(fromThread).permissionMode, pending);
  }

  /**
   * For get_thread from a paired desktop, which adds its caller's side in between (see
   * allowBlocked): why its `sender` can't answer this request, as what blocks any watcher and
   * what only the user may allow.
   */
  answerReasons(approvalId: string, sender: string, permissionMode: PermissionMode): { blocked?: string; userOnly?: string } {
    const pending = this.pending.get(approvalId);
    if (!pending) return { blocked: "It's no longer waiting." };
    const blocked = this.answerTargetBlocked(sender, pending);
    const userOnly = this.userOnlyBlocked(permissionMode, pending);
    return { ...(blocked && { blocked }), ...(userOnly && { userOnly }) };
  }

  /** Why no thread, `fromThread` included, can answer this request, or null. */
  private answerTargetBlocked(fromThread: string, { request }: PendingApproval): string | null {
    if (request.assistantProposal) return "Only the user can decide this proposal, in Nimis on the computer running it or from a paired phone.";
    if (request.threadId === fromThread) return "A thread can't answer its own approvals or questions.";
    if (this.host.thread(request.threadId).assistant) return "Only the user can answer the assistant's approvals and questions.";
    return null;
  }

  /** Whether `fromThread`'s active watches include `threadId` for needs-input. */
  private watchesForInput(fromThread: string, threadId: string) {
    return !!this.store.watching(fromThread, true).find((w) => w.threadId === threadId)?.events.includes("needs-input");
  }

  /**
   * Why `fromThread` itself can't answer, or null: the caller's side, for a target here or on a
   * paired desktop. `watching`: it watches the target for needs-input, or the user asked.
   */
  callerAnswerBlocked(fromThread: string, watching: boolean): string | null {
    if (this.host.thread(fromThread).settledAt !== null) return "Your thread is settled, which pauses its watches; it can answer approvals and questions again once reopened.";
    if (!watching) {
      return 'Only a thread watching that thread for "needs-input" can answer its approvals and questions. If the user asked you to answer it, pass userRequested, which adds needs-input to your watch; otherwise watch it for needs-input first (watch_thread).';
    }
    return null;
  }

  /** Why a watching thread can't allow this one, or null if it can. `userRequested` lifts only the user's own ask rules and hooks. */
  private userOnlyBlocked(callerMode: PermissionMode, pending: PendingApproval, userRequested = false): string | null {
    const { request, userOnly, safetyCheck } = pending;
    const reserved = isScheduleMutation(request.toolName) || request.toolName === RELAUNCH_TOOL;
    if (!reserved && ((safetyCheck && !userOnly) || userOnly === "classifier")
      && this.host.thread(request.threadId).permissionMode === "bypassPermissions") {
      return callerMode === "bypassPermissions"
        ? null : "This check requires a watcher with bypass permissions.";
    }
    const why = this.userOnlyReason(pending);
    if (!why) return null;
    // Only the user's own ask rules and hooks, never a schedule change or relaunch one of them also caught.
    const own = !reserved && userOnly === "rule" && !safetyCheck;
    if (own && userRequested) return null;
    // @prompt User-only approval refusal
    return `Only the user can allow this: ${why}. ${own ? "If the user asked you to allow it, pass userRequested; otherwise deny" : "Deny"} it, or leave it for the user, who can allow it in Nimis or from a paired phone.`;
    // @endprompt
  }

  /** Remaining restrictions after checking the watcher’s bypass authority. */
  private userOnlyReason({ request, safetyCheck, userOnly }: Asked): string | null {
    // @prompt User-only approval reasons
    if (safetyCheck === "sandbox") return "it goes beyond the thread's sandbox";
    if (userOnly === "classifier") return "a linked account classifier asked outside bypass mode";
    if (safetyCheck === "wide-removal") return "it removes the filesystem root, the home folder or another top-level path";
    if (safetyCheck) return "it's one of Claude Code's safety checks, which the user decides";
    if (isScheduleMutation(request.toolName)) return "changing a schedule can commit future usage or remove planned work";
    if (request.toolName === RELAUNCH_TOOL) return "relaunching Nimis stops every thread and runs other code";
    if (userOnly === "rule") return "the user's own ask rules or hooks ask them about it";
    if (userOnly) return "it goes beyond the thread's sandbox, the user's or their organization's settings ask them about it, or it needs them in person";
    // @endprompt
    return null;
  }

  /** Answers a pending AskUserQuestion call: Claude Code runs it with the answers added to its input. */
  answerQuestion(id: string, answers: QuestionAnswers): void {
    const pending = this.pending.get(id);
    if (pending?.form) throw new Error("Answer in the server form.");
    if (!pending) throw new Error("This question was already answered or cancelled.");
    const questions = questionsIn(pending.request.toolName, pending.request.input);
    if (!questions) throw new Error("This approval isn't a question.");
    const checked = checkAnswers(pending.request.input, answers);
    // Only this entry point is a direct user answer. Watchers go straight to settle.
    if (!pending.request.agentId && this.host.inTurn(pending.request.threadId)) {
      this.host.appendEvent(pending.request.threadId, {
        kind: "user-answer", uuid: id, choices: questions.map(({ question }) => ({ question, answer: checked[question] })),
      });
      // What follows is theirs, even in a turn that reports work updates led to.
      this.host.userAnswered(pending.request.threadId);
    }
    this.settle(id, true, undefined, true, { ...pending.request.input, answers: checked });
  }

  /** Ends a question that the user will answer later, with what its agent is told. */
  putOff(id: string, message: string): void {
    this.settle(id, false, message, false, undefined, true);
  }

  /**
   * Ends a request without checking who may answer or how: resolve, answerQuestion and answerForThread do that.
   * `by` is true when the user answered, a thread's id when that thread's agent did (see
   * answerForThread), and false when nimis declines on its own (session ended or cancelled), which
   * isn't a denial.
   */
  settle(id: string, allow: boolean, message: string | undefined, by: boolean | string, updatedInput?: Record<string, unknown>, later?: true): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.assistantProposal?.release();
    const { threadId, input, toolUseId } = pending.request;
    // A blocked watcher may still be waiting to hear about this request.
    this.host.forgetNews(threadId, id);
    if (pending.form) {
      pending.resolve(allow ? { allow: true, input: updatedInput! } : { allow: false, message: "Dismissed." });
      return;
    }
    if (by === true && this.bedtime.asked.has(id)) {
      this.bedtime.answered.add(threadId);
      const left = this.leftWaiting();
      if (this.store.getValue<string[]>(LEFT_WAITING_KEY)?.includes(threadId) && !left.includes(threadId)) this.store.setSetting(LEFT_WAITING_KEY, left);
    }
    if (typeof by === "string") this.host.appendEvent(threadId, { kind: "auto-answered", toolUseId, allowed: allow, byThread: by });
    else if (!allow && by) this.host.appendEvent(threadId, { kind: "denied", toolUseId });
    // Only text entered by the user can be sent as a user message to Codex.
    const userReason = by === true && !allow ? message?.trim() : undefined;
    pending.resolve(allow ? { allow: true, input: updatedInput ?? input } : {
      allow: false,
      // @prompt User denial
      message: message || "The user denied this tool call.",
      // @endprompt
      ...(userReason && { userReason }),
      ...(later && { later }),
    });
    this.host.emit({ type: "approval-resolved", id, threadId, answered: by !== false });
    // Keep a deferred decision attached to a still pending request in this thread.
    if (this.waiting(threadId)) this.host.attention().nextDecision(threadId, id);
    // A background sub-agent can ask after the turn that started it has ended; then nothing is running.
    if (!this.waiting(threadId) && this.store.getThread(threadId)?.status === "awaiting-approval") {
      const thread = this.store.getThread(threadId);
      const status = this.host.inTurn(threadId) ? "running" : thread?.error ? "error" : "idle";
      this.host.update(threadId, { status });
      if (status === "idle") {
        // Cancelled approvals can also be part of session teardown. Let that finish
        // before checking whether the same session can take another turn.
        if (by) this.host.drainQueue(threadId);
        else queueMicrotask(() => {
          if (this.host.hasSession(threadId)) this.host.drainQueue(threadId);
        });
      } else if (status === "error") this.host.pauseFailed(threadId);
    }
  }

  /** Whether the thread waits for an approval or answer, not counting server forms. */
  waiting(threadId: string): boolean {
    return [...this.pending.values()].some((a) => !a.form && a.request.threadId === threadId);
  }

  /** The thread's session ended: nothing can use an answer any more. */
  clear(threadId: string): void {
    for (const [id, a] of this.pending) {
      if (a.request.threadId === threadId) this.settle(id, false, "Session ended.", false);
    }
  }
}
