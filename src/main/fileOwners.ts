import { realpathSync } from "node:fs";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { withinFolder } from "./insideFolder";

/** A thread's id, wherever it's named. */
export const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/** A worktree no thread has now, which may have been a hidden one's. */
export const UNKNOWN_OWNER = "unknown";
/**
 * The threads a file belongs to: those with a folder around it that only they work in, any its path names, as what Nimis
 * keeps for a thread does, and those an image it keeps was copied from. UNKNOWN_OWNER stands for a worktree no thread has now, which may have been a
 * deleted one's. `asking` is the thread it's read for, whose folder others can share. Takes any spelling of a path.
 */
export function fileOwners(backend: Backend, store: Store, path: string, asking: string): string[] {
  const known = new Map<string, string>();
  const real = (p: string) => {
    if (!known.has(p)) {
      let found = p;
      try { found = realpathSync.native(p); } catch { /* Gone, so by its name. */ }
      known.set(p, found);
    }
    return known.get(p)!;
  };
  const file = real(path);
  const self = backend.getThread(asking);
  const shared = [...backend.listProjects().map((p) => p.path), self?.worktreePath ?? self?.cwd].flatMap((p) => (p ? [real(p)] : []));
  const around = store.listThreads(undefined, true).filter((t) => {
    const folder = t.worktreePath ?? t.cwd;
    return !!folder && (!!t.worktreePath || !shared.includes(real(folder))) && withinFolder(file, real(folder));
  });
  const left = !around.some((t) => t.worktreePath) && withinFolder(file, real(backend.getSettings().worktreesDir));
  return [...new Set([...around.map((t) => t.id), ...(file.match(ID) ?? []).map((id) => id.toLowerCase()), ...backend.questionImages.originOf(file), ...(left ? [UNKNOWN_OWNER] : [])])];
}
