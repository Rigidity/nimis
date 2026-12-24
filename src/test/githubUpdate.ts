import type { Backend } from "../main/backend";

/** Phone quiet hours, and a time during them. */
export const hours = { enabled: true, start: "22:00", end: "08:00" };
export const night = new Date(2026, 0, 1, 23).getTime();

/** Gives the assistant an update from GitHub, the way AssistantUpdater does. The fake agent only reacts to RESUME_NUDGE in it, with a tool call. */
export function sendUpdate({ backend }: { backend: Backend }, assistantId: string, line: string): void {
  const github = { key: `issue#1:${line}`, repo: "octo/app", line, urgent: false };
  backend["watchDelivery"].deliverWatchNews(assistantId, [{ github, event: "finished", source: github.key, key: github.key, line, urgent: false }]);
}
