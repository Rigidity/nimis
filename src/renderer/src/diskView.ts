import type { DiskWorktree, Project, WorktreeSize } from "@shared/types";

// What Settings' disk cleanup shows, worked out apart from React so it can be tested.

/** What the bulk actions act on. */
export type BulkKind = "orphaned" | "settled";

/** Whether Remove would go ahead for this worktree: nimis offers it and nothing would be lost. */
export function removable(w: DiskWorktree): boolean {
  return w.notRemovable === null && w.atRisk === null;
}

/** Whether the worktree is one this bulk action is for, whether or not it can be removed now. */
function inBulk(w: DiskWorktree, kind: BulkKind): boolean {
  if (w.missing) return false;
  return kind === "orphaned" ? w.thread === null : w.thread?.settled === true;
}

/**
 * What a bulk action would remove (`items`), and how many of the worktrees it's for it leaves alone
 * (`kept`) because that would lose work or they can't be removed now.
 */
export function bulkTargets(list: DiskWorktree[], kind: BulkKind): { items: DiskWorktree[]; kept: number } {
  const all = list.filter((w) => inBulk(w, kind));
  const items = all.filter(removable);
  return { items, kept: all.length - items.length };
}

/** The worktrees git still lists whose folders are gone, which pruning forgets. */
export function missingWorktrees(list: DiskWorktree[]): DiskWorktree[] {
  return list.filter((w) => w.missing && !w.locked);
}

/**
 * The total of the sizes measured so far for these worktrees: `measuring` while some are still being
 * measured, and `partial` when any isn't counted (still being measured, or couldn't be).
 */
export function totalSize(
  items: DiskWorktree[],
  sizes: Record<string, WorktreeSize | "failed">,
): { bytes: number; buildBytes: number; measuring: boolean; partial: boolean } {
  let bytes = 0;
  let buildBytes = 0;
  let measuring = false;
  let partial = false;
  for (const w of items) {
    if (w.missing) continue;
    const size = sizes[w.path];
    if (size === undefined) measuring = partial = true;
    else if (size === "failed") partial = true;
    else {
      bytes += size.bytes;
      buildBytes += size.buildBytes;
    }
  }
  return { bytes, buildBytes, measuring, partial };
}

/** The worktrees grouped by project, in the sidebar's project order; ones of a removed project last. */
export function byProject(list: DiskWorktree[], projects: Project[]): { project: Project | null; projectId: string; worktrees: DiskWorktree[] }[] {
  const groups = new Map<string, DiskWorktree[]>();
  for (const w of list) groups.set(w.projectId, [...(groups.get(w.projectId) ?? []), w]);
  const order = new Map(projects.map((p, i) => [p.id, i]));
  return [...groups.entries()]
    .sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity))
    .map(([projectId, worktrees]) => ({
      projectId,
      project: projects.find((p) => p.id === projectId) ?? null,
      worktrees: worktrees.sort((a, b) => a.path.localeCompare(b.path)),
    }));
}

/** "1 worktree", "3 worktrees". */
export function worktreeCount(n: number): string {
  return `${n} worktree${n === 1 ? "" : "s"}`;
}
