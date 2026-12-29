import type { Thread, ThreadQueue } from "@shared/types";
import { isMac } from "./shortcuts";

/** The composer's button that queues the message for after the turn, rather than adding it to the running one. */
export const QUEUE_LATER = "queue-later";
export const QUEUE_LATER_KEYS = isMac ? "⌥Return" : "Alt+Enter";

/** Whether that button submitted the composer. */
export const queuesForLater = (submit: Event) => (submit as SubmitEvent).submitter?.getAttribute("name") === QUEUE_LATER;

/** Whether a message goes into the running turn, as far as the window can tell (see the backend's canJoinTurn). */
export const joinsTurn = (thread: Pick<Thread, "status" | "permissionChange" | "activeSettings" | "permissionMode">, compacting: boolean, queue: ThreadQueue | null) =>
  thread.status === "running" && !compacting && !thread.permissionChange && (thread.activeSettings?.permissionMode ?? thread.permissionMode) === thread.permissionMode && !queue?.paused && !queue?.ownTurns && !queue?.items.some(({ origin }) => origin?.current || origin?.dashboard);
