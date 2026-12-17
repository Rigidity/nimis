import type { AlertMembers, Settings, Thread } from "./types";
import { isOrdinary } from "./privacy";

export type Mode = "normal" | "focus";
export type Kind = "routine" | "decision";
export const deliveries = ["silent", "inbox", "digest", "immediate"] as const;
export type Delivery = typeof deliveries[number];
export type AttentionRules = Record<Mode, Record<Kind, Delivery>>;

export const defaultAttentionRules: AttentionRules = {
  normal: { routine: "immediate", decision: "immediate" },
  focus: { routine: "digest", decision: "immediate" },
};

export function rulesFor(settings: Pick<Settings, "attentionRules">, thread: Thread): AttentionRules {
  return thread.assistantId ? settings.attentionRules?.[thread.assistantId] ?? defaultAttentionRules : defaultAttentionRules;
}

export function autoReadAllowed(settings: Settings | null, thread: Thread) {
  return !!settings?.readAloud && isOrdinary(thread) && !thread.assistantDisabled &&
    (!thread.assistant || !!thread.assistantId) && thread.snoozedUntil === null &&
    rulesFor(settings, thread)[settings.attentionMode].routine === "immediate";
}

export const allowsAlert = (delivery: Delivery) => delivery === "digest" || delivery === "immediate";
export const hiddenPreview = "Open Nimis for an update.";

// Format at the destination, after the phone bridge has removed paired members.
export function recapPreview(text: string, members?: AlertMembers) {
  return text !== hiddenPreview && members?.some(m => m.threadId.startsWith("paired/"))
    ? "Includes updates from linked Macs.\n" + text : text;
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

// A deferred phone decision may outlive a silent reply and its original mode.
export function completedAssistant(t: Thread) {
  return isOrdinary(t) && !!t.assistantId && (t.status === "idle" || t.status === "error");
}
