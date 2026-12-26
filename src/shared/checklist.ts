/** One line on a coordinator's checklist: a commitment no thread represents yet. Its own note, never authorization. */
export interface ChecklistItem {
  id: number;
  text: string;
  createdAt: number;
}

/** What one edit changed, without the rest of the list. */
export interface ChecklistChange {
  added: ChecklistItem[];
  updated: ChecklistItem[];
  removed: number[];
  /** Items on the list now. */
  total: number;
}

/**
 * What an assistant keeps track of beyond the threads it watches here, which are on its thread
 * (Thread.watchedThreadIds): its checklist, and the threads it watches on linked Macs, with each Mac's
 * name. For the user's own view of it, never for agents or linked Macs.
 */
export interface AssistantTracking {
  checklist: ChecklistItem[];
  paired: { threadId: string; device: string }[];
}

/** Most items a checklist holds. */
export const MAX_CHECKLIST = 50;
/** Adding to a list longer than this reminds the coordinator to prune it. */
export const LONG_CHECKLIST = 20;
/** Longest new or reworded item, in characters. Older items can be longer. */
export const MAX_CHECKLIST_TEXT = 200;
