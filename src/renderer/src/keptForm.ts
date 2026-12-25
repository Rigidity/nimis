import { useCallback, useMemo, useSyncExternalStore } from "react";
import { type DraftStore, drafts, useDraft } from "./drafts";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Which fields are kept together: all of a form's, or the ones listed. */
type Whole<T> = boolean | readonly (keyof T & string)[];

/** `initial` with what was kept of it. */
export function readForm<T extends object>(initial: T, kept: string): T {
  try {
    const { fields, was } = JSON.parse(kept || "{}");
    if (!isObject(fields)) return initial;
    // A group of settings only makes sense as a whole, so one changed elsewhere since is left as it is now.
    const current = Object.entries(fields).filter(([key]) => !isObject(was) || !(key in was) || same(was[key], initial[key as keyof T]));
    return { ...initial, ...Object.fromEntries(current) };
  } catch {
    return initial;
  }
}

/**
 * What to keep of a form: the fields the user changed, so those they left follow what they came from.
 * With `whole`, all of them once one has changed; those it lists are kept together when one of them has.
 * Nothing ("") while the form is as it was opened.
 */
export function writeForm<T extends object>(initial: T, form: T, whole: Whole<T> = false): string {
  const differs = (key: string) => !same(form[key as keyof T], initial[key as keyof T]);
  const together = new Set<string>(Array.isArray(whole) && whole.some(differs) ? whole : []);
  const changed = Object.entries(form).filter(([key]) => together.has(key) || differs(key));
  if (!changed.length) return "";
  if (whole === true) return JSON.stringify({ fields: form });
  const groups = changed.filter(([, value]) => isObject(value)).map(([key]) => [key, initial[key as keyof T]]);
  return JSON.stringify({ fields: Object.fromEntries(changed), was: Object.fromEntries(groups) });
}

/** The forms being saved right now, by key: one left and opened again meanwhile can't be saved twice. */
const saving = new Set<string>();
const listeners = new Set<() => void>();
const setSaving = (key: string, on: boolean) => {
  if (on) saving.add(key);
  else saving.delete(key);
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const isSaving = (key: string) => saving.has(key);

/** Saves the form kept under `key` with `send`, then forgets it and calls `done`, unless it was changed meanwhile. */
export async function saveForm<R>(key: string, send: () => Promise<R>, done: (result: R) => void, store: DraftStore = drafts): Promise<void> {
  if (saving.has(key)) return;
  const sent = store.snapshot(key);
  setSaving(key, true);
  try {
    const result = await send();
    if (store.snapshot(key) !== sent) return;
    store.save(key, { text: "" });
    done(result);
  } finally {
    setSaving(key, false);
  }
}

/**
 * Like `useState` for a form's fields, kept with the drafts under `key` (see drafts.ts) so that leaving
 * its page doesn't lose them. `change` updates it, `forget` drops what's kept, once it's cancelled, and
 * `save` is saveForm. `saving` is true in every place the form shows, which should then take no changes:
 * the form would stay open with them, and could be created twice.
 */
export function useKeptForm<T extends object>(key: string, initial: T, whole: Whole<T> = false) {
  const [kept] = useDraft(key);
  const form = useMemo(() => readForm(initial, kept), [initial, kept]);
  const change = useCallback(
    (update: Partial<T> | ((form: T) => T)) => {
      // As it is now: two changes can come before the next render.
      const now = readForm(initial, drafts.get(key));
      drafts.save(key, { text: writeForm(initial, typeof update === "function" ? update(now) : { ...now, ...update }, whole) });
    },
    [key, initial, whole],
  );
  const forget = useCallback(() => void drafts.save(key, { text: "" }), [key]);
  const save = useCallback(<R,>(send: () => Promise<R>, done: (result: R) => void) => saveForm(key, send, done), [key]);
  const busy = useSyncExternalStore(subscribe, () => isSaving(key), () => false);
  return { form, change, forget, save, saving: busy };
}
