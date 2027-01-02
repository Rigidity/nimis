// An agent on a paired desktop reaching one of this Mac's threads through Nimis's tools
// (get_thread, send_message, interrupt_thread, answer_approval, answer_question, settle_thread,
// unsettle_thread, snooze_thread, unsnooze_thread, rename_thread, the queue tools in mcpQueue.ts and
// the inspection tools in mcpInspection.ts). Linked desktops act as one device for permissions:
// the sender's Mac checks its own thread (see Backend.checkPairedSender), and this Mac checks the
// target exactly as for a local sender. A thread hidden from other computers is unreachable (see desktopView.ts).

import { z } from "zod";
import { isOrdinary } from "@shared/privacy";
import { isBusy, PERMISSION_VALUES, upgradePermissionMode, type Thread } from "@shared/types";
import { withSenderNote } from "@shared/threadRefs";
import { PAIRED_TEXT_MAX } from "@shared/desktop";
import { applyThreadChange, threadChange } from "./mcpManagement";
import { changeQuery, type ChangeQuery } from "./mcpChanges";
import { addProject, receiveSchedule, answerResult, pairedDestination, pairedThreadDetails, rename, settleOther, startWorker, unsettle, workerShape, type WorkerArgs } from "./mcp";
import { snoozeTiming } from "./snoozeTiming";
import { inspect, PAIRED_INSPECTIONS, THREAD_UNAVAILABLE } from "./mcpInspection";
import type { Backend } from "./backend";

/** The PR news a watch of a paired thread hears from the owning Mac. */
export const PR_EVENTS = ["pr", "pr-ci", "pr-review"] as const;
export type PrEvent = (typeof PR_EVENTS)[number];
export function isPrEvent(event: string): event is PrEvent {
  return (PR_EVENTS as readonly string[]).includes(event);
}
/** How much PR news the owning Mac keeps for each other Mac until it's fetched. */
export const PR_NEWS_MAX = 200;

const id = z.string().min(1).max(128);
const text = z.string().max(PAIRED_TEXT_MAX);
const sender = z.strictObject({
  thread: z.string().uuid(),
  permissionMode: z.preprocess(upgradePermissionMode, z.enum(PERMISSION_VALUES)),
});
const schedule = z.strictObject({ kind: z.literal("schedule"), tool: id, args: z.record(z.string(), z.unknown()),
  inbound: z.boolean().optional(), followUpError: z.string().optional(), sender });
export type ScheduleCall = Omit<z.infer<typeof schedule>, "sender">;
export const SCHEDULE_FEATURE = "agent-schedules/1";
const projectSource = z.union([z.strictObject({ path: text.min(1) }), z.strictObject({ repo: text.min(1), cloneTo: text.optional() })]);
const addProjectRequest = z.strictObject({ kind: z.literal("addProject"), source: projectSource, sender, userRequested: z.literal(true) });
const agentRequest = z.discriminatedUnion("kind", [
  schedule,
  addProjectRequest,
  z.strictObject({ kind: z.literal("read"), id, sender, compact: z.boolean().optional(), inputs: z.boolean().optional(), paths: z.boolean().optional(), reasons: z.boolean().optional(),
    cursors: z.boolean().optional(), reviewTurn: id.optional() }),
  z.strictObject({ kind: z.literal("confirm"), id, sender, token: id, turn: id, userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("finish"), id, sender, token: id, report: z.number().int().positive() }),
  // The inspection checks its own arguments, as for a local caller.
  z.strictObject({ kind: z.literal("inspect"), id, sender, tool: z.enum(PAIRED_INSPECTIONS), args: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    kind: z.literal("send"), id, sender,
    text: z.string().trim().min(1).max(PAIRED_TEXT_MAX),
    delivery: z.enum(["steer", "idleOnly"]).optional(), correction: z.literal(true).optional(),
    userRequested: z.boolean().optional(), overrideUsageStop: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("changes"), id, sender, ...changeQuery.shape }),
  z.strictObject({ kind: z.literal("manage"), id, sender, change: threadChange, userRequested: z.boolean() }),
  z.strictObject({ kind: z.literal("interrupt"), id, sender, turnOnly: z.literal(true).optional() }),
  z.strictObject({
    kind: z.literal("answer"), id, sender,
    // Bounded by the whole request: any id gets the same answer as on the sender's Mac.
    approvalId: z.string(),
    allow: z.boolean(),
    message: z.string().max(PAIRED_TEXT_MAX).optional(),
    answers: z.record(z.string().max(PAIRED_TEXT_MAX), z.string().max(PAIRED_TEXT_MAX)).optional(),
    userRequested: z.boolean().optional(),
    lengthError: z.enum(["each", "total"]).optional(),
    circle: z.literal(true).optional(),
    callerBlocked: z.string().min(1).max(2000).optional(),
  }),
  z.strictObject({ kind: z.literal("settle"), id, sender, userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("unsettle"), id, sender }),
  z.strictObject({ kind: z.literal("rename"), id, sender, title: z.string().max(PAIRED_TEXT_MAX) }),
  // This Mac checks the timing as for a local caller.
  z.strictObject({ kind: z.literal("snooze"), id, sender, ...snoozeTiming, userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("unsnooze"), id, sender, userRequested: z.boolean().optional() }),
  // As the queue tools take them (see mcpQueue.ts).
  z.strictObject({ kind: z.literal("resumeQueue"), id, sender, revision: id, userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("editQueued"), id, sender, revision: id, messageId: id,
    text: z.string().trim().min(1).max(PAIRED_TEXT_MAX), userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("removeQueued"), id, sender, revision: id, messageId: id, userRequested: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("moveQueued"), id, sender, revision: id, messageId: id, neighborId: id, userRequested: z.boolean().optional() }),
  // Another thread's task, so only at the user's request, as stop_task takes it.
  z.strictObject({ kind: z.literal("stopTask"), id, sender, taskId: id, toolUseId: id }),
  // create_thread's own arguments, bounded as the caller's Mac checks them.
  z.strictObject({ kind: z.literal("create"), project: text, sender, args: z.strictObject(workerShape).extend({
    prompt: text, title: text.optional(), model: text.optional(), reason: text.optional(), roleId: text.optional(),
    links: z.array(z.strictObject({ ...workerShape.links.unwrap().element.shape, target: text })).optional(),
  }) }),
]);
type PairedInspection = (typeof PAIRED_INSPECTIONS)[number];
/** A request as the sender's Mac builds it, before adding the target and sender. */
export type AgentCall =
  | { kind: "read"; compact?: boolean; inputs?: boolean; paths?: boolean; reasons?: boolean; cursors?: boolean; reviewTurn?: string }
  | { kind: "confirm"; token: string; turn: string; userRequested?: boolean }
  | { kind: "finish"; token: string; report: number }
  | { kind: "inspect"; tool: PairedInspection; args: Record<string, unknown> }
  | { kind: "send"; text: string; delivery?: "steer" | "idleOnly"; correction?: true; userRequested?: boolean; overrideUsageStop?: boolean }
  | ({ kind: "changes" } & ChangeQuery)
  | { kind: "manage"; change: z.infer<typeof threadChange>; userRequested: boolean }
  | { kind: "interrupt"; turnOnly?: true }
  | { kind: "answer"; approvalId: string; allow: boolean; message?: string; answers?: Record<string, string>; userRequested?: boolean; callerBlocked?: string; lengthError?: "each" | "total"; circle?: true }
  | OrganizeCall
  | QueueCall;
/** settle_thread, unsettle_thread, rename_thread, snooze_thread and unsnooze_thread. */
export type OrganizeCall =
  | { kind: "settle"; userRequested?: boolean }
  | { kind: "unsettle" }
  | { kind: "rename"; title: string }
  | { kind: "snooze"; minutes?: number; until?: number; userRequested?: boolean }
  | { kind: "unsnooze"; userRequested?: boolean };
/** resume_queue, edit_queued, remove_queued, move_queued and stop_task. */
export type QueueCall = ({ revision: string; userRequested?: boolean } & (
  | { kind: "resumeQueue" }
  | { kind: "editQueued"; messageId: string; text: string }
  | { kind: "removeQueued"; messageId: string }
  | { kind: "moveQueued"; messageId: string; neighborId: string }))
  | { kind: "stopTask"; taskId: string; toolUseId: string };

/** `project` names one there as list_threads shows it, or is @no-project. */
export type CreateCall = { kind: "create"; project: string; args: WorkerArgs };

/** add_project: a folder on that desktop, or a GitHub repository it clones. */
export type AddProjectCall = Omit<z.infer<typeof addProjectRequest>, "sender">;

export const LEAD_FEATURE = "agent-lead/1";
export const TURN_ONLY_FEATURE = "stop-turn/1";
/** send_message's steer to an assistant, or `correction` for one its sender couldn't steer. Earlier owners refuse both. */
export const STEER_ASSISTANT_FEATURE = "steer-assistant/1";
export const AGENT_FEATURE = "agents/1";
/** Watch paths on reads and refusal markers on answers. */
export const WATCH_PATHS_FEATURE = "agent-watch-paths/1";
/** Answering approvals and questions (answer_approval, answer_question). */
export const ANSWER_FEATURE = "agent-answers/1";
export const ANSWER_LENGTH_ERRORS = {
  each: "Answers to a paired desktop are limited to 32,000 characters each.",
  total: "Those answers are too long together to send to a paired desktop.",
};
/**
 * The inspection tools (get_events, search_thread, read_message, get_queue, list_tasks). get_changes and get_diff
 * have their own `changes` request.
 * Owners refuse arguments they don't know, so bump it when a tool or argument is added, removed or changed.
 */
export const INSPECT_FEATURE = "agent-inspect/1";
/**
 * settle_thread, unsettle_thread, rename_thread, snooze_thread and unsnooze_thread. Owners refuse
 * fields they don't know, so bump it when a kind or argument is added, removed or changed.
 */
export const ORGANIZE_FEATURE = "agent-organize/1";
/**
 * resume_queue, edit_queued, remove_queued and move_queued. Owners refuse fields they don't know,
 * so bump it when a kind or argument is added, removed or changed.
 */
export const QUEUE_FEATURE = "agent-queue/1";
/** PR news on watches (pr, pr-ci, pr-review and verbosePr in watch_thread). */
export const PR_FEATURE = "agent-pr/1";
/** create_thread on another desktop. Owners refuse arguments they don't know, so bump it when one is added, removed or changed. */
export const CREATE_FEATURE = "agent-create/1";
/** add_project on another desktop. Owners refuse arguments they don't know, so bump it when one is added, removed or changed. */
export const PROJECT_FEATURE = "agent-projects/1";
/** manage_thread without userRequested, or with a model and effort together. Earlier owners refuse both. */
export const WORKER_MODEL_FEATURE = "agent-worker-model/1";
/** manage_thread's provider change. Earlier owners refuse it. */
export const PROVIDER_FEATURE = "agent-provider/1";
/** Can show a rolled-back thread's timeline. Rolling back itself is only for the thread's own desktop. */
export const ROLLBACK_FEATURE = "rollback-events/1";
/** Can show an imported session's history. Importing itself is only for projects on this desktop. */
export const IMPORT_FEATURE = "import-events/1";
/** Agent requests that change nothing, so a lost reply can be retried and replayed. */
export const READ_KINDS: readonly string[] = Object.freeze(["read", "changes", "inspect"]);
/** The tool that shows whether a change whose reply was lost landed, where get_thread doesn't. */
export const OUTCOME_CHECKS: Readonly<Record<string, string>> = Object.freeze({
  schedule: "list_schedules", resumeQueue: "get_queue", editQueued: "get_queue", removeQueued: "get_queue", moveQueued: "get_queue", stopTask: "list_tasks", create: "list_threads (a thread that started isn't watched yet)",
});

/** How long a paired rename waits for a new name, well within a paired request's 15 seconds. */
export const NAMING_WAIT_MS = 10_000;

/** What a paired watcher needs to tell a turn on watch news from others (see Desktops.pairedWatchNews). */
export type WatchInputs = { routine?: string; latest?: number; onWatchNews: boolean };
/**
 * `stamp`: an answered thread's needs-input news, for senders on earlier versions. `asked`: the requests
 * it had pending when answered, which a needs-input watch the answer sets up treats as old news.
 */
export type AgentReply = { schedules?: unknown; thread?: any; result?: unknown; stopped?: boolean; inputs?: WatchInputs; exits?: string[]; stamp?: string; asked?: string[]; repo?: string | null };

/**
 * Whether a paired watcher hears that a turn ended. Not when watch news started it and nothing
 * else gave the thread input since the last report: watches between desktops could otherwise start
 * turns on each other without end, where locally circular watches are refused.
 */
export function reportsTurn(inputs: WatchInputs | undefined, reported: number | undefined) {
  return !inputs?.onWatchNews || inputs.latest !== reported;
}

/** Paired watch news of a thread waiting on approvals or questions (see Desktops.pairedWatchNews). */
export function needsInputStamp(t: Thread) {
  return "needs-input/" + (t.activityAt ?? t.updatedAt);
}

/** The ids of a thread's pending approvals, questions and Codex MCP forms, as paired watches compare them (see Desktops.pairedWatchNews). */
export function requestIds(approvals: { id: string; threadId: string }[], forms: Record<string, string[]> | undefined, threadId: string) {
  return [...approvals.filter(a => a.threadId === threadId).map(a => a.id), ...forms?.[threadId] ?? []].sort();
}

/** The thread an agent on a paired desktop may reach here, if any. */
function reachable(b: Backend, threadId: string) {
  const thread = b.getThread(threadId);
  return thread && isOrdinary(thread) && !b.desktopView.hidden(thread.id) ? thread : undefined;
}

export async function handleAgentRequest(b: Backend, input: unknown, trust?: string, device?: string): Promise<AgentReply> {
  const a = agentRequest.parse(input);
  // The sender is on the other Mac. Never let it speak as one of this Mac's threads, which would
  // give it their queue ownership and attribution.
  if (b.ownsThread(a.sender.thread)) throw new Error("Sender unavailable.");
  if (a.kind === "schedule") {
    if (!trust) throw new Error("Missing schedule pairing.");
    const id = `paired:${trust}:${a.sender.thread}`;
    if (a.args.userRequested === true && a.sender.permissionMode === "plan") throw new Error("Plan mode cannot change user schedules.");
    return { result: await b.scheduleTools.asCreator({ id, permissionMode: a.sender.permissionMode, inbound: a.inbound, followUpError: a.followUpError },
      () => receiveSchedule(b, id, a.tool, a.args)) };
  }
  if (a.kind === "addProject") {
    // Its Mac checked the caller and its turn (see add_project in mcp.ts).
    if (a.sender.permissionMode === "plan") throw new Error("Your thread is in plan mode. The user can switch it out of plan mode.");
    return { result: await addProject(b, a.source, `paired:${device}:${a.sender.thread}`) };
  }
  if (a.kind === "create") {
    // Its Mac checked the caller and its turn (see Backend.checkPairedCreator); this one the rest, as for a local caller.
    const project = pairedDestination(b, a.project);
    // The repository, for the caller's Mac to route later work as for a thread started there.
    return { result: await startWorker(b, { ...a.sender, paired: true, device }, project, b.sharedRoles(project.id), a.args, []), repo: project.githubRepo };
  }
  const thread = reachable(b, a.id);
  const missing = a.kind === "inspect" || a.kind === "changes" ? THREAD_UNAVAILABLE : `No thread has the id "${a.id}" on that desktop.`;
  if (!thread) throw new Error(missing);
  switch (a.kind) {
    case "manage": return { result: await applyThreadChange(b, a.sender.thread, thread.id, a.change, a.userRequested, { device, permissionMode: a.sender.permissionMode }) };
    case "changes": {
      // As get_changes or get_diff runs for a local caller, with the same checks and errors.
      const { id: _, kind: __, sender: ___, ...query } = a;
      return { result: await inspect(b, query.path === undefined && query.section === undefined ? "get_changes" : "get_diff", { ...query, threadId: thread.id }) };
    }
    case "confirm":
    case "finish": {
      if (!device) throw new Error("Sender unavailable.");
      const lead = { device, permissionMode: a.sender.permissionMode };
      if (a.kind === "confirm") return { result: b.confirmWorker(a.sender.thread, a.id, a.token, a.userRequested, { ...lead, turn: a.turn }) };
      await b.finishPairedReview(a.sender.thread, a.id, lead, a.token, a.report);
      return {};
    }
    case "read": {
      const completionToken = device && a.reviewTurn && !a.compact ? await b.reviewForTool(a.sender.thread, a.id, { device, permissionMode: a.sender.permissionMode, turn: a.reviewTurn }) : undefined;
      // It may have changed, or been hidden from that desktop, meanwhile.
      const now = reachable(b, a.id);
      if (!now) throw new Error(missing);
      return { thread: { ...pairedThreadDetails(b, now, a.compact, a.reasons ? a.sender : undefined, a.cursors), completionToken },
        ...(a.paths && !now.assistant && { exits: b.watchPaths(now.id).exits }),
        ...(a.inputs && !now.assistant && { inputs: b.watchInputs(now.id) }) };
    }
    case "send": {
      const text = withSenderNote(a.text, a.sender.thread);
      if (a.overrideUsageStop && !a.delivery) return { result: b.sendDespiteStop(thread.id, text, a.sender.thread, a.sender.permissionMode) };
      const result = a.delivery
        ? await b.sendAgentMessageWithDelivery(thread.id, text, a.sender.thread, a.delivery, undefined, undefined, !!a.userRequested, a.sender.permissionMode)
        : b.sendAgentMessage(thread.id, text, a.sender.thread, { correction: a.correction });
      return { result: result ?? "Sent." };
    }
    case "interrupt": {
      if (!isBusy(thread.status)) return { result: b.interruptIdle(thread.id, !a.turnOnly), stopped: false };
      // Read before stopping it, which can take a while: a later input starts a turn of its own.
      const inputs = thread.assistant ? undefined : { ...b.watchInputs(thread.id), latest: b.inputBeforeStop(thread.id) };
      await b.interruptThread(thread.id, { fromThread: a.sender.thread, pauseQueue: !a.turnOnly });
      return { result: b.interruptResult(reachable(b, thread.id)), stopped: true, ...(inputs && { inputs }) };
    }
    case "inspect":
      return { result: await inspect(b, a.tool, { ...a.args, threadId: thread.id }) };
    case "answer": {
      // As answer_question and answer_approval build it, whatever else the request holds.
      const decision = a.answers ? { allow: true, answers: a.answers } : { allow: a.allow, message: a.message };
      // The news of the request answered, which the thread had while waiting for it.
      const stamp = needsInputStamp(thread);
      const asked = requestIds(b.pendingApprovals(), b.pendingFormIds(), thread.id);
      const lengthError = a.lengthError && ANSWER_LENGTH_ERRORS[a.lengthError];
      const request = b.answerForThread(a.sender.thread, thread.id, a.approvalId, decision, !!a.userRequested,
        { callerBlocked: a.callerBlocked, permissionMode: a.sender.permissionMode, lengthError }, a.circle);
      return { result: a.answers ? "Answered." : answerResult(request, a.allow), stamp, asked };
    }
    case "settle":
      if (thread.settledAt !== null) return { result: "Already settled." };
      return { result: await settleOther(b, thread, a.sender.thread, a.userRequested) };
    case "unsettle":
      return { result: unsettle(b, thread) };
    case "rename": {
      // Naming anew can take longer than a paired request may. Past a while it's reported as
      // started, as it would be once done; a later failure shows only on this Mac.
      const renaming = rename(b, thread, a.title);
      renaming.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const started = new Promise<string>((resolve) => { timer = setTimeout(resolve, NAMING_WAIT_MS, "Nimis will name it again."); });
      try {
        return { result: await Promise.race([renaming, started]) };
      } finally {
        clearTimeout(timer);
      }
    }
    case "snooze":
    case "unsnooze": {
      const timing = a.kind === "snooze" ? { minutes: a.minutes, until: a.until } : null;
      return { result: b.changeSnooze(a.sender.thread, thread.id, timing, !!a.userRequested, a.sender.permissionMode) };
    }
    case "resumeQueue":
      return { result: b.resumeAgentQueue(a.sender.thread, thread.id, a.revision, a.userRequested, a.sender.permissionMode) };
    case "editQueued":
    case "removeQueued":
    case "moveQueued": {
      const change = a.kind === "editQueued" ? { kind: "edit" as const, text: a.text }
        : a.kind === "removeQueued" ? { kind: "remove" as const } : { kind: "move" as const, neighborId: a.neighborId };
      return { result: b.changeAgentQueue(a.sender.thread, { threadId: thread.id, messageId: a.messageId, revision: a.revision },
        { ...change, userRequested: a.userRequested }, a.sender.permissionMode) };
    }
    case "stopTask":
      await b.stopOwnBackgroundTask(a.sender.thread, thread.id, a.taskId, a.toolUseId, undefined, true, a.sender.permissionMode);
      return { result: "Stop requested." };
  }
}
