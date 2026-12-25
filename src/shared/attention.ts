import type { AlertMembers, Settings, Thread } from "./types";
import { isOrdinary } from "./privacy";

/** What decides alerts now. Sleep mode is a setting of its own, so the user's choice of the others is still there after it. */
export type Mode = "normal" | "focus" | "sleep";
export type ChosenMode = Exclude<Mode, "sleep">;
export type Kind = "routine" | "decision";
export type Delivery = "silent" | "inbox" | "digest" | "immediate";
export type AttentionRules = Record<Mode, Record<Kind, Delivery>>;

export const defaultAttentionRules: AttentionRules = {
  normal: { routine: "immediate", decision: "immediate" },
  focus: { routine: "digest", decision: "immediate" },
  sleep: { routine: "digest", decision: "digest" },
};

/** The choices for an assistant's routine updates. Its decisions always alert. */
export const ROUTINE_UPDATES = [
  { value: "alert", label: "Alert" },
  { value: "highlight", label: "Highlight only" },
  { value: "silent", label: "Silent" },
] as const;
export type RoutineUpdates = typeof ROUTINE_UPDATES[number]["value"];

const routineRules = (routine: Delivery): AttentionRules => ({
  normal: { routine, decision: "immediate" },
  focus: { routine, decision: "immediate" },
  sleep: { routine, decision: "digest" },
});
const rules: Record<RoutineUpdates, AttentionRules> = {
  alert: defaultAttentionRules,
  highlight: routineRules("inbox"),
  silent: routineRules("silent"),
};

/** The mode in force: sleep mode, unless the user lets alerts through it, else the one they chose. */
export const attentionMode = (settings: Partial<Pick<Settings, "attentionMode" | "sleepingSince" | "sleepAlerts">>): Mode =>
  settings.sleepingSince != null && !settings.sleepAlerts ? "sleep" : settings.attentionMode ?? "normal";

export function rulesFor(settings: Pick<Settings, "routineUpdates">, thread: Thread): AttentionRules {
  return rules[(thread.assistantId && settings.routineUpdates?.[thread.assistantId]) || "alert"];
}

/** The rules in force for a thread, whichever mode is on. */
export const rulesNow = (settings: Pick<Settings, "attentionMode" | "sleepingSince" | "sleepAlerts" | "routineUpdates">, thread: Thread): Record<Kind, Delivery> =>
  rulesFor(settings, thread)[attentionMode(settings)];

export function autoReadAllowed(settings: Settings | null, thread: Thread) {
  return !!settings?.readAloud && isOrdinary(thread) && !thread.assistantDisabled &&
    (!thread.assistant || !!thread.assistantId) && thread.snoozedUntil === null &&
    rulesNow(settings, thread).routine === "immediate";
}

export const allowsAlert = (delivery: Delivery) => delivery === "digest" || delivery === "immediate";
export const hiddenPreview = "Open Nimis for an update.";

// Format at the destination, after the phone bridge has removed paired members.
export function recapPreview(text: string, members?: AlertMembers) {
  return text !== hiddenPreview && members?.some(m => m.threadId.startsWith("paired/"))
    ? "Includes updates from linked computers.\n" + text : text;
}

// A wake may prefix the result timestamp with its own generation.
export function replacedResult(members: AlertMembers | undefined, thread: Thread) {
  const stamp = members?.find(member => member.threadId === thread.id)?.stamp;
  if (!stamp) return false;
  const result = stamp.slice(stamp.indexOf("/") + 1);
  return !result.startsWith("approval:") && result !== String(thread.attentionAt);
}

export function includesApproval(members: AlertMembers | undefined, threadId: string, id: string) {
  return members?.some(m => m.threadId === threadId && (m.stamp === "approval:" + id || m.stamp.endsWith("/approval:" + id)));
}

// A phone decision held by quiet hours or a snooze may outlive a silent reply.
export function completedAssistant(t: Thread) {
  return isOrdinary(t) && !!t.assistantId && (t.status === "idle" || t.status === "error");
}
