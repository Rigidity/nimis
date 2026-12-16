// Tracked work records assignments and progress only.
export type WorkStatus = "open" | "done" | "dropped";

export interface TrackedWork {
  /** Ordinary thread owner. Absent for the persistent assistant list. */
  ownerId?: string;
  id: string;
  title: string;
  /** The goal or stopping point: what done looks like. */
  doneWhen: string;
  /** What the assistant does next, or what it's waiting for. */
  nextStep: string;
  /** The threads doing the work, oldest first. A deleted thread's id stays until the assistant drops it. */
  threadIds: string[];
  /** The PR, as owner/repo#number, if there is one. */
  pr: string | null;
  /** Waiting on the user's decision: Nimis doesn't nudge the assistant about it while it sits. */
  waitingOnUser: boolean;
  /** A restriction from Settings, direct stops or a Hold. Never supplied by tracker tools. */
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
  /** When it last moved on: its threads, PR, waiting state changed. Rewording doesn't count. */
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
