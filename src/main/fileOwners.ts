import { existsSync, realpathSync } from "node:fs";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { withinFolder } from "./insideFolder";

/** A thread's id, wherever it's named. */
export const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/** An owner that can't be told, which counts as hidden while any thread is. */
export const UNKNOWN_OWNER = "unknown";

/**
 * The threads a file belongs to, or UNKNOWN_OWNER among them:
 * - those with a folder around it that only they work in
 * - any its path names, as that of what Nimis keeps for a thread does
 * - those an image Nimis keeps was copied from
 * - unknown in a worktree no thread has now, as a deleted thread's may have been hidden
 * - unknown by a path that opens but can't be resolved, such as a Mac's /.vol
 *
 * `asking` is the thread it's read for, whose folder others can share. Takes any spelling of a path.
 */
export function fileOwners(backend: Backend, store: Store, path: string, asking: string): string[] {
  const resolved = (p: string) => {
    try { return realpathSync.native(p); } catch { return null; }
  };
  // One that's gone goes by its name.
  const real = (p: string) => resolved(p) ?? p;
  const at = resolved(path);
  const file = at ?? path;
  const unresolved = !at && existsSync(path);
  const self = backend.getThread(asking);
  const shared = [...backend.listProjects().map((p) => p.path), self?.worktreePath ?? self?.cwd].flatMap((p) => (p ? [real(p)] : []));
  const around = store.listThreads(undefined, true).filter((t) => {
    const folder = t.worktreePath ?? t.cwd;
    return !!folder && (!!t.worktreePath || !shared.includes(real(folder))) && withinFolder(file, real(folder));
  });
  const left = !around.some((t) => t.worktreePath) && withinFolder(file, real(backend.getSettings().worktreesDir));
  return [...new Set([...around.map((t) => t.id), ...(file.match(ID) ?? []).map((id) => id.toLowerCase()), ...backend.questionImages.originOf(file), ...(left || unresolved ? [UNKNOWN_OWNER] : [])])];
}
