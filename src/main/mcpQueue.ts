import { z } from "zod";
import type { DefineTool } from "./mcp";

const id = z.string().trim().min(1);
const queue = { threadId: id, revision: id.describe("Latest queue revision. Refresh with get_queue after interrupt_thread or any queue change.") };
const queued = { ...queue, messageId: id };
const userRequested = (what: string) => z.boolean().optional().describe(`Only in a turn carrying the user's own message that asked for this. ${what}`);

export function queueTools(define: DefineTool) {
  return {
    edit_queued: define({
      description: "Edit your queued message by ID and latest revision. Withdraw and resend cross-project corrections. Manual edits and restarts revoke control.",
      destructive: true,
      shape: { ...queued, text: z.string().trim().min(1) },
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        return backend.changeAgentQueue(self, args, { kind: "edit", text: args.text });
      },
    }),
    remove_queued: define({
      description: "Withdraw one message you queued with send_message. Never sends or resumes work.",
      destructive: true,
      shape: { ...queued, userRequested: userRequested("Removes any queued message, including the user's, from another thread's queue.") },
      run: ({ backend, self, call }, { userRequested, ...args }) => {
        call.signal?.throwIfAborted();
        return backend.changeAgentQueue(self, args, { kind: "remove", userRequested });
      },
    }),
    move_queued: define({
      description: "Swap adjacent messages you queued.",
      destructive: true,
      shape: { ...queued, neighborId: id },
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        return backend.changeAgentQueue(self, args, { kind: "move", neighborId: args.neighborId });
      },
    }),
    resume_queue: define({
      description: "Resume your interrupt_thread pause only when idle and all messages are yours, or any paused queue when the user asked (userRequested). Refresh get_queue first. Otherwise after restart, lost ownership or a user pause, the user can resume in Nimis. May start paid work.",
      destructive: true,
      shape: { ...queue, userRequested: userRequested("Resumes any paused queue of another idle thread, whoever paused it or queued its messages. Reopens a settled thread.") },
      run: ({ backend, self, call }, { threadId, revision, userRequested }) => {
        call.signal?.throwIfAborted();
        return backend.resumeAgentQueue(self, threadId, revision, userRequested);
      },
    }),
    stop_task: define({
      description: "Request a stop for your own top-level background command or Claude agent. Confirm task and originating tool IDs. The turn continues. Use interrupt_thread for other threads.",
      destructive: true,
      shape: { threadId: id, taskId: id, toolUseId: id, confirm: z.literal(true) },
      run: async ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        await backend.stopOwnBackgroundTask(self, args.threadId, args.taskId, args.toolUseId, call.signal);
        return "Stop requested.";
      },
    }),
  };
}
