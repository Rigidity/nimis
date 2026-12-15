// The assistant's tracker: the ongoing work it has taken on for the user, kept by Nimis outside its
// conversation so a model that forgets (or a rotated context) still follows each item through.

/** How far the user said a piece of work may go, as the assistant recorded it from the conversation. */
export const WORK_MODES = ["normal", "walkthrough", "ship"] as const;
export type WorkMode = typeof WORK_MODES[number];

export const workModeLabels: Record<WorkMode, string> = {
  normal: "Normal",
  walkthrough: "Walk me through it",
  ship: "Ship it",
};

export type WorkStatus = "open" | "done" | "dropped";

export interface TrackedWork {
  id: string;
  title: string;
  /** The goal or stopping point: what done looks like. */
  doneWhen: string;
  mode: WorkMode;
  /** What the assistant does next, or what it's waiting for. */
  nextStep: string;
  /** The threads doing the work, oldest first. A deleted thread's id stays until the assistant drops it. */
  threadIds: string[];
  /** The PR, as owner/repo#number, if there is one. */
  pr: string | null;
  /** Waiting on the user's decision: Nimis doesn't nudge the assistant about it while it sits. */
  waitingOnUser: boolean;
  status: WorkStatus;
  /** How it ended, once closed. */
  outcome: string | null;
  createdAt: number;
  /** When the assistant last changed it. */
  updatedAt: number;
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
