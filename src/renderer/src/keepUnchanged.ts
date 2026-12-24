/**
 * `next`, with each part that equals the same part of `old` swapped for the old object; `old` itself when
 * nothing differs. For data fetched again every few seconds: what didn't change keeps its identity, so
 * memoized components skip it. Items in a list are matched by their `id` if each has its own, so one added
 * or moved leaves the others as they were, and by position otherwise (linked Macs all carry this Mac's id).
 * Changes `next` in place, so only for a value nothing else holds.
 */
export function keepUnchanged<T>(old: unknown, next: T): T {
  if (Object.is(old, next) || !isObject(old) || !isObject(next)) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(old)) return next;
    const byId = ownIds(next) && ownIds(old) ? new Map<unknown, unknown>(old.map((item) => [idOf(item), item])) : undefined;
    let same = old.length === next.length;
    next.forEach((item, i) => {
      next[i] = keepUnchanged(byId ? byId.get(idOf(item)) : old[i], item);
      same &&= Object.is(next[i], old[i]);
    });
    return same ? (old as T) : next;
  }
  if (Array.isArray(old)) return next;
  const fields: Record<string, unknown> = next;
  const keys = Object.keys(fields);
  let same = Object.keys(old).length === keys.length;
  for (const key of keys) {
    fields[key] = keepUnchanged(old[key], fields[key]);
    same &&= key in old && Object.is(fields[key], old[key]);
  }
  return same ? (old as T) : next;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const idOf = (v: unknown) => (isObject(v) && typeof v.id === "string" ? v.id : undefined);
/** Whether every item has an `id` no other item has. */
const ownIds = (list: unknown[]) => list.every((item) => idOf(item) !== undefined) && new Set(list.map(idOf)).size === list.length;
