import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Backend } from "./backend";
import { command } from "./commands";
import { changesBase } from "./git";

const execute = promisify(execFile);
type Selection = { section: "committed" | "staged"; path: string };

function eligible(path: string) {
  return path.length <= 256 && path.split("/").every((part) => /^[\w][\w. -]*$/.test(part)) &&
    !/secret|credential|password|token|private|keychain|id_(rsa|dsa|ed25519|ecdsa)|\.env|\.(pem|key|p12|pfx|jks|kdbx)$|[\w-]{40}/i.test(path);
}

// Only compare Git objects. Working files can trigger clean filters and untracked files can
// contain unrelated user data. Never run external diff drivers or return patch bodies.
export async function inspectChanges(backend: Backend, id: string, selection?: Selection) {
  const thread = backend.getThread(id);
  const cwd = thread?.worktreePath;
  const project = backend.listProjects().find((p) => p.id === thread?.projectId);
  if (!cwd || !project || thread.workspace !== "worktree" || !(await lstat(cwd)).isDirectory()) throw new Error();

  if (!(await lstat(join(cwd, ".git"))).isFile()) throw new Error();

  async function git(dir: string, ...args: string[]) {
    const { stdout } = await execute(command("git"), [
      "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args,
    ], { cwd: dir, timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
    return stdout;
  }
  const common = async (dir: string) => realpath((await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd());
  if (await realpath(cwd) !== await realpath((await git(cwd, "rev-parse", "--show-toplevel")).trimEnd()) ||
      await common(cwd) !== await common(project.path)) throw new Error();

  const base = (await changesBase(project.path, cwd))?.commit ?? null;
  const files: (Selection & { added: number; removed: number })[] = [];
  for (const section of ["committed", "staged"] as const) {
    if (selection && selection.section !== section) continue;
    if (section === "committed" && !base) continue;
    const range = section === "committed" ? [base!, "HEAD"] : ["--cached", "HEAD"];
    const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"];
    const stats = await git(cwd, ...diff, "--numstat", "-z", ...range, "--");
    for (const record of stats.split("\0")) {
      const match = /^(\d+)\t(\d+)\t([^\t\r\n]+)$/.exec(record);
      if (!match || !eligible(match[3])) continue;
      const [, added, removed, path] = match;
      const file = { section, path, added: Number(added), removed: Number(removed) };
      if (!selection) {
        files.push(file);
      } else if (path === selection.path) {
        const patch = await git(cwd, ...diff, "--unified=0", ...range, "--", path);
        const hunks = [];
        for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
          hunks.push({ oldStart: +m[1], removed: Number(m[2] ?? 1), newStart: +m[3], added: Number(m[4] ?? 1) });
          if (hunks.length > 100) break;
        }
        return { files, base, diff: { ...file, hunks: hunks.slice(0, 100), truncated: hunks.length > 100 } };
      }
    }
  }
  if (selection) throw new Error();
  return { files, base };
}
