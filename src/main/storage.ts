// How much disk Nimis uses: each thread's worktree and images, and everything else it keeps (the
// database, voice models, relaunch builds and the app's own caches). Measuring a big tree such as
// node_modules or target takes seconds, so sizes are measured in the background, a few at a time,
// and cached; getStorage answers at once with what's known and the UI asks again until it's all in.
// Nothing here deletes anything.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { StorageBucket, StorageBucketId, StorageSize, WorktreeSize } from "@shared/types";

export { addSizes, NO_SIZE } from "@shared/storageSize";

const run = promisify(execFile);

/** How long a measurement is good for before asking for it measures it again. */
export const STORAGE_MAX_AGE_MS = 10 * 60_000;

/** How many folders are measured at once. */
const MEASURE_AT_ONCE = 2;

/** How long measuring Nimis's data folder may take before it's given up on. */
const DU_TIMEOUT_MS = 5 * 60_000;

interface Entry<T> {
  value: T | null;
  /** When the latest measurement (or failed attempt) finished, or null before the first. */
  measuredAt: number | null;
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
 * `maxAgeMs`, at most `concurrency` at a time. Reading never waits for a measurement.
 */
export class SizeCache {
  private entries = new Map<string, Entry<unknown>>();
  private waiting: { key: string; measure: () => Promise<unknown> }[] = [];
  private pending = new Set<string>();
  private running = 0;

  constructor(
    private now: () => number,
    private maxAgeMs = STORAGE_MAX_AGE_MS,
    private concurrency = MEASURE_AT_ONCE,
  ) {}

  /**
   * What's known about `key`. With `want`, measures it in the background if it's missing or stale, or,
   * with `refresh`, unless it's being measured already. Without `want`, only reads the cache.
   */
  get<T>(key: string, measure: () => Promise<T>, { want = true, refresh = false }: { want?: boolean; refresh?: boolean } = {}): Cached<T> {
    const entry = this.entries.get(key) as Entry<T> | undefined;
    const stale = !entry || entry.measuredAt === null || this.now() - entry.measuredAt >= this.maxAgeMs;
    if (want && (stale || refresh) && !this.pending.has(key)) this.queue(key, measure);
    return {
      value: entry?.value ?? null,
      measuredAt: entry?.value != null ? entry.measuredAt : null,
      measuring: this.pending.has(key),
      failed: entry?.error != null,
    };
  }

  /** Drops every entry but `keep`'s, so folders that are gone don't stay cached. */
  retain(keep: Set<string>): void {
    for (const key of this.entries.keys()) if (!keep.has(key) && !this.pending.has(key)) this.entries.delete(key);
  }

  /** Resolves when nothing is being measured or waiting to be; for tests. */
  async idle(): Promise<void> {
    while (this.pending.size) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private queue(key: string, measure: () => Promise<unknown>): void {
    this.pending.add(key);
    this.waiting.push({ key, measure });
    this.next();
  }

  private next(): void {
    while (this.running < this.concurrency && this.waiting.length) {
      const { key, measure } = this.waiting.shift()!;
      this.running++;
      void measure()
        .then(
          (value) => this.entries.set(key, { value, measuredAt: this.now(), error: null }),
          (err) => {
            const previous = this.entries.get(key);
            this.entries.set(key, { value: previous?.value ?? null, measuredAt: this.now(), error: err instanceof Error ? err.message : String(err) });
          },
        )
        .finally(() => {
          this.running--;
          this.pending.delete(key);
          this.next();
        });
    }
  }
}

/** A measured size as a StorageSize: nothing counted yet while it has never been measured. */
export function storageSize(cached: Cached<WorktreeSize>): StorageSize {
  return {
    bytes: cached.value?.bytes ?? 0,
    buildBytes: cached.value?.buildBytes ?? 0,
    measuring: cached.measuring,
    partial: cached.value === null,
    measuredAt: cached.measuredAt,
  };
}

/** What Nimis's data folder holds, in bytes (see measureDataDir). */
export interface DataDirSize {
  database: number;
  /** All threads' images and attachments. */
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
  let stdout: string;
  try {
    ({ stdout } = await run("du", ["-k", "-d", "2", dir], { maxBuffer: 64 * 1024 * 1024, timeout: DU_TIMEOUT_MS }));
  } catch (err) {
    // du exits 1 when it can't read some of the folder (a socket, a file being written), but lists the rest.
    const e = err as { code?: unknown; stdout?: string };
    if (e.code !== 1 || typeof e.stdout !== "string" || !e.stdout) throw err;
    stdout = e.stdout;
  }
  return splitDataDir(stdout, dir, skip, databaseBytes(dir));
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

/** Splits `du -k -d 2 <dir>` output into a DataDirSize; see measureDataDir. */
export function splitDataDir(output: string, dir: string, skip: string[], database: number): DataDirSize {
  const kib = new Map<string, number>();
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const size = Number(line.slice(0, tab));
    if (Number.isFinite(size)) kib.set(relative(dir, line.slice(tab + 1)), size * 1024);
  }
  const total = kib.get("") ?? 0;
  const models = kib.get("models") ?? 0;
  const readAloud = kib.get(join("models", "read-aloud")) ?? 0;
  const images = kib.get("images") ?? 0;
  const imagesByThread: Record<string, number> = {};
  for (const [rel, bytes] of kib) {
    const parts = rel.split(sep);
    if (parts.length === 2 && parts[0] === "images") imagesByThread[parts[1]] = bytes;
  }
  // The outermost of the skipped folders du listed (within two levels), so none is taken away twice.
  const skipped = [...new Set(skip.map((p) => relative(dir, p)).filter((rel) => rel && !rel.startsWith("..") && kib.has(rel)))];
  const outermost = skipped.filter((rel) => !skipped.some((other) => other !== rel && rel.startsWith(other + sep)));
  const skippedBytes = outermost.reduce((n, rel) => n + kib.get(rel)!, 0);
  return {
    database,
    images,
    imagesByThread,
    voice: Math.max(0, models - readAloud),
    readAloud,
    app: Math.max(0, total - database - images - models - skippedBytes),
  };
}

/** The folders directly inside each project's folder in the worktrees folder: where Nimis puts worktrees. */
export function worktreeFolders(worktreesDir: string): string[] {
  if (!existsSync(worktreesDir)) return [];
  const folders: string[] = [];
  for (const project of safeDirs(worktreesDir)) for (const name of safeDirs(join(worktreesDir, project))) folders.push(join(worktreesDir, project, name));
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
export const BUCKETS: Record<StorageBucketId, { label: string; description: string }> = {
  worktrees: { label: "Thread worktrees", description: "Each worktree thread's checkout, with its installed dependencies and build output." },
  orphans: { label: "Other worktree folders", description: "Folders in the worktrees folder that no thread uses: worktrees left behind by deleted threads, say." },
  images: { label: "Images and attachments", description: "Screenshots and images from tool calls, and files attached to messages. Deleted with their thread." },
  database: { label: "Database", description: "Threads, their messages and tool calls, settings and schedules." },
  voice: { label: "Voice input models", description: "The whisper models voice input transcribes with, downloaded the first time it's used." },
  "read-aloud": { label: "Read aloud model", description: "The Kokoro voice model replies are read with, downloaded the first time it's used." },
  relaunch: { label: "Relaunch builds", description: "Builds of Nimis that threads relaunched into, with their dependencies." },
  assistant: { label: "Assistant home", description: "The assistant's own folder: its notes and briefing." },
  app: { label: "App data and caches", description: "Electron's caches and the browser pane's cookies, storage and cache." },
};

export function bucket(id: StorageBucketId, path: string | null, size: StorageSize): StorageBucket {
  return { id, ...BUCKETS[id], path, size };
}
