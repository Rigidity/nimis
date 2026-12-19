// An agent on a paired desktop reaching one of this Mac's threads through Nimis's tools
// (get_thread, send_message, interrupt_thread, answer_approval, answer_question). Linked desktops act as one device for permissions:
// the sender's Mac checks its own thread (see Backend.checkPairedSender), and this Mac checks the
// target exactly as for a local sender. Private and Incognito threads stay unreachable.

import { z } from "zod";
import { isOrdinary } from "@shared/privacy";
import { isBusy, PERMISSION_VALUES, upgradePermissionMode, type Thread } from "@shared/types";
import { withSenderNote } from "@shared/threadRefs";
import { PAIRED_TEXT_MAX } from "@shared/desktop";
import { applyThreadChange, threadChange } from "./mcpManagement";
import { changeQuery, changeResult, type ChangeQuery } from "./mcpChanges";
import { answerResult, pairedThreadDetails } from "./mcp";
import type { Backend } from "./backend";

const id = z.string().min(1).max(128);
const sender = z.strictObject({
  thread: z.string().uuid(),
  permissionMode: z.preprocess(upgradePermissionMode, z.enum(PERMISSION_VALUES)),
});
const agentRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id, sender, compact: z.boolean().optional(), inputs: z.boolean().optional(), reasons: z.boolean().optional() }),
  z.strictObject({
    kind: z.literal("send"), id, sender,
    text: z.string().trim().min(1).max(PAIRED_TEXT_MAX),
    delivery: z.enum(["steer", "idleOnly"]).optional(),
    userRequested: z.boolean().optional(), overrideUsageStop: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("changes"), id, sender, ...changeQuery.shape }),
  z.strictObject({ kind: z.literal("manage"), id, sender, change: threadChange, userRequested: z.literal(true) }),
  z.strictObject({ kind: z.literal("interrupt"), id, sender }),
  z.strictObject({
    kind: z.literal("answer"), id, sender,
    // Bounded by the whole request: any id gets the same answer as on the sender's Mac.
    approvalId: z.string(),
    allow: z.boolean(),
    message: z.string().max(PAIRED_TEXT_MAX).optional(),
    answers: z.record(z.string().max(PAIRED_TEXT_MAX), z.string().max(PAIRED_TEXT_MAX)).optional(),
    userRequested: z.boolean().optional(),
    callerBlocked: z.string().min(1).max(2000).optional(),
  }),
]);
/** A request as the sender's Mac builds it, before adding the target and sender. */
export type AgentCall =
  | { kind: "read"; compact?: boolean; inputs?: boolean; reasons?: boolean }
  | { kind: "send"; text: string; delivery?: "steer" | "idleOnly"; userRequested?: boolean; overrideUsageStop?: boolean }
  | ({ kind: "changes" } & ChangeQuery)
  | { kind: "manage"; change: z.infer<typeof threadChange>; userRequested: true }
  | { kind: "interrupt" }
  | { kind: "answer"; approvalId: string; allow: boolean; message?: string; answers?: Record<string, string>; userRequested?: boolean; callerBlocked?: string };

export const AGENT_FEATURE = "agents/1";
/** Answering approvals and questions (answer_approval, answer_question). */
export const ANSWER_FEATURE = "agent-answers/1";

/** What a paired watcher needs to tell a turn on watch news from others (see Desktops.pairedWatchNews). */
export type WatchInputs = { latest?: number; onWatchNews: boolean };
/** `stamp`: an answered thread's needs-input news, which the answerer already knows about. */
export type AgentReply = { thread?: any; result?: unknown; stopped?: boolean; inputs?: WatchInputs; stamp?: string };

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

/** The thread an agent on a paired desktop may reach here, if any. */
function reachable(b: Backend, threadId: string) {
  const thread = b.getThread(threadId);
  return thread && isOrdinary(thread) && !b.isLocalOnly(thread.id) ? thread : undefined;
}

export async function handleAgentRequest(b: Backend, input: unknown): Promise<AgentReply> {
  const a = agentRequest.parse(input);
  const thread = reachable(b, a.id);
  if (!thread) throw new Error(`No thread has the id "${a.id}" on that desktop.`);
  // The sender is on the other Mac. Never let it speak as one of this Mac's threads, which would
  // give it their queue ownership and attribution.
  if (b.getLocalThread(a.sender.thread)) throw new Error("Sender unavailable.");
  switch (a.kind) {
    case "manage": return { result: await applyThreadChange(b, a.sender.thread, thread.id, a.change, a.sender.permissionMode) };
    case "changes": {
      if (thread.assistant) throw new Error("Thread unavailable.");
      return { result: await changeResult(b, thread.id, a) };
    }
    case "read":
      return { thread: pairedThreadDetails(b, thread, a.compact, a.reasons ? a.sender : undefined), ...(a.inputs && !thread.assistant && { inputs: b.watchInputs(thread.id) }) };
    case "send": {
      const text = withSenderNote(a.text, a.sender.thread);
      if (a.overrideUsageStop && !a.delivery) return { result: b.sendDespiteStop(thread.id, text, a.sender.thread, a.sender.permissionMode) };
      const result = a.delivery
        ? await b.sendAgentMessageWithDelivery(thread.id, text, a.sender.thread, a.delivery, undefined, undefined, !!a.userRequested, a.sender.permissionMode)
        : b.sendAgentMessage(thread.id, text, a.sender.thread);
      return { result: result ?? "Sent." };
    }
    case "interrupt":
      if (!isBusy(thread.status)) return { result: `Nothing to stop: the thread is ${thread.status}.`, stopped: false };
      await b.interruptThread(thread.id, a.sender.thread);
      return { result: "Stopped its current turn.", stopped: true };
    case "answer": {
      // As answer_question and answer_approval build it, whatever else the request holds.
      const decision = a.answers ? { allow: true, answers: a.answers } : { allow: a.allow, message: a.message };
      // The news of the request answered, which the thread had while waiting for it.
      const stamp = needsInputStamp(thread);
      const request = b.answerForThread(a.sender.thread, thread.id, a.approvalId, decision, !!a.userRequested, { callerBlocked: a.callerBlocked, permissionMode: a.sender.permissionMode });
      return { result: a.answers ? "Answered." : answerResult(request, a.allow), stamp };
    }
  }
}
