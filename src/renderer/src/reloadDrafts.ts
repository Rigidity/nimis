import type { DiffQuote } from "./diffQuotes";

export interface Pending {
  quotes: DiffQuote[];
  body: string;
  source: string;
}
// A paired request can still be in flight when the user closes and reopens
// Changes. Keep its submission state with the draft until it settles.
export const emptyBatch = { pending: [] as Pending[], busy: false, error: "" };
export const reviewDrafts = new Map<string, typeof emptyBatch>();
/** New preferences not added yet, by thread, so that switching tabs or closing Memory keeps them. */
export const unaddedPreferences = new Map<string, string>();

// Don't keep abandoned settings forms or their contents alive just for navigation.
const unsaved = new Set<WeakRef<object>>();
export function trackEdits(ref: WeakRef<object>, dirty: boolean) {
  if (dirty) unsaved.add(ref);
  else unsaved.delete(ref);
}

export function hasEditorDraft() {
  for (const ref of unsaved) {
    if (ref.deref()) return true;
    unsaved.delete(ref);
  }
  return reviewDrafts.size > 0 || [...unaddedPreferences.values()].some(Boolean);
}
