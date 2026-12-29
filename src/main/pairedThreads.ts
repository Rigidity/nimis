import { reviewTarget } from "@shared/dashboardReview";
import { completedAssistant } from "@shared/attention";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { checkCommand, generalTasks, isBusy, NO_PROJECT, providerOfModel, type Thread, turnSource, USER_PAUSE } from "@shared/types";
import { newThreadDefaults } from "@shared/projectDefaults";
import type { DesktopDirectory, DesktopRequest, DesktopResponse, DesktopThreadPage } from "@shared/desktop";
import { type CallOutcome, pairedAccess, type PairedCall, type PairedFetch, VIEW_SETTINGS } from "@shared/pairedCalls";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { computerSettings, PairedCalls, unreadable } from "./pairedCalls";

const id = z.string().min(1);
const turn = z.number().int().positive();
const change = { id, operation: z.string().uuid(), revision: z.string() };
const text = z.string().trim().min(1).max(32000);
/** A call's name, as a string: what only turns into one, like a list of one name, would pass by the checks made for that call. */
const call = (access: unknown[]) => z.string().refine((name) => access.includes(pairedAccess(name)));
const request = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id, after: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("changes"), id, turn: turn.optional() }),
  z.strictObject({ kind: z.literal("diff"), id, section: z.enum(["committed", "uncommitted"]), path: id, untracked: z.boolean(), turn: turn.optional() }),
  z.strictObject({ kind: z.literal("dismiss"), id, approval: id, wake: id.optional() }),
  z.strictObject({ kind: z.literal("seen"), id, at: z.union([z.number(), id]), wake: id.optional() }),
  z.strictObject({ kind: z.literal("sidebar"), ...change, command: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("rename"), title: z.string().max(32000) }),
    z.strictObject({ action: z.literal("snooze"), minutes: z.number().positive() }),
    z.strictObject({ action: z.literal("autoSettle"), enabled: z.boolean() }),
    z.strictObject({ action: z.enum(["unsnooze", "settle", "unsettle", "regenerate"]) }),
  ]) }),
  z.strictObject({ kind: z.literal("fetch"), id, call: call(["view", "read"]) as z.ZodType<PairedFetch>, args: z.array(z.unknown()).max(8) }),
  z.strictObject({ kind: z.literal("call"), id, operation: z.string().uuid(), call: call(["act"]) as z.ZodType<PairedCall>, args: z.array(z.unknown()).max(8), upload: z.string().min(1).max(100).optional() }),
  z.strictObject({ kind: z.literal("outcome"), id, operation: z.string().uuid() }),
  z.strictObject({ kind: z.literal("create"), ...change, text, workspace: z.enum(["local", "worktree"]) }),
  z.strictObject({ kind: z.literal("replyReady"), ...change, text, mark: z.string().length(64) }),
  z.strictObject({ kind: z.enum(["send", "queue", "steer"]), ...change, text, plainNames: z.array(z.int().nonnegative()).max(32000).optional() }),
  z.strictObject({ kind: z.literal("resend"), ...change, uuid: id }),
  z.strictObject({ kind: z.enum(["interrupt", "stopTurn", "pause", "resume"]), ...change }),
]);
const revision = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const unavailable = "Thread unavailable on the owning computer.";
const changed = "State changed on the owning computer. Refresh and review before continuing.";
/** How long a call may take before its answer says it's still running. The asking computer stops waiting after 12 seconds (see desktopLan.ts). */
const ANSWER_WITHIN_MS = 6000;
/** How long the outcome of a finished call is kept for the computer that asked, and of how many. */
const KEEP_OUTCOME_MS = 10 * 60_000;
const KEEP_OUTCOMES = 500;

// One instance per grant and boot. Requests from an earlier instance cannot be
// replayed, even after revoking and granting the same access again.
export class PairedThreads {
  readonly grant = randomUUID();
  private used = new Set<string>();
  private readonly calls: PairedCalls;
  /** Shorter in tests. */
  answerWithin = ANSWER_WITHIN_MS;
  /** Calls from the other computer's thread pages, by operation, until they're old. */
  private outcomes = new Map<string, { id: string; at: number; now: CallOutcome; done: Promise<void> }>();

  constructor(
    private b: Backend,
    private store: Store,
    readonly control: boolean,
  ) {
    this.calls = new PairedCalls(b, store, control);
  }

  /** Starts a call, and answers with how it went, or that it's still running when it takes long. */
  private async call(a: Extract<DesktopRequest, { kind: "call" }>, recheck: () => void, questionTrust?: string): Promise<CallOutcome> {
    const now = Date.now();
    for (const [operation, { at, now: state }] of this.outcomes) {
      if (state.state !== "running" && (now - at > KEEP_OUTCOME_MS || this.outcomes.size >= KEEP_OUTCOMES)) this.outcomes.delete(operation);
    }
    const kept: { id: string; at: number; now: CallOutcome; done: Promise<void> } = { id: a.id, at: now, now: { state: "running" }, done: Promise.resolve() };
    kept.done = this.calls.run(a.id, a.call, a.upload ?? a.args, recheck, questionTrust).then(
      (value) => void (kept.now = { state: "done", value }),
      (error: unknown) => void (kept.now = { state: "failed", error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => (kept.at = Date.now()));
    this.outcomes.set(a.operation, kept);
    return this.settled(kept);
  }

  private async settled(kept: { now: CallOutcome; done: Promise<void> }): Promise<CallOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([kept.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.answerWithin)))]);
    clearTimeout(timer);
    return kept.now;
  }

  /** How a call stands. One that never arrived isn't taken afterwards, so whoever asked can safely try again. */
  private async outcome(id: string, operation: string): Promise<CallOutcome> {
    const kept = this.outcomes.get(operation);
    if (kept?.id === id) {
      const now = await this.settled(kept);
      // It may have been hidden since. That it was deleted is what deleting it answers.
      if (this.b.desktopView.hidden(id)) throw new Error(unavailable);
      return now;
    }
    if (this.used.has(operation)) throw new Error("Already attempted. Check the owning computer before sending again.");
    this.used.add(operation);
    // Kept, as this answer can get lost too.
    const now: CallOutcome = { state: "unknown" };
    this.outcomes.set(operation, { id, at: Date.now(), now, done: Promise.resolve() });
    return now;
  }

  /** What the thread's page shows besides the conversation. */
  private async page(id: string): Promise<DesktopThreadPage | undefined> {
    const b = this.b;
    const browser = this.control ? await b.getBrowser(id) : null;
    const thread = b.getThread(id);
    // Deleted meanwhile.
    if (!thread) return;
    const all = b.getSettings();
    const side = this.control ? b.sideChats.get(thread.id) : [];
    const usage = this.control ? b.getUsage()[thread.provider] : undefined;
    return {
      platform: process.platform,
      compacting: b.compactingThreads().includes(thread.id),
      tasks: b.desktopTasks(thread.id),
      totals: b.changeTotals()[thread.id] ?? null,
      sideChat: side.length ? revision(side) : null,
      browser,
      settings: this.control ? computerSettings(all) : computerSettings(all, VIEW_SETTINGS),
      usage: usage ? { [thread.provider]: usage } : {},
    };
  }

  private defaults(projects = this.b.listProjects()) {
    const s = this.b.getSettings();
    const own = projects.filter(p => p.defaults).sort((a, b) => a.id.localeCompare(b.id)).map(p => {
      const d = newThreadDefaults(s, p);
      return [p.id, { model: d.defaultModel, mode: d.defaultPermissionMode, effort: d.defaultEffort, workspace: d.workspace }] as const;
    });
    return {
      model: s.defaultModel,
      mode: s.defaultPermissionMode,
      effort: s.defaultEffort,
      ...(own.length > 0 && { projects: Object.fromEntries(own) }),
      revision: revision(
        s.defaultModel,
        s.defaultPermissionMode,
        s.defaultEffort,
        s.worktreesDir,
        s.providers,
        s.branchPrefix,
        own,
        projects.map(p => [p.id, p.path, p.setupScript] as const).sort(([a], [b]) => a.localeCompare(b)),
      ),
    };
  }

  private sidebarSettings() {
    const { autoSettleMerged, cleanUpAfterHours } = this.b.getSettings();
    // Linked Macs, including older ones, read cleanup as a switch and a delay.
    return { autoSettleMerged, cleanUpSettled: cleanUpAfterHours !== null, cleanUpSettledAfterHours: cleanUpAfterHours ?? 72 };
  }

  private rowRevision(thread: import("@shared/types").Thread, settings: ReturnType<PairedThreads["sidebarSettings"]>,
    tasks: DesktopDirectory["tasks"], approvals: DesktopDirectory["approvals"]) {
    return revision(this.grant, thread, settings, tasks[thread.id], approvals.filter(a => a.threadId === thread.id).map(a => a.id));
  }

  directory(): DesktopDirectory {
    const projects = this.b.listProjects();
    const view = this.b.desktopView;
    const threads = view.threads(this.b.pollThreads());
    const settings = this.sidebarSettings();
    const approvals = view.approvals(this.b.pendingApprovals());
    const tasks = view.byThread(this.b.liveTasks());
    return {
      grant: this.grant,
      control: this.control,
      defaults: this.defaults(projects),
      projects: [...projects, generalTasks],
      threads, approvals, tasks, forms: view.byThread(this.b.pendingFormIds()),
      sidebar: {
        settings, totals: view.byThread(this.b.changeTotals()), titling: this.b.titlingThreads().filter(id => !view.hidden(id)),
        revisions: this.control ? Object.fromEntries(threads.map(t => [t.id, this.rowRevision(t, settings, tasks, approvals)])) : undefined,
      },
    };
  }

  /** The thread as the other computer may see it, or undefined when it's hidden from there. */
  private shared(id: string) {
    const thread = this.b.desktopView.hidden(id) ? undefined : this.b.getThread(id);
    return thread && this.b.desktopView.thread(thread);
  }

  async handle(input: unknown, recheck: () => void, questionTrust?: string): Promise<DesktopResponse> {
    const { data, error } = request.safeParse(input);
    if (error) throw unreadable(error);
    const a: DesktopRequest = data;
    const b = this.b;
    const id = a.id;
    if ("operation" in a) {
      if (!this.control) throw new Error("View only on the owning computer.");
      if (a.kind === "outcome") return { outcome: await this.outcome(id, a.operation) };
      if (this.used.has(a.operation)) throw new Error("Already attempted. Check the owning computer before sending again.");
      this.used.add(a.operation);
    }
    if (a.kind === "call") return { outcome: await this.call(a, recheck, questionTrust) };
    if (a.kind === "fetch") return { value: await this.calls.run(id, a.call, a.args, recheck) };
    if (a.kind === "create") {
      const check = () => {
        recheck();
        if (this.defaults().revision !== a.revision) throw new Error(changed);
      };
      check();
      checkCommand(a.text, providerOfModel(b.newThreadDefaults(id).defaultModel), false, false);
      if (id === NO_PROJECT && a.workspace !== "local") throw new Error("Choose a project for a worktree.");
      const thread = await b.createThread({ projectId: id, prompt: a.text, workspace: a.workspace, hideFromComputers: false, fromUser: true }, undefined, [], check, undefined, { questionTrust });
      return { created: thread.id };
    }
    // This waits, so it comes first: all of what follows is of one moment, when it may have been hidden.
    const page = a.kind === "read" && this.shared(id) ? await this.page(id) : undefined;
    const thread = this.shared(id);
    if (!thread && a.kind === "read") return { missingThread: true };
    if (!thread) throw new Error(unavailable);
    if (a.kind === "sidebar") {
      recheck();
      if (a.revision !== this.rowRevision(thread, this.sidebarSettings(), b.liveTasks(), b.pendingApprovals())) throw new Error(changed);
      const command = a.command;
      const generates = command.action === "regenerate" || (command.action === "rename" && !command.title.trim() && !thread.assistant);
      if (generates && b.titlingThreads().includes(id)) throw new Error("Already naming this thread.");
      switch (command.action) {
        case "rename": await b.renameThread(id, command.title); break;
        case "regenerate": await b.regenerateTitle(id); break;
        case "snooze": b.snoozeThread(id, command.minutes); break;
        case "unsnooze": b.unsnoozeThread(id); break;
        case "settle": await b.settleThread(id); break;
        case "unsettle": b.unsettleThread(id); break;
        case "autoSettle": b.setAutoSettle(id, command.enabled); break;
      }
      return {};
    }
    if (a.kind === "changes" || a.kind === "diff") {
      const response = a.kind === "changes"
        ? a.turn ? { turn: await b.reviewList(id, turnSource(a.turn)) } : { changes: await b.getChanges(id) }
        : { diff: await (a.turn ? b.turnDiff(id, a.turn, a.path) : b.getFileDiff(id, a.section, a.path, a.untracked)) };
      // It may have been hidden meanwhile.
      if (!this.shared(id)) throw new Error(unavailable);
      return response;
    }
    // Silent replies have no inbox timestamp. Bind their acknowledgement to
    // this grant and the exact turn, even if its Routine updates have since changed.
    const replyReceipt = this.control && thread.attentionAt === null && completedAssistant(thread)
      ? revision(this.grant, id, thread.activityAt, this.store.desktopTurnBoundary(id)) : undefined;
    if (a.kind === "dismiss" || a.kind === "seen") {
      if (!this.control || a.wake !== b.desktops.alertWake(id)) throw new Error(changed);
      if (a.kind === "dismiss") b.desktops.dismiss(id, "approval:" + a.approval);
      else {
        if ((thread.attentionAt ?? replyReceipt) !== a.at) throw new Error(changed);
        b.markThreadSeen(id);
      }
      return {};
    }

    const queue = b.desktopView.queue(b.getQueue(id));
    // These come and go by themselves, which mustn't turn away what the user does meanwhile.
    const { waitingForCreator: _waiting, holdingForHandoff: _holding, ...queued } = queue;
    const approvals = b.desktopView.approvals(b.pendingApprovals()).filter((r) => r.threadId === id);
    const delivery = b.desktopDelivery(thread, queue);
    // Bind user intent to this turn and its delivery mode. Streaming tokens and
    // routine tool results shouldn't make Stop a moving target.
    const stamp = revision(
      id,
      thread.sessionId,
      thread.status,
      thread.settledAt,
      thread.snoozedUntil,
      thread.permissionMode,
      thread.activeSettings,
      thread.permissionChange,
      thread.model,
      thread.effort,
      this.store.desktopTurnBoundary(id),
      delivery,
      queued,
      approvals.map((r) => r.id),
    );
    if (a.kind === "read") {
      const events = b.desktopView.events(this.store.desktopEvents(id, a.after));
      const more = (events.at(-1)?.seq ?? a.after) < this.store.lastEventSequence(id);
      return { events, conversation: { acceptsPlainNames: true, canStopTurn: true, canPauseQueue: true, thread, approvals, replyReceipt, wake: b.desktops.alertWake(id), ...b.desktopStream(thread), delivery, queue, revision: stamp, more, turns: b.desktopView.turns(id, b.turnChanges(id)), page } };
    }
    // Holding the queue sends nothing, so it needn't be the turn the user saw. The queue it answers with shows what has gone.
    if (a.kind === "pause") return { queue: b.desktopView.queue(b.pauseForUser(id)) };
    // The user's own pause can be switched off while nothing can be sent yet, as on this computer.
    if ((!delivery && !(a.kind === "resume" && queue.paused === USER_PAUSE)) || a.revision !== stamp) throw new Error(changed);
    if ("text" in a) checkCommand(a.text, thread.provider, !!thread.sessionId, false);
    switch (a.kind) {
      case "stopTurn":
      case "interrupt":
        if (!isBusy(thread.status)) throw new Error(changed);
        await b.interruptThread(id, { pauseQueue: a.kind === "interrupt" });
        break;
      case "resume":
        if (!queue.paused) throw new Error(changed);
        b.resumeQueue(id);
        break;
      case "replyReady": {
        const { row, link, afterEdit } = b.desktops.resolveReady(this.grant, a.mark);
        if (row.threadId !== id) throw new Error(changed);
        return { sent: b.dashboardReply(id, { target: reviewTarget(id, link, afterEdit), text: a.text }) };
      }
      case "resend":
        b.resendMessage(id, a.uuid);
        break;
      case "steer":
        b.steerDesktopUser(thread, a.text, a.plainNames);
        break;
      case "queue":
      case "send": {
        if (delivery !== a.kind) throw new Error(changed);
        b.sendUserMessage(id, a.text, undefined, false, a.plainNames);
        break;
      }
    }
    return {};
  }
}
