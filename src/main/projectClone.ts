// Cloning a GitHub repository for add_project, on the Mac that will hold it, whichever Mac asked.
//
// Clones go to <owner>/<repo> in the folder that Mac's own settings name (Settings.clonesDir). Git
// writes into a new temporary folder there, which is moved into place once complete, so nothing that
// was there before is written to or deleted. Git signs in as it does for this Mac's user.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Project } from "@shared/types";
import { command, findCommand, forgetCommand } from "./commands";
import { git, listRemotes, type Remote } from "./git";
import { parseGitHubRemote, pickGitHubRepo } from "./links";

/** How long one request waits for a clone before saying it's still running, within a paired request's 12 seconds. */
const CLONE_WAIT_MS = 8_000;
/** How long a clone goes on after whoever asked for it last did: they stopped, disconnected or restarted. */
const LEASE_MS = 60_000;
/** How long git may stay silent before the repository starts arriving. It's stuck then, on a sign-in window say. */
const STALL_MS = 120_000;
/** For the whole clone. Large files can take long to check out without a word from git. */
const LIMIT_MS = 60 * 60_000;
const PARTIAL = ".nimis-clone-";
/** Leftovers of a crash. No clone runs for this long (see LIMIT_MS). */
const PARTIAL_AGE_MS = 24 * 60 * 60_000;

/** "owner/repo" from exactly that or a github.com repository URL. Throws for anything else. */
export function githubRepoArg(input: string): string {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([a-z\d][a-z\d_-]{0,38})\/([\w.-]{1,100}?)(?:\.git)?\/?$/i.exec(input.trim());
  if (!m || /^\.*$/.test(m[2]) || /^\.git$/i.test(m[2])) throw new Error("Give a GitHub repository as owner/repo or its https://github.com URL.");
  return `${m[1]}/${m[2]}`;
}

export interface CloneOptions {
  /** Added to git's environment while cloning. Tests point github.com at local folders. */
  env?: Record<string, string>;
  leaseMs?: number;
  stallMs?: number;
}

interface Running {
  result: Promise<Project>;
  abort: AbortController;
  /** Who waits for it, with when each is taken to be gone. */
  holders: Map<string, NodeJS.Timeout>;
}

export class ProjectClones {
  private running = new Map<string, Running>();

  constructor(
    private host: {
      /** The folder clones go in, once checked. Throws if `repo` can't go there. */
      root(repo: string): string;
      projects(): Project[];
      add(path: string): Promise<Project>;
    },
    private options: CloneOptions = {},
  ) {}

  /**
   * The project for `repo` ("owner/repo"), cloned if this Mac has none, or null while that's still
   * going on: ask again to keep it going. Asking again never clones twice.
   */
  async request(repo: string, holder: string, signal?: AbortSignal, waitMs = CLONE_WAIT_MS): Promise<Project | null> {
    signal?.throwIfAborted();
    const key = repo.toLowerCase();
    let clone = this.running.get(key);
    // One being cancelled is still cleaning up.
    while (clone?.abort.signal.aborted) {
      await clone.result.catch(() => {});
      clone = this.running.get(key);
    }
    signal?.throwIfAborted();
    if (!clone) {
      const abort = new AbortController();
      const holders: Running["holders"] = new Map();
      clone = { abort, holders, result: this.add(repo, abort.signal).finally(() => {
        for (const timer of holders.values()) clearTimeout(timer);
        this.running.delete(key);
      }) };
      clone.result.catch(() => {});
      this.running.set(key, clone);
    }
    const { holders, abort, result } = clone;
    const release = () => {
      clearTimeout(holders.get(holder));
      holders.delete(holder);
      if (!holders.size) abort.abort(new Error("The clone was cancelled."));
    };
    clearTimeout(holders.get(holder));
    holders.set(holder, setTimeout(release, waitMs + (this.options.leaseMs ?? LEASE_MS)));
    signal?.addEventListener("abort", release, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([result, new Promise<null>((resolve) => { timer = setTimeout(resolve, waitMs, null); })]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", release);
    }
  }

  /** Stops every clone, as Nimis quits. */
  stop() {
    for (const { abort } of this.running.values()) abort.abort(new Error("Nimis is quitting."));
  }

  private async add(repo: string, signal: AbortSignal): Promise<Project> {
    const existing = await this.registered(repo);
    signal.throwIfAborted();
    if (existing) return existing;
    const root = this.host.root(repo);
    const folder = join(root, ...repo.split("/"));
    if (await hasFiles(folder)) {
      if (!(await isCloneOf(folder, repo))) throw new Error(`${folder} already exists and isn't a clone of ${repo}. Nothing was changed.`);
    } else {
      await this.clone(repo, root, folder, signal);
    }
    signal.throwIfAborted();
    return this.host.add(folder);
  }

  /** The project for `repo`, as Nimis names its repository, or else one cloned from it (a fork, say). */
  private async registered(repo: string) {
    const projects = await Promise.all(this.host.projects().filter((p) => !p.assistant).map(async (project) => {
      const remotes = await listRemotes(project.path);
      return { project, repo: pickGitHubRepo(remotes), cloned: await hasOrigin(project.path, repo, remotes) };
    }));
    return (projects.find((p) => sameRepo(p.repo, repo)) ?? projects.find((p) => p.cloned))?.project;
  }

  private async clone(repo: string, root: string, folder: string, signal: AbortSignal) {
    await mkdir(root, { recursive: true });
    await removeLeftovers(root);
    const partial = join(root, PARTIAL + randomUUID());
    try {
      const https = `https://github.com/${repo}.git`;
      const gh = findCommand("gh");
      let failure: string | null = null;
      for (const [url, ...config] of [
        [https],
        // The gh sign-in alone, so git neither prefers another account's saved one nor saves gh's with it.
        ...(gh ? [[https, "-c", "credential.helper=", "-c", `credential.https://github.com.helper=!'${gh.replaceAll("'", String.raw`'\''`)}' auth git-credential`]] : []),
        [`git@github.com:${repo}.git`],
      ]) {
        failure = await this.git(url, partial, signal, config);
        if (!failure || !isAccessFailure(failure)) break;
      }
      if (failure) {
        throw new Error(isAccessFailure(failure)
          ? `Couldn't access ${repo} on GitHub. Check its name, and that git or gh is signed in to an account that can read it on the Mac cloning it (gh auth login).`
          : `Couldn't clone ${repo}: ${failure}`);
      }
      signal.throwIfAborted();
      await mkdir(dirname(folder), { recursive: true });
      // Fails if a file or a folder with anything in it has appeared there meanwhile.
      await rename(partial, folder);
    } finally {
      await rm(partial, { recursive: true, force: true });
    }
  }

  /** Runs git clone. Resolves with what git complained about if it failed. */
  private git(url: string, folder: string, signal: AbortSignal, config: string[]): Promise<string | null> {
    const args = [
      // Never code from the repository: a user's own hooks path can be one inside it (.githooks).
      "-c", "core.hooksPath=/dev/null",
      // Give up on a dead connection.
      "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=120",
      ...config,
      "clone", "--progress", "--no-recurse-submodules", "--origin", "origin", "--", url, folder,
    ];
    const env = {
      ...process.env,
      LC_ALL: "C",
      GIT_ALLOW_PROTOCOL: "https:ssh",
      // Nobody may be at this Mac to answer.
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never",
      ...this.options.env,
    };
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      // In a session of its own: without a terminal ssh could ask on, and stopped with everything it started.
      const child = spawn(command("git"), args, { env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
      let output = "";
      let stopped: Error | undefined;
      let force: NodeJS.Timeout | undefined;
      const kill = (how: NodeJS.Signals) => {
        try { process.kill(-child.pid!, how); } catch { /* Already gone. */ }
      };
      const stop = (why: Error) => {
        if (stopped || !child.pid) return;
        stopped = why;
        kill("SIGTERM");
        force = setTimeout(kill, 5_000, "SIGKILL");
      };
      const abort = () => stop(signal.reason as Error);
      signal.addEventListener("abort", abort, { once: true });
      const stallMs = this.options.stallMs ?? STALL_MS;
      const stall = setTimeout(() => stop(new Error(`Cloning stopped: git made no progress for ${Math.round(stallMs / 1000)} seconds. It may be waiting for a sign-in on that Mac.`)), stallMs);
      const limit = setTimeout(() => stop(new Error(`Cloning stopped after ${LIMIT_MS / 60_000} minutes.`)), LIMIT_MS);
      const done = () => {
        for (const timer of [stall, limit, force]) clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        output = (output + text).slice(-8_000);
        if (output.includes("Receiving objects:")) clearTimeout(stall);
        else stall.refresh();
      });
      child.on("error", (error) => {
        done();
        forgetCommand("git", error);
        reject(new Error(`Couldn't run git: ${error.message}`));
      });
      child.on("close", (code) => {
        done();
        if (stopped) reject(stopped);
        else resolve(code === 0 ? null : complaint(output));
      });
    });
  }
}

function sameRepo(a: string | null, b: string) {
  return a?.toLowerCase() === b.toLowerCase();
}

/** Whether the checkout's origin is `repo`, also when the user's git rewrites its URL (insteadOf), to an SSH alias say. */
async function hasOrigin(folder: string, repo: string, remotes: Remote[]) {
  const saved = await git(folder, "config", "--get", "remote.origin.url").catch(() => "");
  return [saved, remotes.find((r) => r.name === "origin")?.url ?? ""].some((url) => sameRepo(parseGitHubRemote(url), repo));
}

/** Whether something is at `folder` that a clone can't replace: anything but an empty folder. */
async function hasFiles(folder: string) {
  try {
    return (await readdir(folder)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`${folder} can't be used for a clone. Nothing was changed.`);
  }
}

async function isCloneOf(folder: string, repo: string) {
  // Its own repository, not a folder inside another one.
  const top = await git(folder, "rev-parse", "--show-toplevel").catch(() => null);
  return !!top && (await realpath(top)) === (await realpath(folder)) && hasOrigin(folder, repo, await listRemotes(folder));
}

async function removeLeftovers(root: string) {
  for (const name of await readdir(root)) {
    if (!name.startsWith(PARTIAL)) continue;
    const path = join(root, name);
    const made = await stat(path).then((s) => s.mtimeMs, () => Date.now());
    if (Date.now() - made > PARTIAL_AGE_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

function isAccessFailure(text: string) {
  return /could not read (username|password)|terminal prompts disabled|authentication failed|repository .*not found|permission denied \(|permission to .* denied|host key verification failed|could not read from remote repository|error: 40[13]/i.test(text);
}

/** Git's own error lines, without any sign-in a URL in them holds: another Mac may read this. */
function complaint(output: string) {
  const lines = output.split(/[\r\n]+/).filter((line) => /^(fatal|error|ERROR|remote: (?!Counting|Compressing|Enumerating|Total)|.*(Permission denied|verification failed))/.test(line));
  return (lines.slice(-4).join(" ") || "git failed.").replace(/\/\/[^/\s@]*@/g, "//").slice(0, 500);
}
