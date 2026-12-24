/**
 * `next`, with each part that equals the same part of `old` swapped for the old object; `old` itself when
 * nothing differs. For data fetched again every few seconds: what didn't change keeps its identity, so
 * memoized components skip it. Items in a list are matched by their `id` if each has its own, so one added
 * or moved leaves the others as they were, and by position otherwise (linked Macs all carry this Mac's id).
 * Changes neither value, so `next` can share parts with `old`.
 */
export function keepUnchanged<T>(old: unknown, next: T): T {
  if (Object.is(old, next) || !isObject(old) || !isObject(next)) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(old)) return next;
    const byId = ownIds(next) && ownIds(old) ? new Map<unknown, unknown>(old.map((item) => [idOf(item), item])) : undefined;
    const items = next.map((item, i) => keepUnchanged(byId ? byId.get(idOf(item)) : old[i], item));
    return (old.length === items.length && items.every((item, i) => Object.is(item, old[i])) ? old : items) as T;
  }
  if (Array.isArray(old)) return next;
  const keys = Object.keys(next);
  // Copied at the first difference: most objects have none.
  let copy: Record<string, unknown> | undefined = Object.keys(old).length === keys.length ? undefined : { ...next };
  keys.forEach((key, i) => {
    const kept = keepUnchanged(old[key], (next as Record<string, unknown>)[key]);
    if (!copy && !(key in old && Object.is(kept, old[key]))) {
      copy = { ...next };
      for (const before of keys.slice(0, i)) copy[before] = old[before];
    }
    if (copy) copy[key] = kept;
  });
  return (copy ?? old) as T;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const idOf = (v: unknown) => (isObject(v) && typeof v.id === "string" ? v.id : undefined);
/** Whether every item has an `id` no other item has. */
const ownIds = (list: unknown[]) => list.every((item) => idOf(item) !== undefined) && new Set(list.map(idOf)).size === list.length;
