/** Rechecks at most this often, as focus and visibility events often come together. */
const RECHECK_GAP_MS = 30_000;

/**
 * Calls `refresh` when the window comes back into view or focus (as after the Mac wakes), at most
 * every RECHECK_GAP_MS. Asking the backend for usage reads it again when it has gone stale; the fresh
 * figures follow as usage-updated. Returns a function that stops.
 */
export function recheckUsageOnFocus(refresh: () => void, now: () => number = Date.now): () => void {
  let last = now();
  const recheck = () => {
    if (document.hidden || now() - last < RECHECK_GAP_MS) return;
    last = now();
    refresh();
  };
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", recheck);
  return () => {
    window.removeEventListener("focus", recheck);
    document.removeEventListener("visibilitychange", recheck);
  };
}
