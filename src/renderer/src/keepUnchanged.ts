/**
 * `next`, with each part that equals the same part of `old` swapped for the old object; `old` itself when
 * nothing differs. For data fetched again every few seconds: what didn't change keeps its identity, so
 * memoized components skip it. Items in a list are matched by their `id` where they have one, so one added
 * or moved leaves the others as they were. Changes `next` in place, so only for a value nothing else holds.
 */
export function keepUnchanged<T>(old: unknown, next: T): T {
  if (Object.is(old, next) || !isObject(old) || !isObject(next)) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(old)) return next;
    const byId = new Map<unknown, unknown>(old.flatMap((item) => (idOf(item) === undefined ? [] : [[idOf(item), item]])));
    let same = old.length === next.length;
    next.forEach((item, i) => {
      const id = idOf(item);
      next[i] = keepUnchanged(id === undefined ? old[i] : byId.get(id), item);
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
