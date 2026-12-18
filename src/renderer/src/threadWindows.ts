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

/**
 * Which threads have windows of their own. Kept here, one object per change: the bridge copies what it
 * returns, and useSyncExternalStore needs the same object back until the state changes.
 */
let state: ThreadWindowsState = (typeof window === "undefined" ? undefined : window.threadWindows?.current()) ?? { open: [] };
const listeners = new Set<() => void>();
export function setThreadWindows(next: ThreadWindowsState): void {
  state = next;
  for (const listener of listeners) listener();
}
if (typeof window !== "undefined") window.threadWindows?.subscribe(setThreadWindows);
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const threadWindowsState = () => state;

/** Which threads have windows of their own. */
export function useThreadWindows(): ThreadWindowsState {
  return useSyncExternalStore(subscribe, threadWindowsState);
}

/** Whether the thread shows in a window other than this one. */
export function openElsewhere(current: ThreadWindowsState, threadId: string, pinned = windowThread): boolean {
  return pinned !== threadId && current.open.includes(threadId);
}

/**
 * Whether this window chimes for a thread needing the user: each thread is one window's, its own
 * window's while it has one, else the main window's. Not while it's in front of the user.
 */
export function chimesFor(threadId: string, inFront: boolean, current: ThreadWindowsState, pinned = windowThread): boolean {
  const mine = pinned ? threadId === pinned : !current.open.includes(threadId);
  return mine && !inFront;
}

/** Opens the thread in a window of its own, or brings that window forward. */
export function openThreadWindow(threadId: string): Promise<void> {
  return window.threadWindows?.open(threadId) ?? Promise.resolve();
}
