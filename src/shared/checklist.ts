/** One line on a coordinator's checklist: a commitment no thread represents yet. Its own note, never authorization. */
export interface ChecklistItem {
  id: number;
  text: string;
  createdAt: number;
}

/** Most items a checklist holds. */
export const MAX_CHECKLIST = 50;
/** Longest item, in characters. */
export const MAX_CHECKLIST_TEXT = 500;
