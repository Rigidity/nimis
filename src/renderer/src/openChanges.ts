// Opening a thread's changes from outside its view, which owns its panels: the dashboard asks here
// before it opens the thread, and the thread's view shows them once it's ready.

import { useEffect } from "react";

let wanted: { threadId: string; pr: string } | null = null;

/** Shows a PR's changes when its thread's view next opens. `pr` is the thread's own link to it. */
export function openChanges(threadId: string, pr: string): void {
  wanted = { threadId, pr };
}

/** Calls `show` if a PR's changes were asked for in this thread. With null, the view isn't ready to, and the request waits. */
export function useOpenChanges(threadId: string | null, show: (pr: string) => void): void {
  useEffect(() => {
    if (threadId === null || wanted?.threadId !== threadId) return;
    const { pr } = wanted;
    wanted = null;
    show(pr);
  }, [threadId]);
}
