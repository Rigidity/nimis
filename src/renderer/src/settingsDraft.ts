import type { Settings } from "@shared/types";

// The Settings page's draft: what's been changed since the settings it was taken from.

/** Whether two values of a setting are the same, comparing lists (the snooze lengths) by content. */
function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** The settings `draft` changes from `base`, the settings it was taken from: what Save sends. */
export function changedSettings(draft: Settings, base: Settings): Partial<Settings> {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => !same(value, base[key as keyof Settings]))) as Partial<Settings>;
}

/** Whether the page has something to save: a changed setting, or a snooze length typed and not added yet. */
export function hasUnsavedSettings(draft: Settings, base: Settings, snoozeText: string): boolean {
  return snoozeText.trim() !== "" || Object.keys(changedSettings(draft, base)).length > 0;
}
