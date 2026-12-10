import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Runs git in `cwd`. Pass `{ signal }` as the first argument to make it cancellable. */
export async function git(cwd: string, ...args: [{ signal?: AbortSignal }, ...string[]] | string[]): Promise<string> {
  const [options, rest] = typeof args[0] === "object" ? [args[0], args.slice(1) as string[]] : [{}, args as string[]];
  const { stdout } = await run("git", rest, { cwd, maxBuffer: 16 * 1024 * 1024, signal: options.signal });
  return stdout.trim();
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    return (await git(path, "rev-parse", "--is-inside-work-tree")) === "true";
  } catch {
    return false;
  }
}

/** Whether `prefix` followed by a slug makes a valid branch name. */
export async function isValidBranchPrefix(prefix: string): Promise<boolean> {
  try {
    await run("git", ["check-ref-format", "--branch", `${prefix}thread`]);
    return true;
  } catch {
    return false;
  }
}

async function defaultRemote(repo: string): Promise<string | null> {
  try {
    const remotes = (await git(repo, "remote")).split("\n").filter(Boolean);
    return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
  } catch {
    return null;
  }
}

/** The default remote and its default branch as a ref (e.g. "origin/main"), from what was last fetched. */
async function remoteDefaultBranch(repo: string): Promise<{ remote: string; ref: string | null } | null> {
  const remote = await defaultRemote(repo);
  return remote ? { remote, ref: await remoteDefaultRef(repo, remote) } : null;
}

async function remoteDefaultRef(repo: string, remote: string): Promise<string | null> {
  try {
    return await git(repo, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`);
  } catch {
    for (const name of ["main", "master"]) {
      try {
        await git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}`);
        return `${remote}/${name}`;
      } catch {
        // try next
      }
    }
  }
  return null;
}

/**
 * The ref new worktrees should branch from: the remote default branch when there is
 * a remote (fetched first, so it is current), otherwise the local HEAD's branch.
 */
export async function resolveBaseRef(repo: string, signal?: AbortSignal): Promise<string> {
  const remote = await defaultRemote(repo);
  if (remote) {
    try {
      await git(repo, { signal }, "fetch", "--quiet", remote);
    } catch (err) {
      if (signal?.aborted) throw err;
      // Offline or no access: fall through and use whatever was fetched before.
    }
    const ref = await remoteDefaultRef(repo, remote);
    if (ref) return ref;
  }
  return git(repo, "rev-parse", "--abbrev-ref", "HEAD");
}

export async function addWorktree(repo: string, path: string, branch: string, baseRef: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "--no-track", "-b", branch, path, baseRef);
}

/**
 * Removes a worktree (refusing if it has uncommitted changes) and then its branch, unless the
 * branch has commits that aren't merged anywhere. Resolves with whether the branch was kept.
 */
export async function removeWorktree(repo: string, path: string, branch: string | null): Promise<{ branchKept: boolean }> {
  await git(repo, "worktree", "remove", path);
  if (!branch) return { branchKept: false };
  try {
    // -d: git refuses if the branch isn't merged into HEAD (or its upstream).
    await git(repo, "branch", "-d", branch);
    return { branchKept: false };
  } catch {
    // Worktree branches have no upstream, so -d compares with the main checkout's HEAD, which is
    // often a stale local default branch. The branch is just as safe to delete if every commit
    // on it is already on the remote's default branch.
    const ref = (await remoteDefaultBranch(repo))?.ref;
    if (ref) {
      try {
        await git(repo, "merge-base", "--is-ancestor", branch, ref);
        await git(repo, "branch", "-D", branch);
        return { branchKept: false };
      } catch {
        // Has commits of its own: keep it.
      }
    }
    try {
      await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
      return { branchKept: true };
    } catch {
      return { branchKept: false }; // Already gone.
    }
  }
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "thread";
}

/** Runs a project's setup script in a new worktree, streaming its output. Resolves with the exit code. */
export function runSetupScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
  onOutput: (stream: "stdout" | "stderr", text: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || "/bin/sh";
    // detached: the script gets its own process group, so cancelling kills what it started too.
    const child = spawn(shell, ["-lc", script], { cwd, env: { ...process.env, ...env }, detached: true });
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // Already exited.
      }
    };
    let forceKill: NodeJS.Timeout | undefined;
    const cancel = () => {
      signalGroup("SIGTERM");
      // A script that ignores SIGTERM must not hold up deleting its thread.
      forceKill = setTimeout(() => signalGroup("SIGKILL"), 3000);
      forceKill.unref();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (d: Buffer) => onOutput("stdout", d.toString()));
    child.stderr.on("data", (d: Buffer) => onOutput("stderr", d.toString()));
    child.on("error", reject);
    // Once cancelled, settle when the script exits rather than when its pipes close: a process it
    // left running in the background could keep them open indefinitely.
    child.on("exit", () => {
      if (signal?.aborted) {
        clearTimeout(forceKill);
        reject(new Error("Setup was cancelled."));
      }
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(forceKill);
      if (signal?.aborted) reject(new Error("Setup was cancelled."));
      else resolve(code ?? 1);
    });
  });
}
