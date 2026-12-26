import type { Settings, Thread } from "./types";
import { isOrdinary } from "./privacy";

/** The choices for an assistant's routine updates. Its decisions always alert. */
export const ROUTINE_UPDATES = [
  { value: "alert", label: "Alert" },
  { value: "highlight", label: "Highlight only" },
  { value: "silent", label: "Silent" },
] as const;
export type RoutineUpdates = typeof ROUTINE_UPDATES[number]["value"];

/** What a thread's routine updates do. Only assistants have the choice. */
export const routineUpdates = (settings: Partial<Pick<Settings, "routineUpdates">>, thread: Thread): RoutineUpdates =>
  (thread.assistantId && settings.routineUpdates?.[thread.assistantId]) || "alert";

export function autoReadAllowed(settings: Settings | null, thread: Thread) {
  return !!settings?.readAloud && isOrdinary(thread) && !thread.assistantDisabled &&
    (!thread.assistant || !!thread.assistantId) && thread.snoozedUntil === null &&
    routineUpdates(settings, thread) === "alert";
}

export const hiddenPreview = "Open Nimis for an update.";

// A phone decision held by quiet hours or a snooze may outlive a silent reply.
export function completedAssistant(t: Thread) {
  return isOrdinary(t) && !!t.assistantId && (t.status === "idle" || t.status === "error");
}
