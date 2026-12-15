import type { Thread } from "./types";

export const categories = ["Projects", "Decisions", "Commitments", "Holds"] as const;
export const commitmentStates = ["running", "blocked", "waiting", "done"] as const;
export type CommitmentState = typeof commitmentStates[number];
export const commitmentLabels: Record<CommitmentState, string> = {
  running: "Running", blocked: "Blocked", waiting: "Waiting for you", done: "Completed",
};
export interface Note {
  category: typeof categories[number];
  projectId: string | null;
  threadId: string | null;
  text: string;
  when: string;
  why: string;
  /** Commitments only: where the work stands. */
  state?: CommitmentState;
  /** Commitments only: the next step, or evidence of completion once done. */
  next?: string;
}
export interface MemoryEntry {
  id: string;
  note: Note | null;
  source?: { path: string; text?: string; overridden: boolean; changed: boolean };
}
export interface Memory {
  version: string;
  entries: MemoryEntry[];
  skipped: boolean;
}
export type MemoryChange =
  | { action: "save"; id: string | null; note: Note }
  | { action: "delete" | "restore"; id: string };

/**
 * Why an open commitment's recorded state disagrees with its linked conversation, or null. Both the
 * Memory dialog and the assistant's context use it, so a restart or new session flags the same
 * records the user sees.
 */
export function commitmentStale(note: Note, thread: Pick<Thread, "status" | "settledAt"> | undefined): string | null {
  if (note.category !== "Commitments" || !note.state || note.state === "done" || !note.threadId) return null;
  if (!thread) return "Its conversation no longer exists.";
  if (thread.settledAt !== null) return "Its conversation is settled.";
  if (note.state === "running" && (thread.status === "idle" || thread.status === "error")) {
    return `Its conversation is ${thread.status === "error" ? "in error" : "idle"}, not running.`;
  }
  return null;
}

/**
 * A draft edit moved onto a newer version of its note: the fields the user changed keep their edits,
 * and the rest take the newer values, so saving again can't undo a change made meanwhile.
 */
export function rebaseDraft(draft: Note, base: Note | null, latest: Note | null): Note {
  if (!base || !latest) return draft;
  const merged: Note = { ...latest };
  for (const key of new Set([...Object.keys(draft), ...Object.keys(base)]) as Set<keyof Note>) {
    if (draft[key] !== base[key]) Object.assign(merged, { [key]: draft[key] });
  }
  // Only commitments carry a state.
  return merged.category === "Commitments" ? merged : { ...merged, state: undefined, next: undefined };
}
