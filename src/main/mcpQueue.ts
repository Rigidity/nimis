import { z } from "zod";
import type { DefineTool } from "./mcp";
import type { Backend } from "./backend";

// Capped as a paired desktop caps them, so an impossible id gets the same refusal anywhere.
const id = z.string().trim().min(1).max(128);
const queue = { threadId: id, revision: id.describe("Latest queue revision. Refresh with get_queue after interrupt_thread or any queue change.") };
const queued = { ...queue, messageId: id };
const userRequested = (what: string) => z.boolean().optional().describe(`When the user asked for this. ${what}`);

/** The paired thread a queue tool targets, if any, after the caller's own checks, which come first as locally. */
function pairedQueue(backend: Backend, self: string, threadId: string) {
  backend.checkControlCaller(self);
  return backend.desktops.pairedTarget(threadId);
}

export function queueTools(define: DefineTool) {
  return {
    edit_queued: define({
      description: "Edit your queued message by ID and latest revision, on this or a paired desktop, or any queued message with userRequested. Withdraw and resend cross-project corrections. Manual edits and restarts revoke control.",
      destructive: true,
      shape: { ...queued, text: z.string().trim().min(1), userRequested: userRequested("Edits any queued message, including the user's, in another non-assistant thread's queue, but nothing they wrote on their dashboard.") },
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        const paired = pairedQueue(backend, self, args.threadId);
        if (paired) return backend.desktops.queuePaired(self, paired, { kind: "editQueued", revision: args.revision, messageId: args.messageId, text: args.text, userRequested: args.userRequested });
        return backend.changeAgentQueue(self, args, { kind: "edit", text: args.text, userRequested: args.userRequested });
      },
    }),
    remove_queued: define({
      description: "Withdraw one message you queued with send_message, whoever paused the queue, on this or a paired desktop, or any queued message with userRequested. Never sends the rest of the queue. If the thread ended a turn for it, nothing else waits and the queue isn't paused, the thread goes back to its work, which can start a paid turn.",
      destructive: true,
      shape: { ...queued, userRequested: userRequested("Removes any queued message, including the user's, from another non-assistant thread's queue.") },
      run: ({ backend, self, call }, { userRequested, ...args }) => {
        call.signal?.throwIfAborted();
        const paired = pairedQueue(backend, self, args.threadId);
        if (paired) return backend.desktops.queuePaired(self, paired, { kind: "removeQueued", revision: args.revision, messageId: args.messageId, userRequested });
        return backend.changeAgentQueue(self, args, { kind: "remove", userRequested });
      },
    }),
    move_queued: define({
      description: "Swap adjacent messages you queued, on this or a paired desktop, or any with userRequested.",
      destructive: true,
      shape: { ...queued, neighborId: id, userRequested: userRequested("Moves any queued messages, including the user's.") },
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        const paired = pairedQueue(backend, self, args.threadId);
        if (paired) return backend.desktops.queuePaired(self, paired, { kind: "moveQueued", revision: args.revision, messageId: args.messageId, neighborId: args.neighborId, userRequested: args.userRequested });
        return backend.changeAgentQueue(self, args, { kind: "move", neighborId: args.neighborId, userRequested: args.userRequested });
      },
    }),
    resume_queue: define({
      description: "Resume a queue you paused with interrupt_thread and pauseQueue true, on this or a paired desktop, or any paused queue when the user asked (userRequested). If the thread is working, the queue goes on when its turn ends. Refresh get_queue first. A later pause or Stop leaves it to the user. May start paid work.",
      destructive: true,
      shape: { ...queue, userRequested: userRequested("Resumes any paused queue of another thread, whoever paused it or queued its messages, whatever its permissions. Reopens a settled thread and wakes a snoozed one.") },
      run: ({ backend, self, call }, { threadId, revision, userRequested }) => {
        call.signal?.throwIfAborted();
        const paired = pairedQueue(backend, self, threadId);
        if (paired) return backend.desktops.queuePaired(self, paired, { kind: "resumeQueue", revision, userRequested });
        return backend.resumeAgentQueue(self, threadId, revision, userRequested);
      },
    }),
    stop_task: define({
      description: "Request a stop for your own top-level background command or Claude agent, or another thread's with userRequested, on this or a paired desktop. Confirm task and originating tool IDs (list_tasks). The turn continues. Use interrupt_thread to stop another thread's turn.",
      destructive: true,
      shape: { threadId: id, taskId: id, toolUseId: id, confirm: z.literal(true), userRequested: userRequested("Stops another thread's background task, whatever its permissions.") },
      run: async ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        // Another thread's task needs userRequested, wherever it is: stopOwnBackgroundTask says so first.
        const paired = args.threadId !== self && args.userRequested ? pairedQueue(backend, self, args.threadId) : undefined;
        if (paired) await backend.desktops.queuePaired(self, paired, { kind: "stopTask", taskId: args.taskId, toolUseId: args.toolUseId });
        else await backend.stopOwnBackgroundTask(self, args.threadId, args.taskId, args.toolUseId, call.signal, args.userRequested);
        return "Stop requested.";
      },
    }),
  };
}
