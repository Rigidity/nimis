// How much disk Nimis uses: each thread's worktree and images, and everything else it keeps (the
// database, voice models, relaunch builds and the app's own caches). Measuring a big tree such as
// node_modules or target takes seconds, so sizes are measured in the background, a few at a time,
// and cached; getStorage answers at once with what's known and the UI asks again until it's all in.
// Nothing here deletes anything.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { StorageBucket, StorageBucketId, StorageSize, WorktreeSize } from "@shared/types";
import { du, duSizes } from "./disk";
import { THEME_IMAGES_DIR } from "./themeImages";

/** How long a measurement is good for before asking for it measures it again. */
const STORAGE_MAX_AGE_MS = 10 * 60_000;

/** How many folders are measured at once. */
const MEASURE_AT_ONCE = 2;

/**
 * How long after the last time a view asked for it a waiting measurement is dropped: a view asks again
 * every second or two while it's open, so one that's gone quiet has been closed.
 */
const ABANDON_MS = 10_000;

interface Entry<T> {
  /** The latest successful measurement, or null before the first. */
  value: T | null;
  /** When `value` was measured. */
  measuredAt: number | null;
  /** When the latest attempt finished, successful or not: what staleness goes by, so a failure isn't retried at once. */
  attemptedAt: number;
  /** Why the latest attempt failed, or null when it didn't. */
  error: string | null;
}

/** A cached measurement, as getStorage sees it. */
export interface Cached<T> {
  value: T | null;
  measuredAt: number | null;
  /** Being measured now, or waiting its turn. */
  measuring: boolean;
  /** The latest attempt failed (any value is from an earlier one). */
  failed: boolean;
}

/**
 * Measurements by key, each taken in the background when it's asked for and missing or older than
 * `maxAgeMs`, at most `concurrency` at a time. `get` never waits for a measurement; `measure` does.
 */
export class SizeCache {
  private entries = new Map<string, Entry<unknown>>();
  private waiting: { key: string; measure: () => Promise<unknown>; done: () => void; awaited: boolean }[] = [];
  /** When each key was last asked for, so measurements no view wants any more are dropped. */
  private wantedAt = new Map<string, number>();
  /** Each key being measured or waiting its turn, with what resolves when it's done. */
  private pending = new Map<string, Promise<void>>();
  private running = 0;
  /** Keys being measured that were forgotten meanwhile. */
  private outdated = new Set<string>();

  constructor(
    private now: () => number,
    private maxAgeMs = STORAGE_MAX_AGE_MS,
    private concurrency = MEASURE_AT_ONCE,
    private abandonMs = ABANDON_MS,
  ) {}

  /**
   * What's known about `key`. With `want`, measures it in the background if it's missing or stale, or,
   * with `refresh`, unless it's being measured already. Without `want`, only reads the cache.
   */
  get<T>(key: string, measure: () => Promise<T>, { want = true, refresh = false }: { want?: boolean; refresh?: boolean } = {}): Cached<T> {
    if (want) void this.start(key, measure, refresh, false);
    const entry = this.entries.get(key) as Entry<T> | undefined;
    return { value: entry?.value ?? null, measuredAt: entry?.measuredAt ?? null, measuring: this.pending.has(key), failed: entry?.error != null };
  }

  /**
   * `key`'s size, measured now if it's missing, stale or `refresh` is set, else from the cache; waits
   * for a measurement already on its way. Throws if the measurement fails.
   */
  async measure<T>(key: string, measure: () => Promise<T>, refresh = false): Promise<T> {
    // Again if it was forgotten while being measured.
    do await this.start(key, measure, refresh, true);
    while (!this.entries.has(key));
    const entry = this.entries.get(key) as Entry<T> | undefined;
    if (!entry || entry.error !== null || entry.value === null) throw new Error(entry?.error ?? "It couldn't be measured.");
    return entry.value;
  }

  /** Drops every entry but `keep`'s, so folders that are gone don't stay cached. */
  retain(keep: Set<string>): void {
    for (const key of this.entries.keys()) if (!keep.has(key) && !this.pending.has(key)) this.entries.delete(key);
    for (const key of this.wantedAt.keys()) if (!keep.has(key) && !this.pending.has(key)) this.wantedAt.delete(key);
  }

  /** Drops what's known about `key`, which just changed, with any measurement of it already under way. */
  forget(key: string): void {
    this.entries.delete(key);
    if (this.pending.has(key)) this.outdated.add(key);
  }

  /** Resolves when nothing is being measured or waiting to be; for tests. */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all(this.pending.values());
  }

  /**
   * Queues `key` unless it's fresh (and not `refresh`) or already queued; resolves when it's measured,
   * or dropped. One asked for again while it waits goes to the front, so the view that's open comes first.
   * `awaited` (a caller waiting on the result) keeps it from being dropped.
   */
  private start(key: string, measure: () => Promise<unknown>, refresh: boolean, awaited: boolean): Promise<void> {
    this.wantedAt.set(key, this.now());
    const pending = this.pending.get(key);
    if (pending) {
      const i = this.waiting.findIndex((w) => w.key === key);
      if (i >= 0) {
        const [waiting] = this.waiting.splice(i, 1);
        waiting.awaited ||= awaited;
        this.waiting.unshift(waiting);
      }
      return pending;
    }
    const entry = this.entries.get(key);
    if (entry && !refresh && this.now() - entry.attemptedAt < this.maxAgeMs) return Promise.resolve();
    const done = new Promise<void>((resolve) => this.waiting.push({ key, measure, done: resolve, awaited }));
    this.pending.set(key, done);
    this.next();
    return done;
  }

  private next(): void {
    while (this.running < this.concurrency && this.waiting.length) {
      const { key, measure, done, awaited } = this.waiting.shift()!;
      // No view has asked for it lately: it was closed, so don't spend minutes of du on it.
      if (!awaited && this.now() - (this.wantedAt.get(key) ?? 0) > this.abandonMs) {
        this.pending.delete(key);
        this.outdated.delete(key);
        done();
        continue;
      }
      this.running++;
      void measure()
        .then(
          (value) => {
            const now = this.now();
            this.entries.set(key, { value, measuredAt: now, attemptedAt: now, error: null });
          },
          (err) => {
            const previous = this.entries.get(key);
            this.entries.set(key, {
              value: previous?.value ?? null,
              measuredAt: previous?.measuredAt ?? null,
              attemptedAt: this.now(),
              error: err instanceof Error ? err.message : String(err),
            });
          },
        )
        .finally(() => {
          this.running--;
          if (this.outdated.delete(key)) this.entries.delete(key);
          this.pending.delete(key);
          done();
          this.next();
        });
    }
  }
}

/**
 * A cached measurement as a StorageSize, through `bytes` for what to count of it: nothing counted
 * while it has never been measured, and partial when the latest attempt failed.
 */
export function storageSize<T>(cached: Cached<T>, bytes: (value: T) => WorktreeSize = (value) => value as WorktreeSize): StorageSize {
  const size = cached.value === null ? null : bytes(cached.value);
  return {
    bytes: size?.bytes ?? 0,
    buildBytes: size?.buildBytes ?? 0,
    measuring: cached.measuring,
    partial: size === null || cached.failed,
    failed: cached.failed,
    measuredAt: cached.measuredAt,
  };
}

/** What Nimis's data folder holds, in bytes (see measureDataDir). */
export interface DataDirSize {
  database: number;
  /** All threads' images and attachments, and themes' background images. */
  images: number;
  /** Each thread's, by thread id. */
  imagesByThread: Record<string, number>;
  /** Voice input's whisper models (models/, without read-aloud). */
  voice: number;
  /** Read aloud's Kokoro model (models/read-aloud). */
  readAloud: number;
  /** Everything else: Electron's caches, the browser pane's cookies and storage, settings files. */
  app: number;
}

/**
 * Measures Nimis's data folder with one `du`, split into the parts it holds. Folders in `skip` (the
 * worktrees folder or a project, when they're inside it, as in the sandbox) are left out: they're
 * counted elsewhere.
 */
export async function measureDataDir(dir: string, skip: string[]): Promise<DataDirSize> {
  return splitDataDir(duSizes(await du(dir, 2), dir), dir, skip, databaseBytes(dir));
}

/** How much the database takes: nimis.db with its -wal and -shm files and the copies kept before migrations. */
function databaseBytes(dir: string): number {
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("nimis.db")) continue;
    try {
      const stat = statSync(join(dir, name));
      if (stat.isFile()) bytes += stat.blocks * 512;
    } catch {
      // Gone since it was listed (the -shm file, say).
    }
  }
  return bytes;
}

/** Splits the sizes of the data folder's folders (see duSizes) into a DataDirSize; see measureDataDir. */
export function splitDataDir(sizes: Map<string, number>, dir: string, skip: string[], database: number): DataDirSize {
  const total = sizes.get("") ?? 0;
  const models = sizes.get("models") ?? 0;
  const readAloud = sizes.get(join("models", "read-aloud")) ?? 0;
  const images = (sizes.get("images") ?? 0) + (sizes.get(THEME_IMAGES_DIR) ?? 0);
  const imagesByThread: Record<string, number> = {};
  for (const [rel, bytes] of sizes) {
    const parts = rel.split(sep);
    if (parts.length === 2 && parts[0] === "images") imagesByThread[parts[1]] = bytes;
  }
  // The outermost of the skipped folders du listed (within two levels), so none is taken away twice.
  const skipped = [...new Set(skip.map((p) => relative(dir, p)).filter((rel) => rel && !rel.startsWith("..") && sizes.has(rel)))];
  const outermost = skipped.filter((rel) => !skipped.some((other) => other !== rel && rel.startsWith(other + sep)));
  const skippedBytes = outermost.reduce((n, rel) => n + sizes.get(rel)!, 0);
  return {
    database,
    images,
    imagesByThread,
    voice: Math.max(0, models - readAloud),
    readAloud,
    app: Math.max(0, total - database - images - models - skippedBytes),
  };
}

/**
 * The git checkouts directly inside each project's folder in the worktrees folder, where Nimis puts
 * worktrees: folders with a .git, so other folders that happen to be there (a project kept in the
 * worktrees folder, say) aren't taken for worktrees.
 */
export function worktreeFolders(worktreesDir: string): string[] {
  if (!existsSync(worktreesDir)) return [];
  const folders: string[] = [];
  for (const project of safeDirs(worktreesDir)) {
    for (const name of safeDirs(join(worktreesDir, project))) {
      const path = join(worktreesDir, project, name);
      if (existsSync(join(path, ".git"))) folders.push(path);
    }
  }
  return folders;
}

function safeDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** What each bucket is, for the UI. */
const BUCKETS: Record<StorageBucketId, { label: string; description: string }> = {
  worktrees: { label: "Thread worktrees", description: "Each worktree thread's checkout, with its installed dependencies and build output." },
  orphans: { label: "Other worktree folders", description: "Folders in the worktrees folder that no thread uses: worktrees left behind by deleted threads, say." },
  images: { label: "Images and attachments", description: "Screenshots and images from tool calls, files attached to messages, and themes' backgrounds. Deleted with their thread or theme." },
  database: { label: "Database", description: "Threads, their messages and tool calls, settings and schedules." },
  voice: { label: "Voice input models", description: "The whisper models voice input transcribes with, downloaded the first time it's used." },
  "read-aloud": { label: "Read aloud model", description: "The Kokoro voice model replies are read with, downloaded the first time it's used." },
  relaunch: { label: "Relaunch builds", description: "Builds of Nimis that threads relaunched into, with their dependencies." },
  assistant: { label: "Assistant home", description: "The assistant's own folder: its notes and briefing." },
  app: { label: "App data and caches", description: "Electron's caches and the browser pane's cookies, storage and cache." },
};

/** A bucket of what Nimis keeps, labeled and described. */
export function bucket(id: StorageBucketId, path: string | null, size: StorageSize): StorageBucket {
  return { id, ...BUCKETS[id], path, size };
}
