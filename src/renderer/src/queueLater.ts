import type { ThreadQueue } from "@shared/types";
import { isMac } from "./shortcuts";

/** The composer's button that queues the message for after the turn, rather than adding it to the running one. */
export const QUEUE_LATER = "queue-later";
export const queueLaterKeys = (mac = isMac) => (mac ? "⌥Return" : "Alt+Enter");

/** Whether that button submitted the composer. */
export const queuesForLater = (submit: Event) => (submit as SubmitEvent).submitter?.getAttribute("name") === QUEUE_LATER;

/** Whether a message goes into the running turn, as far as the window can tell (see the backend's canJoinTurn). */
export const joinsTurn = (running: boolean, queue: ThreadQueue | null) =>
  running && !queue?.paused && !queue?.items.some(({ origin }) => origin?.current || origin?.dashboard);
