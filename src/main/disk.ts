import { execFile } from "node:child_process";
import { relative, sep } from "node:path";
import { promisify } from "node:util";
import type { WorktreeSize } from "@shared/types";

const run = promisify(execFile);

/** Folders of build output and installed dependencies, counted apart from the rest of a worktree's size. */
export const BUILD_FOLDERS = new Set(["node_modules", "target", ".next", ".turbo", ".venv", ".gradle"]);

/** How deep under a worktree build folders are looked for: deep enough for packages/<name>/node_modules. */
const BUILD_DEPTH = 3;

/** How long measuring one folder may take before it's given up on. */
const DU_TIMEOUT_MS = 5 * 60_000;

/**
 * How much disk a folder takes, and how much of that is build folders (see BUILD_FOLDERS) within
 * BUILD_DEPTH levels of it, not counting one inside another. Uses `du`, which doesn't follow symlinks.
 */
export async function measureFolder(path: string): Promise<WorktreeSize> {
  return parseDu(await du(path, BUILD_DEPTH), path);
}

/** `du -k -d <depth> <path>`'s output: one "<KiB>\t<path>" line per folder, the root last. */
export const du = (path: string, depth: number): Promise<string> => runDu(["-k", "-d", String(depth), path]);

/**
 * du's output. It exits 1 when it can't read something (a socket, a file being written), but still
 * lists what it could, so that counts as a result.
 */
export async function runDu(args: string[]): Promise<string> {
  try {
    return (await run("du", args, { maxBuffer: 64 * 1024 * 1024, timeout: DU_TIMEOUT_MS })).stdout;
  } catch (err) {
    const e = err as { code?: unknown; stdout?: string };
    if (e.code !== 1 || typeof e.stdout !== "string" || !e.stdout) throw err;
    return e.stdout;
  }
}

/** Each folder `du -k` listed, by its path relative to `root` ("" for the root), in bytes. */
export function duSizes(output: string, root: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const kib = Number(line.slice(0, tab));
    const rel = relative(root, line.slice(tab + 1));
    if (Number.isFinite(kib) && !rel.startsWith("..")) sizes.set(rel, kib * 1024);
  }
  return sizes;
}

/** Totals from `du -k -d <n> <root>` output (see du). */
export function parseDu(output: string, root: string): WorktreeSize {
  let buildBytes = 0;
  const sizes = duSizes(output, root);
  for (const [rel, bytes] of sizes) {
    if (rel === "") continue;
    const parts = rel.split(sep);
    // Only the outermost build folder counts: node_modules/foo/node_modules is inside the first.
    if (BUILD_FOLDERS.has(parts.at(-1)!) && parts.slice(0, -1).every((p) => !BUILD_FOLDERS.has(p))) buildBytes += bytes;
  }
  return { bytes: sizes.get("") ?? 0, buildBytes };
}
