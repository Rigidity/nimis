import type { ComposerAction, Settings, Thread, ThreadQueue } from "@shared/types";
import { touchScreen } from "./narrow";
import { isMac } from "./shortcuts";

export const ALTERNATIVE_KEYS = isMac ? "⌥Return" : "Alt+Enter";

/** When only Queue is available, both shortcuts use it. Plain Return on touch still adds a line. */
export function primaryShortcuts(alternative?: ComposerAction) {
  const keys = typeof window !== "undefined" && touchScreen() ? "Control+Enter Meta+Enter" : "Enter";
  return alternative ? keys : keys + " Alt+Enter";
}

export function preferredAction(settings: Settings | null, assistant: boolean): ComposerAction {
  return (assistant ? settings?.assistantAction : settings?.workerAction) ?? "steer";
}

export function runningActions(preferred: ComposerAction, canSteer: boolean): { primary: ComposerAction; alternative?: ComposerAction } {
  if (!canSteer) return { primary: "queue" };
  return { primary: preferred, alternative: preferred === "queue" ? "steer" : "queue" };
}

/** Whether a message goes into the running turn, as far as the window can tell (see the backend's canJoinTurn). */
export const joinsTurn = (thread: Pick<Thread, "status" | "permissionChange" | "activeSettings" | "permissionMode" | "resumeWait">, compacting: boolean, queue: ThreadQueue | null) =>
  thread.status === "running" && !thread.resumeWait && !compacting && !thread.permissionChange && (thread.activeSettings?.permissionMode ?? thread.permissionMode) === thread.permissionMode && !queue?.paused && !queue?.ownTurns && !queue?.items.some(({ origin }) => origin?.current || origin?.dashboard);
