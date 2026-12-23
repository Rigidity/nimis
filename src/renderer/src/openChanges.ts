// Opening a thread's changes from outside its view, which owns its panels: the review queue asks here,
// and the thread's view shows them once it's on screen.

import { useEffect, useRef } from "react";

let wanted: string | null = null;
const views = new Set<() => void>();

/** Shows the thread's changes in its view: now if it's on screen, or when it's next opened. */
export function openChanges(threadId: string): void {
  wanted = threadId;
  for (const take of views) take();
}

/** Calls `show` when this thread's changes are asked for. With null, the view isn't ready to, and a request waits. */
export function useOpenChanges(threadId: string | null, show: () => void): void {
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => {
    const take = () => {
      if (threadId === null || wanted !== threadId) return;
      wanted = null;
      latest.current();
    };
    views.add(take);
    take();
    return () => void views.delete(take);
  }, [threadId]);
}
