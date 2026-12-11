import { execFile } from "node:child_process";
import { basename, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { WorktreeSize } from "@shared/types";

const run = promisify(execFile);

/** Folders of build output and installed dependencies, counted apart from the rest of a worktree's size. */
export const BUILD_FOLDERS = new Set(["node_modules", "target", ".next", ".turbo", ".venv", ".gradle"]);

/** How deep under a worktree build folders are looked for: deep enough for packages/<name>/node_modules. */
const BUILD_DEPTH = 3;

/** How long measuring one worktree may take before it's given up on. */
const DU_TIMEOUT_MS = 5 * 60_000;

/**
 * How much disk a folder takes, and how much of that is build folders (see BUILD_FOLDERS) within
 * BUILD_DEPTH levels of it, not counting one inside another. Uses `du`, which doesn't follow symlinks.
 */
export async function measureFolder(path: string, signal?: AbortSignal): Promise<WorktreeSize> {
  let stdout: string;
  try {
    ({ stdout } = await run("du", ["-k", "-d", String(BUILD_DEPTH), path], { maxBuffer: 64 * 1024 * 1024, timeout: DU_TIMEOUT_MS, signal }));
  } catch (err) {
    // du exits 1 when it can't read some of the folder, but still lists what it could.
    const e = err as { code?: unknown; stdout?: string };
    if (e.code !== 1 || typeof e.stdout !== "string" || !e.stdout) throw err;
    stdout = e.stdout;
  }
  return parseDu(stdout, path);
}

/** Totals from `du -k -d <n> <root>` output: one "<KiB>\t<path>" line per folder, the root last. */
export function parseDu(output: string, root: string): WorktreeSize {
  let bytes = 0;
  let buildBytes = 0;
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const kib = Number(line.slice(0, tab));
    const path = line.slice(tab + 1);
    if (!Number.isFinite(kib)) continue;
    const rel = relative(root, path);
    if (rel === "") {
      bytes = kib * 1024;
      continue;
    }
    if (rel.startsWith("..")) continue;
    const parts = rel.split(sep);
    // Only the outermost build folder counts: node_modules/foo/node_modules is inside the first.
    if (BUILD_FOLDERS.has(basename(path)) && parts.slice(0, -1).every((p) => !BUILD_FOLDERS.has(p))) buildBytes += kib * 1024;
  }
  return { bytes, buildBytes };
}

/** Maps `items` through `fn`, running at most `limit` at a time, keeping their order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
