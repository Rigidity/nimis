/** Which side of the item under the pointer a dragged item lands on. */
export type DropPlace = "before" | "after";

/** `ids` with `dragged` moved to just before or after `target`. Unchanged if either is missing. */
export function moveId(ids: string[], dragged: string, target: string, place: DropPlace): string[] {
  if (dragged === target || !ids.includes(dragged) || !ids.includes(target)) return ids;
  const rest = ids.filter((id) => id !== dragged);
  const at = rest.indexOf(target) + (place === "after" ? 1 : 0);
  return [...rest.slice(0, at), dragged, ...rest.slice(at)];
}

/** Sidebar order: by position, then the newer item first. */
export function bySidebarOrder<T extends { position: number; createdAt: number }>(a: T, b: T): number {
  return a.position - b.position || b.createdAt - a.createdAt;
}
