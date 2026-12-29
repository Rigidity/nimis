import type { Thread } from "@shared/types";
import type { DesktopDirectory } from "@shared/desktop";
import type { View } from "./App";

/** Where Nimis opens. */
export const START: View = { kind: "dashboard" };

/**
 * A reload brings back the thread that was open, once the threads have loaded, unless the user already
 * went somewhere else. `reopen` is that thread's id while it's still awaited, and null after.
 */
export function reopened(view: View, reopen: string, threads: readonly Pick<Thread, "id">[], loaded: boolean): { view: View; reopen: string | null } {
  if (threads.some((t) => t.id === reopen)) return { view: view === START ? { kind: "thread", threadId: reopen } : view, reopen: null };
  return { view, reopen: loaded ? null : reopen };
}

/** Where to go when the open thread or project is deleted: the dashboard for a thread opened from it, else the sidebar (with the dashboard beside it, given room). */
export const afterDeletion = (view: View): View => ({ kind: ((view.kind === "thread" || view.kind === "peer") && view.from) || "empty" });

/** The project ⌘N starts a thread in from a linked computer's page: that page's, there, if one can be started in it. */
export function projectBeside({ id, create }: Pick<Extract<View, { kind: "peer" }>, "id" | "create">, { control, threads, projects }: Pick<DesktopDirectory, "control" | "threads" | "projects">): string | undefined {
  const project = create ? id : threads.find((t) => t.id === id)?.projectId;
  return control ? projects.find((p) => p.id === project && !p.assistant)?.id : undefined;
}
