import type { BuildOutputThread, Project, StorageBucket, StorageReport, StorageSize, ThreadStorage } from "@shared/types";
import { addSizes } from "@shared/storageSize";
import { fileSize } from "./attachmentFiles";
import { timeAgoPhrase } from "./time";

// What the storage views show, worked out apart from React so it can be tested.

/** How often a view asks again while sizes are being measured. */
export const STORAGE_POLL_MS = 1500;

/**
 * A size as the views show it: "1.2 GB"; "Calculating…" while nothing of it is counted yet; "1.2 GB+"
 * while some of it isn't counted yet (or couldn't be); "Couldn't measure" when none of it could be.
 */
export function sizeLabel(size: StorageSize): string {
  if (size.partial && size.bytes === 0) {
    if (size.measuring) return "Calculating…";
    if (size.measuredAt === null) return size.failed ? "Couldn't measure" : "Unknown";
  }
  return `${fileSize(size.bytes)}${size.partial ? "+" : ""}`;
}

/**
 * "Measured just now", "Measured 5m ago", or "Calculating…" while it's being measured again; says so
 * when some of it couldn't be measured. Null before anything is measured: the size says it then.
 */
export function measuredLabel(size: StorageSize): string | null {
  if (size.measuredAt === null) return size.failed && !size.measuring ? "Couldn't be measured" : null;
  const when = size.measuring ? "Calculating…" : `Measured ${timeAgoPhrase(size.measuredAt)}`;
  return size.failed && !size.measuring ? `${when} · some of it couldn't be measured` : when;
}

/** How much of `size` is build output and dependencies, as a phrase, or null when none is. */
export function buildLabel(size: StorageSize): string | null {
  return size.buildBytes > 0 ? `${fileSize(size.buildBytes)} build output and dependencies` : null;
}

/** Each bucket's share of the total, for the bar: the ones with anything in them, largest first. */
export function bucketShares(buckets: StorageBucket[]): { bucket: StorageBucket; percent: number }[] {
  const total = buckets.reduce((n, b) => n + b.size.bytes, 0);
  if (total === 0) return [];
  return buckets.filter((b) => b.size.bytes > 0).map((bucket) => ({ bucket, percent: (bucket.size.bytes / total) * 100 }));
}

/** Each project's threads' storage together, largest first; projects with no threads left out. */
export function projectTotals(threads: ThreadStorage[], projects: Project[]): { project: Project; threads: number; size: StorageSize }[] {
  return projects
    .map((project) => {
      const own = threads.filter((t) => t.projectId === project.id);
      return { project, threads: own.length, size: addSizes(own.map((t) => t.total)) };
    })
    .filter((p) => p.threads > 0)
    .sort((a, b) => b.size.bytes - a.size.bytes);
}

/** The threads that take the most, up to `limit`, leaving out ones that take nothing measurable. */
export function largestThreads(threads: ThreadStorage[], limit: number): ThreadStorage[] {
  return threads.filter((t) => t.total.bytes > 0 || t.total.measuring).slice(0, limit);
}

/** The buckets worth listing: leaves out ones measured as empty (voice models never downloaded, say). */
export function visibleBuckets(buckets: StorageBucket[]): StorageBucket[] {
  return buckets.filter((b) => b.size.bytes > 0 || b.size.partial);
}

/** The report with nothing in it being measured: for when asking for a newer one failed, so nothing spins for good. */
export function stopMeasuring(report: StorageReport): StorageReport {
  const stop = (size: StorageSize): StorageSize => ({ ...size, measuring: false });
  return {
    threads: report.threads.map((t) => ({ ...t, worktree: t.worktree && stop(t.worktree), images: stop(t.images), total: stop(t.total) })),
    buckets: report.buckets.map((b) => ({ ...b, size: stop(b.size) })),
    total: stop(report.total),
  };
}

/** The threads to list with build output, the most first, including ones it couldn't be measured for. */
export function withBuildOutput(threads: BuildOutputThread[]): BuildOutputThread[] {
  return threads.filter((t) => t.size.bytes > 0 || (t.size.failed && !t.size.measuring)).sort((a, b) => b.size.bytes - a.size.bytes);
}

/** The ones "Clear all" clears. */
export function clearable(threads: BuildOutputThread[]): BuildOutputThread[] {
  return threads.filter((t) => t.blocked === null);
}
