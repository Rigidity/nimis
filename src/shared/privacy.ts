import type { BackendEvent } from "./types";

/** Missing on legacy threads. Unknown explicit modes stay local. */
export function isOrdinary(thread: object): boolean {
  return !("privacy" in thread) || thread.privacy === undefined || thread.privacy === "ordinary";
}

export function localEvent(event: BackendEvent, store: { isLocalOnly(id: string): boolean; isPrivateHome(id: string): boolean }): boolean {
  if (event.type === "project-collapse-changed") return store.isPrivateHome(event.projectId);
  if (event.type === "thread-updated") return !isOrdinary(event.thread) || store.isLocalOnly(event.thread.id);
  if (event.type === "thread-event") return store.isLocalOnly(event.event.threadId);
  if (event.type === "approval-requested") return store.isLocalOnly(event.request.threadId);
  if (event.type === "queue-updated") return store.isLocalOnly(event.queue.threadId);
  return "threadId" in event && store.isLocalOnly(event.threadId);
}
