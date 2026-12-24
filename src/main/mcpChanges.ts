import { z } from "zod";
import { hasCredentialMarker, hasOpaqueValue } from "@shared/credentialMarkers";
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Backend } from "./backend";
import { command } from "./commands";
import { changesBase } from "./git";

const execute = promisify(execFile);
export const pagination = {
  limit: z.number().int().min(1).max(25).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
};
export const selectedChange = z.strictObject({
  section: z.enum(["committed", "staged"]), path: z.string().min(1).max(256),
});
export const changeQuery = selectedChange.partial().extend(pagination);
export type ChangeQuery = z.infer<typeof changeQuery>;
type Selection = z.infer<typeof selectedChange>;

export class InspectionError extends Error {}

function eligible(path: string) {
  return path.length <= 256 && path.split("/").every((part) => /^[\w][\w. -]*$/.test(part)) &&
    !/(?:^|[/. _-])(?:secrets?|credentials?|passwords?|tokens?|private|keychain)(?=$|[/. _-])|id_(rsa|dsa|ed25519|ecdsa)|\.env|\.(pem|key|p12|pfx|jks|kdbx)$|[\w-]{40}/i.test(path);
}

// Only compare Git objects. Working files can trigger clean filters and untracked files can
// contain unrelated user data. Never run external diff drivers.
async function inspectChanges(backend: Backend, id: string, selection?: Selection) {
  // Judged by the name alone, so the refusal says nothing about whether the file exists or changed.
  if (selection && !eligible(selection.path))
    throw new InspectionError("Inspection unavailable. The path is withheld because its name looks sensitive or has unsupported characters.");
  const thread = backend.getThread(id);
  const cwd = thread?.cwd;
  const project = backend.listProjects().find((p) => p.id === thread?.projectId);
  if (!cwd || !project || project.assistant || !(await lstat(cwd)).isDirectory())
    throw new InspectionError("Inspection unavailable. Choose a thread in a registered repository.");
  // A local thread's folder can be a worktree too, if its session was imported from one (see sessionImport.ts).
  const linked = async () => (await lstat(join(cwd, ".git"))).isFile();
  if (thread.workspace === "worktree"
    ? cwd !== thread.worktreePath || !(await linked())
    : cwd !== project.path && !(await linked())) throw new InspectionError("Inspection unavailable. Thread checkout changed.");

  async function git(dir: string, ...args: string[]) {
    const { stdout } = await execute(command("git"), [
      "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args,
    ], { cwd: dir, timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
    return stdout;
  }
  const common = async (dir: string) => realpath((await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd());
  if (await realpath(cwd) !== await realpath((await git(cwd, "rev-parse", "--show-toplevel")).trimEnd()) ||
      await common(cwd) !== await common(project.path)) throw new InspectionError("Inspection unavailable. Repository identity changed.");

  const base = (await changesBase(project.path, cwd))?.commit ?? null;
  const files: (Selection & { added: number; removed: number })[] = [];
  if (selection?.section === "committed" && !base)
    throw new InspectionError("Inspection unavailable. No merge base with the default branch was found to compare commits with.");
  for (const section of ["committed", "staged"] as const) {
    if (selection && selection.section !== section) continue;
    if (section === "committed" && !base) continue;
    const range = section === "committed" ? [base!, "HEAD"] : ["--cached"];
    const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"];
    const stats = await git(cwd, ...diff, "--numstat", "-z", ...range, "--");
    for (const record of stats.split("\0")) {
      if (selection && record === `-\t-\t${selection.path}`) throw new InspectionError("Inspection unavailable. Binary change without a text patch.");
      const match = /^(\d+)\t(\d+)\t([^\t\r\n]+)$/.exec(record);
      if (!match || !eligible(match[3])) continue;
      const [, added, removed, path] = match;
      const file = { section, path, added: Number(added), removed: Number(removed) };
      if (!selection) {
        files.push(file);
      } else if (path === selection.path) {
        const patch = await git(cwd, ...diff, "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", ...range, "--", path);
        // A literal path can still select descendants if a file became a directory.
        if (!patch.startsWith("diff --git a/" + path + " b/" + path + "\n") || patch.includes("\ndiff --git "))
          throw new InspectionError("Inspection unavailable. Expected one matching file. Refresh get_changes.");
        const body = patch.slice(patch.indexOf("\n@@"));
        if (hasCredentialMarker(body) || hasOpaqueValue(body))
          throw new InspectionError("Inspection unavailable. Patch may contain credentials.");
        const hunks = [];
        for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
          hunks.push({ oldStart: +m[1], removed: Number(m[2] ?? 1), newStart: +m[3], added: Number(m[4] ?? 1) });
          if (hunks.length > 100) break;
        }
        return { files, base, diff: { ...file, patch: patch.slice(0, 32000), hunks: hunks.slice(0, 100), truncated: patch.length > 32000 || hunks.length > 100 } };
      }
    }
  }
  if (selection) throw new InspectionError("Inspection unavailable. No text change at that path and section. Refresh get_changes.");
  return { files, base };
}

export async function changeResult(backend: Backend, id: string, args: ChangeQuery) {
  try {
    const selection = args.section && args.path ? { section: args.section, path: args.path } : undefined;
    const { base, files, diff } = await inspectChanges(backend, id, selection);
    const start = args.offset ?? 0;
    const end = start + (args.limit ?? 10);
    return diff ?? { base, items: files.slice(start, end), nextOffset: files.length > end ? end : null };
  } catch (error) {
    if (error instanceof InspectionError) throw error;
    // Never pass on Git's own message, which can quote paths and configuration.
    const { code, killed } = error as { code?: unknown; killed?: boolean };
    const why = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "The changes exceed the 1 MiB limit"
      : killed ? "Git took too long"
      : code === "ENOENT" ? "The thread's folder, its Git data or Git itself is missing"
      : "Git could not read the thread's checkout";
    throw new InspectionError(`Inspection unavailable. ${why}.`);
  }
}
