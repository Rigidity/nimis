import type { ThreadQueue } from "@shared/types";

/** What the queue's header says it will do next. `busy`: the thread is working on a turn. */
export function queueHint(queue: ThreadQueue, busy: boolean): { text: string; tone: "muted" | "warning" } {
  if (queue.paused) return { text: `Paused: ${queue.paused} Nothing here is sent until you resume.`, tone: "warning" };
  if (queue.items.some((m) => m.sending)) return { text: "Stopping the current turn to send a message…", tone: "muted" };
  if (queue.items[0]?.editing) {
    return { text: busy ? "The first message is being edited. It and the ones behind it wait until you're done." : "Waiting for you to finish editing the first message.", tone: "muted" };
  }
  return { text: busy ? "Sent one at a time, each once the turn before it ends." : "Sending…", tone: "muted" };
}
