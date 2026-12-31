// What's new on a PR a thread is implementing, between two looks at GitHub (failed checks, review
// comments, a request for changes), and the message nimis sends the thread about it, when
// Settings.notifyPrActivity is on. Pure functions, so they're tested on their own.

import type { PrStatus } from "@shared/types";
import type { PrActivity } from "@shared/notices";

export { NIMIS_NOTE } from "@shared/watchNote";
export { prActivityMessage, reviewPushMessage, type PrActivity } from "@shared/notices";

/** Whether a status's failed checks are ready to tell: they failed, and nothing is still running. */
const settledFailures = (s: PrStatus) => s.running === 0 && s.failed.length > 0 && (s.checks !== "pending" || s.failed.some(c => !c.cancelled));

export function reportableFailures(s: PrStatus) {
  const failures = s.failed.filter(c => !c.cancelled);
  return failures.length ? failures : s.failed;
}

const checkKey = (c: PrStatus["failed"][number]) => JSON.stringify([c.name, !!c.cancelled]);

/**
 * What's new between two statuses of the same PR, or null if nothing worth telling the thread. The
 * first status nimis sees (`before` null) is only a starting point: nimis can't tell what the thread
 * already knows about, so it says nothing. Failed checks are told once every check on the commit has
 * finished, all together, rather than in a turn for each as it fails; ones told about already (the
 * same commit had finished failing them before) aren't told again.
 */
export function prActivity(before: PrStatus | null, after: PrStatus | null): PrActivity | null {
  if (!before || !after) return null;
  const told = settledFailures(before) && after.head === before.head ? new Set(before.failed.map(checkKey)) : new Set<string>();
  const failed = settledFailures(after) ? reportableFailures(after).filter((c) => !told.has(checkKey(c))) : [];
  const newThreads = Math.max(0, after.unresolved - before.unresolved);
  const changesRequested = after.review === "changes-requested" && before.review !== "changes-requested";
  return failed.length || newThreads || changesRequested ? { failed, newThreads, changesRequested, conflicts: false } : null;
}

/**
 * `after`, keeping what `before` knew about conflicts while GitHub is still working them out (it
 * answers UNKNOWN for a while after the base or head moves), so an UNKNOWN in between isn't a change.
 */
export function withKnownConflicts(before: PrStatus | null | undefined, after: PrStatus): PrStatus {
  return after.conflicts == null && before?.conflicts != null ? { ...after, conflicts: before.conflicts } : after;
}

/** Ignore ordering, URLs and log excerpts that can change between looks. */
function ciResult(status: PrStatus): string | undefined {
  if (status.running || !status.checks || status.checks === "pending") return undefined;
  return JSON.stringify([status.checks, reportableFailures(status).map(c => c.cancelled ? [c.name, !!status.incompleteChecks] : c.name).sort()]);
}

/** Persist the last outcome through a pending interval, never across commits. */
export function withPreviousCI(before: PrStatus | null | undefined, after: PrStatus): PrStatus {
  if (!before || !after.head || before.head !== after.head || ciResult(after)) return after;
  const previousCI = ciResult(before) ?? before.previousCI;
  return previousCI ? { ...after, previousCI } : after;
}

export function ciChanged(before: PrStatus, after: PrStatus): boolean {
  const result = ciResult(after);
  return !!result && (before.head !== after.head || result !== (ciResult(before) ?? before.previousCI));
}

export function reviewChanged(before: PrStatus, after: PrStatus): boolean {
  return before.review !== after.review || after.unresolved > before.unresolved || (before.unresolved > 0 && !after.unresolved);
}
