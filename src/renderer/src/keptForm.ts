import { useCallback, useMemo } from "react";
import { type DraftStore, drafts, useDraft } from "./drafts";

/** `initial` with what was kept of it. */
export function readForm<T extends object>(initial: T, kept: string): T {
  try {
    const fields = JSON.parse(kept || "{}");
    return fields && typeof fields === "object" && !Array.isArray(fields) ? { ...initial, ...fields } : initial;
  } catch {
    return initial;
  }
}

/**
 * What to keep of a form: the fields the user changed, so those they left follow what they came from.
 * With `whole`, all of them once one has changed. Nothing ("") while the form is as it was opened.
 */
export function writeForm<T extends object>(initial: T, form: T, whole = false): string {
  const changed = Object.entries(form).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(initial[key as keyof T]));
  return changed.length ? JSON.stringify(whole ? form : Object.fromEntries(changed)) : "";
}

/**
 * Like `useState` for a form's fields, kept with the drafts under `key` (see drafts.ts) so that leaving
 * its page doesn't lose them. Returns the form, a function that changes it, and one that forgets what's
 * kept, for once it's saved or cancelled. A form shown again while its save is on its way empties with it.
 */
export function useKeptForm<T extends object>(key: string, initial: T, whole = false, store: DraftStore = drafts) {
  const [kept] = useDraft(key, store);
  const form = useMemo(() => readForm(initial, kept), [initial, kept]);
  const change = useCallback(
    (update: Partial<T> | ((form: T) => T)) => {
      // As it is now: two changes can come before the next render.
      const now = readForm(initial, store.get(key));
      store.save(key, { text: writeForm(initial, typeof update === "function" ? update(now) : { ...now, ...update }, whole) });
    },
    [key, initial, whole, store],
  );
  const forget = useCallback(() => void store.save(key, { text: "" }), [key, store]);
  return [form, change, forget] as const;
}
