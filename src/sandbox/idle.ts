// Stops a sandbox nobody is using. Agents often start one detached from their shell and never kill it.
// Kept apart from server.ts, which starts a server on import, so it can be tested.

/** How long a sandbox must have gone unused. */
export const IDLE_STOP_MS = 30 * 60_000;
const CHECK_MS = 60_000;

/**
 * Calls `stop` once, after `inUse` has been false at every check, and `used` not called, for `IDLE_STOP_MS`.
 * Timed by performance.now(), which setting the clock doesn't change.
 */
export function stopWhenIdle(inUse: () => boolean, stop: () => void): { used(): void } {
  let usedAt = performance.now();
  const used = () => {
    usedAt = performance.now();
  };
  const timer = setInterval(() => {
    if (inUse()) return used();
    if (performance.now() - usedAt < IDLE_STOP_MS) return;
    clearInterval(timer);
    stop();
  }, CHECK_MS);
  timer.unref();
  return { used };
}
