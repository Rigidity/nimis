import type { Project, StorageBucket, StorageSize, ThreadStorage } from "@shared/types";
import { addSizes } from "@shared/storageSize";
import { fileSize } from "./attachmentFiles";
import { timeAgoPhrase } from "./time";

// What the storage views show, worked out apart from React so it can be tested.

/** How often a view asks again while sizes are being measured. */
export const STORAGE_POLL_MS = 1500;

/**
 * A size as the views show it: "1.2 GB"; "Calculating…" before anything is measured; "1.2 GB+" while
 * some of it isn't counted yet (or couldn't be); "Unknown" when nothing could be measured.
 */
export function sizeLabel(size: StorageSize): string {
  if (size.partial && size.measuredAt === null && size.bytes === 0) return size.measuring ? "Calculating…" : "Unknown";
  return `${fileSize(size.bytes)}${size.partial ? "+" : ""}`;
}

/** "Measured just now", "Measured 5m ago", or "Calculating…" while it's being measured again. */
export function measuredLabel(size: StorageSize): string | null {
  if (size.measuring) return "Calculating…";
  return size.measuredAt === null ? null : `Measured ${timeAgoPhrase(size.measuredAt)}`;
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
