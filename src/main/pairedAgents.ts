// An agent on a paired desktop reaching one of this Mac's threads through Nimis's tools
// (get_thread, send_message, interrupt_thread). Linked desktops act as one device for permissions:
// the sender's Mac checks its own thread (see Backend.checkPairedSender), and this Mac checks the
// target exactly as for a local sender. Private and Incognito threads stay unreachable.

import { z } from "zod";
import { isOrdinary } from "@shared/privacy";
import { isBusy, PERMISSION_VALUES, upgradePermissionMode } from "@shared/types";
import { withSenderNote } from "@shared/threadRefs";
import { applyThreadChange, threadChange } from "./mcpManagement";
import { inspectChanges, InspectionError } from "./mcpChanges";
import { pairedThreadDetails } from "./mcp";
import type { Backend } from "./backend";

const id = z.string().min(1).max(128);
const sender = z.strictObject({
  thread: z.string().uuid(),
  permissionMode: z.preprocess(upgradePermissionMode, z.enum(PERMISSION_VALUES)),
});
const agentRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id, sender, compact: z.boolean().optional(), inputs: z.boolean().optional() }),
  z.strictObject({
    kind: z.literal("send"), id, sender,
    text: z.string().trim().min(1).max(32000),
    delivery: z.enum(["steer", "idleOnly"]).optional(),
    userRequested: z.boolean().optional(), overrideUsageStop: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("changes"), id, sender, section: z.enum(["committed", "staged"]).optional(),
    path: z.string().min(1).max(256).optional(), limit: z.number().int().min(1).max(25).optional(), offset: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal("manage"), id, sender, change: threadChange, userRequested: z.literal(true) }),
  z.strictObject({ kind: z.literal("interrupt"), id, sender }),
]);
/** A request as the sender's Mac builds it, before adding the target and sender. */
export type AgentCall =
  | { kind: "read"; compact?: boolean; inputs?: boolean }
  | { kind: "send"; text: string; delivery?: "steer" | "idleOnly"; userRequested?: boolean; overrideUsageStop?: boolean }
  | { kind: "changes"; section?: "committed" | "staged"; path?: string; limit?: number; offset?: number }
  | { kind: "manage"; change: z.infer<typeof threadChange>; userRequested: true }
  | { kind: "interrupt" };

export const AGENT_FEATURE = "agents/1";

/** What a paired watcher needs to tell a turn on watch news from others (see Desktops.pairedWatchNews). */
export type WatchInputs = { latest?: number; onWatchNews: boolean };
export type AgentReply = { thread?: any; result?: unknown; stopped?: boolean; inputs?: WatchInputs };

/**
 * Whether a paired watcher hears that a turn ended. Not when watch news started it and nothing
 * else gave the thread input since the last report: watches between desktops could otherwise start
 * turns on each other without end, where locally circular watches are refused.
 */
export function reportsTurn(inputs: WatchInputs | undefined, reported: number | undefined) {
  return !inputs?.onWatchNews || inputs.latest !== reported;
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
      try {
        const { base, files, diff } = await inspectChanges(b, thread.id, a.section && a.path ? { section: a.section, path: a.path } : undefined);
        const start = a.offset ?? 0;
        const end = start + (a.limit ?? 10);
        return { result: diff ?? { base, items: files.slice(start, end), nextOffset: files.length > end ? end : null } };
      } catch (error) {
        if (error instanceof InspectionError) throw error;
        throw new Error("Inspection unavailable. Check the repository and Git checkout.");
      }
    }
    case "read":
      return { thread: pairedThreadDetails(b, thread, a.compact), ...(a.inputs && !thread.assistant && { inputs: b.watchInputs(thread.id) }) };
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
  }
}
