import { useSyncExternalStore } from "react";

/**
 * Threads in windows of their own (desktop only; see openThreadWindow in src/main/index.ts). A thread's
 * window loads the app with `?thread=<id>`: it shows only that thread, and sends anything else it
 * opens to the main window. While a thread has its own window, the main window shows a note in its
 * place, so a thread (its composer, queue editor, browser page and read-aloud) is only ever live in one
 * window.
 */

/** The thread this window is pinned to, or null in the main window (and over HTTP, which has no such windows). */
export function pinnedThread(search: string, desktop: boolean): string | null {
  if (!desktop) return null;
  return new URLSearchParams(search).get("thread") || null;
}

/** This window's pinned thread, read once: a window never changes thread. */
export const windowThread = typeof window === "undefined" ? null : pinnedThread(window.location.search, !!window.threadWindows);

const NONE: ThreadWindowsState = { open: [], focused: null };
const subscribe = (listener: () => void) => window.threadWindows?.subscribe(listener) ?? (() => {});
// The bridge copies what it returns, so keep one object while the state stays the same.
let snapshot = NONE;
let snapshotKey = JSON.stringify(NONE);
function current(): ThreadWindowsState {
  const state = window.threadWindows?.current() ?? NONE;
  const key = JSON.stringify(state);
  if (key !== snapshotKey) [snapshot, snapshotKey] = [state, key];
  return snapshot;
}

/** Which threads have windows of their own, and which of those has the focus. */
export function useThreadWindows(): ThreadWindowsState {
  return useSyncExternalStore(subscribe, current);
}

/** Whether the thread shows in a window other than this one. */
export function openElsewhere(state: ThreadWindowsState, threadId: string): boolean {
  return windowThread !== threadId && state.open.includes(threadId);
}

/** Opens the thread in a window of its own, or brings that window forward. */
export function openThreadWindow(threadId: string): Promise<void> {
  return window.threadWindows?.open(threadId) ?? Promise.resolve();
}
