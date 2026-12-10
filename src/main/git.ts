import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    return (await git(path, "rev-parse", "--is-inside-work-tree")) === "true";
  } catch {
    return false;
  }
}

/**
 * The ref new worktrees should branch from: the remote default branch when there is
 * a remote (fetched first, so it is current), otherwise the local HEAD's branch.
 */
export async function resolveBaseRef(repo: string): Promise<string> {
  let remote: string | null = null;
  try {
    const remotes = (await git(repo, "remote")).split("\n").filter(Boolean);
    remote = remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
  } catch {
    remote = null;
  }
  if (remote) {
    try {
      await git(repo, "fetch", "--quiet", remote);
    } catch {
      // Offline or no access: fall through and use whatever was fetched before.
    }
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
  }
  return git(repo, "rev-parse", "--abbrev-ref", "HEAD");
}

export async function addWorktree(repo: string, path: string, branch: string, baseRef: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "--no-track", "-b", branch, path, baseRef);
}

export async function removeWorktree(repo: string, path: string, branch: string | null): Promise<void> {
  await git(repo, "worktree", "remove", path);
  if (branch) {
    try {
      // -d (not -D): keep branches that hold unmerged work.
      await git(repo, "branch", "-d", branch);
    } catch {
      // Unmerged or already gone; leave it for the user.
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
): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || "/bin/sh";
    const child = spawn(shell, ["-lc", script], { cwd, env: { ...process.env, ...env } });
    child.stdout.on("data", (d: Buffer) => onOutput("stdout", d.toString()));
    child.stderr.on("data", (d: Buffer) => onOutput("stderr", d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}
