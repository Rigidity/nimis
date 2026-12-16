// A thread's tracker: the ongoing work it has taken on for the user, kept by Nimis outside its
// conversation so a model that forgets (or a fresh session after a handoff) still follows each item
// through, along with the modes the user granted each item.

/** How far the user said a piece of work may go. "normal" is the default, when nothing is granted. */
export const WORK_MODES = ["normal", "walkthrough", "ship"] as const;
export type WorkMode = typeof WORK_MODES[number];
/** The modes only the user can grant. */
export const GRANT_MODES = ["walkthrough", "ship"] as const;
export type GrantMode = typeof GRANT_MODES[number];

export const workModeLabels: Record<WorkMode, string> = {
  normal: "Normal",
  walkthrough: "Walk me through it",
  ship: "Ship it",
};

export type WorkStatus = "open" | "done" | "dropped";

/**
 * A mode the user gave one tracked item. Nimis attaches it from the user's own message (one they typed
 * or spoke into Nimis, never one a thread, schedule or Nimis sent) that the owning thread's turn was
 * answering when it called grant_work_mode, and checks it against the message log every time it's
 * shown. It ends when the user narrows or withdraws it, a newer grant replaces it, the item closes, or
 * verification fails. New session keeps only verified ship grants, including those from direct PR choices.
 */
export interface WorkGrant {
  id: string;
  workId: string;
  mode: GrantMode;
  /** The owner thread, and the user's message there: its id (uuid) and place in the log. */
  threadId: string;
  messageId: string;
  messageSeq: number;
  /** The message's text as the user wrote it (clipped), and the start of the reply it answered, if any. */
  quote: string;
  inReplyTo: string | null;
  grantedAt: number;
  endedAt: number | null;
  /** Why it ended, in a few words ("you said to stop", "the item closed"). */
  endReason: string | null;
  /** The user's message that ended it, when one did. */
  endMessageId: string | null;
}

export interface TrackedWork {
  /** Ordinary thread owner. Absent for the persistent assistant list. */
  ownerId?: string;
  id: string;
  title: string;
  /** The goal or stopping point: what done looks like. */
  doneWhen: string;
  /** The mode its active grant gives, or "normal" with none. */
  mode: WorkMode;
  /** The active grant, if the user gave one. */
  grant: WorkGrant | null;
  /** What the assistant does next, or what it's waiting for. */
  nextStep: string;
  /** The threads doing the work, oldest first. A deleted thread's id stays until the assistant drops it. */
  threadIds: string[];
  /** The PR, as owner/repo#number, if there is one. */
  pr: string | null;
  /** Waiting on the user's decision: Nimis doesn't nudge the assistant about it while it sits. */
  waitingOnUser: boolean;
  /** Derived for the Decisions list from direct Hold answers. Never persisted on the item. */
  shippingHeld?: boolean;
  /** Derived by the Decisions API only. */
  holdSeq?: number;
  submittedShip?: string;
  submittedFeedback?: string;
  status: WorkStatus;
  /** How it ended, once closed. */
  outcome: string | null;
  createdAt: number;
  /** When the assistant last changed it. */
  updatedAt: number;
  /** When it last moved on: its threads, PR, waiting state or grant changed. Rewording doesn't count. */
  progressAt: number;
  /** When Nimis last nudged the assistant about it going quiet, and how many times in a row. */
  nudgedAt: number | null;
  nudges: number;
  closedAt: number | null;
}

/** Most open items the assistant may keep at once. */
export const MAX_OPEN_WORK = 100;
/** The longest a user can set for the quiet-work nudge, in minutes (a week). */
export const MAX_NUDGE_MINUTES = 7 * 24 * 60;
/** Stale nudges back off by doubling, up to this many times the setting. */
export const MAX_NUDGE_BACKOFF = 8;
