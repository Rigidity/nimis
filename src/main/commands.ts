import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * Finds `name` on `path` (a PATH-style list) as libuv would: the first entry holding an executable file
 * of that name. Null if there's none. Only absolute entries count; libuv would try relative ones (and a
 * literal `~/...`) against the working folder, which never finds the tools nimis runs.
 */
export function findOnPath(name: string, path = process.env.PATH ?? ""): string | null {
  for (const dir of path.split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not here; try the next entry.
    }
  }
  return null;
}

/** Where Homebrew installs commands: not on nimis's PATH when it's started from the Dock rather than a shell. */
const HOMEBREW_BINS = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];

/** Finds `name` on `path`, then in Homebrew's folders (or `fallback`). Null if it's in neither. */
export function findCommand(name: string, path = process.env.PATH ?? "", fallback = HOMEBREW_BINS): string | null {
  return findOnPath(name, path) ?? findOnPath(name, fallback.join(":"));
}

const resolved = new Map<string, string>();

/**
 * The absolute path of a command nimis runs often (git, gh), found on the PATH once and remembered.
 *
 * Spawning a bare name makes libuv try `posix_spawn` in each PATH entry in turn until one works, and
 * spawning blocks the calling thread: on Electron's main thread, which also delivers the window's
 * keystrokes, scrolling and IPC replies. With a long PATH (44 entries, git near the end) on a busy
 * machine that's 80–200 ms per call, against about 2 ms for an absolute path.
 *
 * Falls back to the bare name when it isn't found, so a missing tool still fails with ENOENT.
 */
export function command(name: string): string {
  const known = resolved.get(name);
  if (known) return known;
  const found = findOnPath(name);
  if (!found) return name;
  resolved.set(name, found);
  return found;
}

/** Forgets where `name` was found, after running it failed with ENOENT (uninstalled or moved), so the next run looks again. */
export function forgetCommand(name: string, err: unknown): void {
  if ((err as { code?: unknown } | null)?.code !== "ENOENT") return;
  resolved.delete(name);
  if (name === "git") launched = null;
}

/** On a Mac, not git itself but a launcher for the one in the developer tools chosen with xcode-select or DEVELOPER_DIR. */
const GIT_LAUNCHER = process.platform === "darwin" ? "/usr/bin/git" : null;
/** How long its choice is kept, in case the tools are switched. */
const LAUNCHER_ASK_MS = 60_000;
let launched: { at: number; git: Promise<string> } | null = null;

/**
 * Git for reading a checkout, which happens after nearly every tool call: the one `command` finds or, if
 * that's Apple's launcher, the one it would run. Launching takes 7-8 ms of CPU each time, more than many
 * reads. Not for git that runs hooks, since the launcher also gives those the tools' settings (SDKROOT, CPATH).
 */
export function gitForReading(launcher = GIT_LAUNCHER): Promise<string> {
  const git = command("git");
  if (git !== launcher) return Promise.resolve(git);
  if (!launched || performance.now() - launched.at >= LAUNCHER_ASK_MS) launched = { at: performance.now(), git: launchedBy(launcher) };
  return launched.git;
}

/** The git the launcher runs, found through the folder that git keeps its programs in; the launcher itself if that fails. */
async function launchedBy(launcher: string): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(launcher, ["--exec-path"], { env: { ...process.env, GIT_EXEC_PATH: undefined } });
    const git = resolve(stdout.trim(), "../../bin/git");
    accessSync(git, constants.X_OK);
    return git;
  } catch {
    return launcher;
  }
}
