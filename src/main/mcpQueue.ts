import { z } from "zod";
import type { DefineTool } from "./mcp";

const id = z.string().trim().min(1);
const queue = { threadId: id, revision: id.describe("Latest queue revision. Refresh with get_queue after interrupt_thread or any queue change.") };
const queued = { ...queue, messageId: id };

export function queueTools(define: DefineTool) {
  return {
    edit_queued: define({
      description: "Replace the text of one message you queued with send_message. Use its messageId and the latest queue revision. Withdraw and resend approved cross-project corrections. Manual edits and restarts revoke control.",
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
      shape: queued,
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        return backend.changeAgentQueue(self, args, { kind: "remove" });
      },
    }),
    move_queued: define({
      description: "Swap one message with its immediate neighbor. Both must be messages you queued with send_message.",
      destructive: true,
      shape: { ...queued, neighborId: id },
      run: ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        return backend.changeAgentQueue(self, args, { kind: "move", neighborId: args.neighborId });
      },
    }),
    resume_queue: define({
      description: "Resume automatic delivery after your interrupt_thread. Wait for idle and use get_queue for the revision. Every queued message must still be yours. User pauses cannot be resumed. May start a turn and spend usage.",
      destructive: true,
      shape: queue,
      run: ({ backend, self, call }, { threadId, revision }) => {
        call.signal?.throwIfAborted();
        return backend.resumeAgentQueue(self, threadId, revision);
      },
    }),
    stop_task: define({
      description: "Request stopping one of this Claude thread's own top-level background commands or agents. Confirm the exact task and originating tool use IDs first. Leaves the turn running.",
      destructive: true,
      shape: { threadId: id, taskId: id, toolUseId: id, confirm: z.literal(true) },
      run: async ({ backend, self, call }, args) => {
        call.signal?.throwIfAborted();
        await backend.stopOwnBackgroundTask(self, args.threadId, args.taskId, args.toolUseId);
        return "Stop requested.";
      },
    }),
  };
}
