import { setTimeout as delay } from "node:timers/promises";

/** How long the rest of an exited process's output is waited for. */
const GRACE_MS = 200;

/**
 * Resolves once `closed` does, when the output of a process that has exited has all been read. A process
 * can exit before that. Something it started can also keep the output open for good, so it's only
 * waited for a moment.
 */
export async function outputRead(closed: Promise<unknown> | undefined): Promise<void> {
  // After a stall that moment can be over before anything was read, so what's there is read after it too.
  const grace = delay(GRACE_MS).then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  await Promise.race([closed, grace]);
}
