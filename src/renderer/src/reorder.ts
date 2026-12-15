/** Which side of the item under the pointer a dragged item lands on. */
export type DropPlace = "before" | "after";

/**
 * `ids` with `dragged` moved to just before or after `target`. Returns `ids` itself when that
 * changes nothing (dropped on itself or its own neighbour) or either id is missing.
 */
export function moveId(ids: string[], dragged: string, target: string, place: DropPlace): string[] {
  if (dragged === target || !ids.includes(dragged) || !ids.includes(target)) return ids;
  const rest = ids.filter((id) => id !== dragged);
  const at = rest.indexOf(target) + (place === "after" ? 1 : 0);
  const moved = [...rest.slice(0, at), dragged, ...rest.slice(at)];
  return moved.some((id, i) => id !== ids[i]) ? moved : ids;
}

/** Sidebar order: by position, as the backend lists them. */
export function bySidebarOrder<T extends { position: number; createdAt: number }>(a: T, b: T): number {
  return a.position - b.position || a.createdAt - b.createdAt;
}

/** Recover only positions after a failed reorder, keeping newer collapse events. */
export function restoreProjectOrder<T extends { id: string; position: number; createdAt: number }>(live: T[], saved: T[]): T[] {
  const positions = new Map(saved.map((p) => [p.id, p.position]));
  return live.map((p) => ({ ...p, position: positions.get(p.id) ?? p.position })).sort(bySidebarOrder);
}
