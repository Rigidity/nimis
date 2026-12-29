import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { isolatedTest } from "./testIsolation";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { RelaunchInfo, RelaunchState } from "@shared/types";
import { signsBuild } from "@shared/packageSeal";
import { ownEnv } from "./accounts";
import { APPLIED_MIGRATIONS_KEY, migrationHash } from "./db";
import { confirmCliRelaunch } from "./confirmCliRelaunch";
import { findCommand } from "./commands";
import { checkoutRoot, git, realPath } from "./git";
import { lsofMissing, procOpeners } from "./procFs";

/**
 * Build in two private clones ("slots"). macOS, and Linux once Nimis is installed there, run the
 * installed app; otherwise a slot runs directly. A new build goes into a slot that is neither
 * running nor the last one launched, and the app only quits once that build has succeeded.
 */

// Electron's shared chunks can move within out/main. Find the package root
// from the script itself, including when invoked via tsx from the CLI.
function packageScript(name: string): string {
  let dir = import.meta.dirname;
  // src/main, out/main or out/main/chunks. Never search above the package.
  for (let depth = 0; depth <= 3; depth++) {
    const file = join(dir, "scripts", name);
    if (existsSync(join(dir, "package.json"))) {
      if (existsSync(file)) return file;
      break;
    }
    dir = dirname(dir);
  }
  throw new Error("Missing " + name);
}

/** Whether `dir` is an installed app (on macOS the code inside it), rather than a slot or checkout. */
const isInstalled = (dir: string) =>
  dir.endsWith(".app/Contents/Resources/app") || (process.platform === "linux" && existsSync(join(dir, "Nimis.AppImage")));

/** Whether builds go into an installed app. On Linux that's once install-linux.mjs has put its launcher there. */
export const packagesBuilds = (home = homedir()) =>
  process.platform === "darwin" || (process.platform === "linux" && existsSync(join(home, ".local/opt/nimis/nimis-launch")));

const SLOTS = ["a", "b"];

/** Where the slots, the launch record and the running app's pid file live. */
export function defaultRunRoot(): string {
  return process.env.NIMIS_RUN_DIR || join(homedir(), ".nimis", "app");
}

/** nimis's database, where Electron keeps it for an app named "nimis". */
export function defaultDatabasePath(): string {
  const home = homedir();
  const dir =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
        : (process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(dir, "nimis", "nimis.db");
}

/** A build ready to launch. */
export interface BuiltApp {
  /** What the user approves when the build is packaged for an installed app (see SEAL_LINE). */
  macSeal?: string;
  dir: string;
  branch: string;
  commit: string;
  subject: string;
  /** A hash of each migration its code has (see migrationHash), or null if they couldn't be read. */
  migrations: string[] | null;
}

/** Runs a shell command in `cwd`, passing on each line it prints; rejects with the output's tail if it fails. */
export type CommandRunner = (command: string, cwd: string, onLine: (line: string) => void) => Promise<void>;

export interface BuildOptions {
  root: string;
  /** The repo to clone and fetch from (a URL or a path). */
  source: string;
  branch: string;
  /**
   * A checkout on this machine to take `branch` from instead (a thread's worktree, say), as it is
   * committed there. The slot's origin stays `source`, so later builds don't depend on it.
   */
  from?: string;
  /** The folder the running app was started from, which mustn't be built over. */
  running?: string;
  onStep?: (step: string) => void;
  onLine?: (line: string) => void;
  /** How pnpm runs; tests run it without a login shell. */
  run?: CommandRunner;
  /** How the build's migrations are read; tests stub it. */
  readMigrations?: (dir: string) => Promise<string[] | null>;
}

/**
 * What Claude Code and Codex set for one session's commands. Not the user's own settings for them, such
 * as CLAUDE_CONFIG_DIR and CODEX_HOME, which are put back if Nimis set them for the session's account (see ownEnv).
 */
const SESSION_ENV = /^(AI_AGENT$|CLAUDECODE$|CLAUDE_(EFFORT|PID|AGENT_SDK_VERSION)$|CLAUDE_CODE_((SESSION|CHILD|MESSAGING|STARTER)_|(ENTRYPOINT|EXECPATH)$)|CODEX_(THREAD_ID|CI)$|CODEX_SANDBOX)/;
/** What they set under names the user may set too, so only these values go, and only in a session: they keep commands from opening an editor or a pager. */
const SESSION_VALUES: Record<string, string> = { GIT_EDITOR: "true", COREPACK_ENABLE_AUTO_PIN: "0", TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat", GH_PAGER: "cat" };

/**
 * The environment for anything nimis starts to build or launch itself: without what Electron and
 * npm or pnpm set for this process, which would make a child run as plain Node, load a dev server's URL,
 * or pick up the npm script this process was started by. Nor what a session set for `pnpm run relaunch`,
 * which every thread of the new nimis would take as its own.
 */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env = ownEnv(process.env);
  const inSession = !!(env.CLAUDECODE || env.CODEX_CI || env.CODEX_THREAD_ID);
  for (const key of Object.keys(env)) {
    if (inSession && key in SESSION_VALUES && env[key] === SESSION_VALUES[key]) delete env[key];
    if (key.startsWith("ELECTRON_") || /^(npm_|pnpm_config_|PNPM_SCRIPT_)/.test(key) || key.startsWith("NIMIS_LAUNCH_") || SESSION_ENV.test(key)) delete env[key];
  }
  return env;
}

/**
 * What the launcher tells the app it starts (see launchWhenExited), in the environment: the id of
 * the relaunch a thread asked for, that the launcher is waiting for the app to come up, and that the
 * app is the one started again because the new one didn't, with whether that was another version
 * (an update) rather than a restart of the same one.
 */
export const LAUNCH_ENV = { id: "NIMIS_LAUNCH_ID", watched: "NIMIS_LAUNCH_WATCHED", fellBack: "NIMIS_LAUNCH_FELL_BACK", failedUpdate: "NIMIS_LAUNCH_FAILED_UPDATE" } as const;

/** The relaunch this app was started for, from LAUNCH_ENV, or null. */
export function launchedFor(env: NodeJS.ProcessEnv): { id: string; fellBack: boolean } | null {
  const id = env[LAUNCH_ENV.id];
  return id ? { id, fellBack: env[LAUNCH_ENV.fellBack] === "1" } : null;
}

/** `now` if the launcher started this app again because an update failed, whoever asked for it; else null. */
export const fellBackAt = (env: NodeJS.ProcessEnv, now = Date.now()): number | null => (env[LAUNCH_ENV.failedUpdate] === "1" ? now : null);

/**
 * How a slot's build runs pnpm: the login shell's, or, when that isn't the version the branch pins in
 * packageManager, the pinned one through npx, which comes with Node. pnpm's installer may put pnpm on
 * PATH only for interactive shells, and CI only for its own steps. A recent pnpm switches to the
 * pinned version by itself. Each command stays plain words, as the login shell may not be a POSIX one.
 */
export async function pnpmCommand(dir: string, run: CommandRunner): Promise<string> {
  let pinned: unknown;
  try {
    pinned = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager;
  } catch {
    return "pnpm";
  }
  // Only a plain version goes into the command; a hash after it (pnpm@1.2.3+sha512.…) is dropped.
  const version = typeof pinned === "string" ? /^pnpm@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\+.*)?$/.exec(pinned)?.[1] : undefined;
  if (!version) return "pnpm";
  let found = false;
  await run("pnpm --version", dir, (line) => {
    // A login shell's startup files may print lines of their own.
    if (line.trim() === version) found = true;
  }).catch(() => {});
  return found ? "pnpm" : `npx --yes pnpm@${version}`;
}

/** Runs a command through the user's login shell, like setup scripts, so pnpm is on PATH even for an app started from Finder. */
export const loginShell: CommandRunner = (command, cwd, onLine) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.SHELL || "/bin/sh", ["-lc", command], { cwd, env: cleanEnv() });
    const tail: string[] = [];
    const add = (line: string) => {
      onLine(line);
      tail.push(line);
      if (tail.length > 20) tail.shift();
    };
    // Each stream has its own unfinished last line, so the two never run together.
    const partial = { stdout: "", stderr: "" };
    const take = (stream: "stdout" | "stderr") => (chunk: string) => {
      const lines = (partial[stream] + chunk).split("\n");
      partial[stream] = lines.pop() ?? "";
      lines.forEach(add);
    };
    // Decoded per stream, so a character split across chunks comes through whole.
    child.stdout.setEncoding("utf8").on("data", take("stdout"));
    child.stderr.setEncoding("utf8").on("data", take("stderr"));
    child.on("error", reject);
    child.on("close", (code) => {
      for (const rest of [partial.stdout, partial.stderr]) if (rest) add(rest);
      if (code === 0) resolve();
      else reject(new Error(`\`${command}\` failed${code === null ? "" : ` (exit ${code})`}:\n${tail.join("\n")}`));
    });
  });

const MIGRATIONS_MARKER = "nimis-migrations=";

/** Reads a build's migrations by importing its db.ts with its own tsx, and hashes them like Store does. */
export async function readMigrations(dir: string): Promise<string[] | null> {
  let found: string | null = null;
  const script = `import('./src/main/db.ts').then((m) => console.log('${MIGRATIONS_MARKER}' + JSON.stringify(m.MIGRATIONS)))`;
  try {
    await loginShell(`./node_modules/.bin/tsx --eval "${script}"`, dir, (line) => {
      if (line.startsWith(MIGRATIONS_MARKER)) found = line.slice(MIGRATIONS_MARKER.length);
    });
    const migrations: unknown = found === null ? null : JSON.parse(found);
    return Array.isArray(migrations) && migrations.every((m) => typeof m === "string") ? migrations.map(migrationHash) : null;
  } catch {
    return null;
  }
}

/** What a nimis database has run: how many migrations, and the hash of each one nimis recorded (null where it didn't). */
export interface DatabaseState {
  version: number;
  applied: (string | null)[];
}

/** Reads a nimis database's state without changing it; an empty state if there's no database yet. */
export function readDatabaseState(file: string): DatabaseState {
  if (!existsSync(file)) return { version: 0, applied: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    let applied: (string | null)[] = [];
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(APPLIED_MIGRATIONS_KEY) as { value: string } | undefined;
      if (row) applied = JSON.parse(row.value);
    } catch {
      // A database too old to have a settings table has no record either.
    }
    return { version, applied };
  } finally {
    db.close();
  }
}

/** What's wrong with launching a build against a database, or null if nothing is. */
export function migrationWarning(build: Pick<BuiltApp, "migrations" | "branch">, db: DatabaseState): string | null {
  const { migrations, branch } = build;
  if (migrations === null) return `Couldn't tell whether ${branch} knows every change made to Nimis's database, so it may not work with your threads.`;
  if (migrations.length < db.version) {
    return `${branch} is older than Nimis's database (it knows ${migrations.length} of its ${db.version} changes), so it may not work with your threads, and switching back may not undo anything it writes.`;
  }
  // A change with the same number but different contents: one on a branch that was revised, or a
  // different branch's. The database ran the other one, and won't run this one.
  const differs = migrations.slice(0, db.version).findIndex((hash, i) => db.applied[i] != null && db.applied[i] !== hash);
  if (differs !== -1) {
    return `${branch} changes Nimis's database differently from the code that last ran it (change ${differs + 1} isn't the same), so it may not work with your threads.`;
  }
  return null;
}

const same = (a: string, b: string) => realPath(a) === realPath(b);

/** The slot last launched, recorded by recordLaunch. */
export function launchedSlot(root: string): { dir: string; branch: string; commit: string } | null {
  try {
    return JSON.parse(readFileSync(join(root, "launched.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Its launcher is already waiting for the app to quit, so failing to record it doesn't stop the relaunch halfway. */
export function recordLaunch(root: string, build: Pick<BuiltApp, "dir" | "branch" | "commit">): void {
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "launched.json"), JSON.stringify({ dir: build.dir, branch: build.branch, commit: build.commit }));
  } catch (err) {
    console.warn(`[nimis] Couldn't record the launch of ${build.dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The slot to build into: not the running app's, and not the last one launched, if there's a choice. */
export function slotToBuild(root: string, running?: string): string {
  const slots = SLOTS.map((s) => join(root, s));
  const free = slots.filter((d) => !running || !same(d, running));
  const launched = launchedSlot(root)?.dir;
  return free.find((d) => !launched || !same(d, launched)) ?? free[0];
}

/**
 * Builds `branch` as it is on the source's remote into a free slot. Leaves the running app and
 * the last launched build alone; on any failure, nothing else has changed.
 */
export async function buildBranch(o: BuildOptions): Promise<BuiltApp> {
  if (isolatedTest() && (!o.run || o.run === loginShell)) throw new Error("Real builds are disabled in tests.");
  const unlock = lockRunFolder(o.root);
  try {
    return await buildUnlocked(o);
  } finally {
    unlock();
  }
}

/**
 * Takes the run folder for one build at a time, across processes (the app and `pnpm run relaunch`
 * would otherwise pick the same slot). A lock whose process is gone is taken over. Returns the release.
 */
export function lockRunFolder(root: string): () => void {
  mkdirSync(root, { recursive: true });
  const lock = join(root, "build.lock");
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try {
        writeSync(fd, String(process.pid));
      } catch (err) {
        // On a full disk, say. Left empty, it would look taken from then on.
        rmSync(lock, { force: true });
        throw err;
      } finally {
        closeSync(fd);
      }
      return () => rmSync(lock, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let text: string;
      try {
        text = readFileSync(lock, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // released meanwhile
        throw e;
      }
      const holder = Number(text);
      // An empty lock is one another process has just created and not yet written to.
      if (!text || isAlive(holder)) {
        throw new Error(
          `Nimis is already building in ${root}${holder ? ` (process ${holder})` : ""}. Wait for that build to finish, or delete ${lock} if no build is running.`,
        );
      }
      rmSync(lock, { force: true });
    }
  }
}

/**
 * Deletes a folder an earlier build left in a slot. With the system's rm: inside Electron, fs.promises.rm
 * takes an .asar file, such as the one in Electron's package, for a folder and always fails, and rmSync
 * would hold up the backend. Tries again for a moment, in case what's left of an install that was cut off
 * is still writing there.
 */
async function clearFolder(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await promisify(execFile)("rm", ["-rf", "--", dir]);
      return;
    } catch (err) {
      if (attempt === 3) {
        const reason = ((err as { stderr?: string }).stderr || String(err)).trim().split("\n")[0];
        throw new Error(`Couldn't delete what an earlier build left in ${dir}. Another program may still be using it. Try again in a minute. If that fails too, delete that folder yourself, then try again.\n\n${reason}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function buildUnlocked(o: BuildOptions): Promise<BuiltApp> {
  const run = o.run ?? loginShell;
  const step = (s: string) => o.onStep?.(s);
  const line = (l: string) => o.onLine?.(l);
  const dir = slotToBuild(o.root, o.running);

  step("Fetching");
  if (!existsSync(join(dir, ".git"))) {
    // Nothing usable is there (a clone cut off partway, say); start it again.
    mkdirSync(o.root, { recursive: true });
    await clearFolder(dir);
    mkdirSync(dir, { recursive: true });
    // Not a clone: one from a local checkout would bring that checkout's remote branches along.
    await git(dir, "init", "--quiet");
    await git(dir, "remote", "add", "origin", o.source);
  } else {
    // A slot whose start was cut off before it had a remote gets one.
    await git(dir, "remote", "set-url", "origin", o.source).catch(() => git(dir, "remote", "add", "origin", o.source));
  }
  let ref: string;
  if (o.from) {
    // Into a ref of nimis's own, leaving the remote's branches as they were fetched. One ref for any
    // branch, so "foo" and "foo/bar" can't get in each other's way.
    ref = "refs/nimis/local-build";
    try {
      await git(dir, "fetch", "--quiet", "--no-tags", o.from, `+refs/heads/${o.branch}:${ref}`);
    } catch {
      throw new Error(`There's no branch ${o.branch} in ${o.from}.`);
    }
  } else {
    // --prune, so a branch deleted from the remote isn't built from what's left of it.
    await git(dir, "fetch", "--quiet", "--prune", "origin");
    ref = /^[a-f0-9]{40}$/.test(o.branch) ? o.branch : `refs/remotes/origin/${o.branch}`;
  }
  let commit: string;
  try {
    commit = await git(dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  } catch {
    throw new Error(`There's no branch ${o.branch} on ${o.from ?? o.source}.`);
  }

  step(`Checking out ${o.branch}`);
  await git(dir, "checkout", "--quiet", "--force", "--detach", commit);
  // The slot is nimis's own: drop anything a previous build left, ignored files included (out/),
  // but keep the installed packages.
  await git(dir, "clean", "-fdxq", "-e", "/node_modules");

  // Branches from before the move to pnpm still have npm's lockfile, and build with npm.
  const usesPnpm = existsSync(join(dir, "pnpm-lock.yaml"));
  const pm = usesPnpm ? await pnpmCommand(dir, run) : "npm";
  const lockfile = join(dir, usesPnpm ? "pnpm-lock.yaml" : "package-lock.json");
  // pnpm's settings also decide what's installed, and how.
  const inputs = [lockfile, join(dir, "pnpm-workspace.yaml")].filter((file) => existsSync(file));
  const hash = inputs.length ? createHash("sha256").update(inputs.map((file) => readFileSync(file, "utf8")).join("\0")).digest("hex") : "";
  const modules = join(dir, "node_modules");
  const installed = join(modules, ".nimis-lockfile-hash");
  if (!existsSync(installed) || readFileSync(installed, "utf8") !== hash) {
    step("Installing dependencies");
    // Forget the last install first, so one that fails partway is redone next time.
    rmSync(installed, { force: true });
    // pnpm would leave some of the packages npm installed, which would then be loaded instead of its own.
    await clearFolder(modules);
    await run(usesPnpm ? `${pm} install --frozen-lockfile` : "npm ci --no-audit --no-fund", dir, line);
    mkdirSync(modules, { recursive: true });
    writeFileSync(installed, hash);
  }

  step("Building");
  await run(`${pm} run build`, dir, line);
  if (!existsSync(join(dir, "out", "main", "index.js"))) throw new Error(`Building ${o.branch} didn't produce out/main/index.js.`);

  let macSeal: string | undefined;
  if (!o.run && packagesBuilds()) {
    step(process.platform === "darwin" ? "Packaging Nimis.app" : "Packaging Nimis");
    macSeal = await packageForRelaunch(o.branch, dir, run, line);
  }

  step("Checking the database version");
  const migrations = await (o.readMigrations ?? readMigrations)(dir);
  const subject = await git(dir, "log", "-1", "--format=%s", commit);
  return { dir, branch: o.branch, commit, subject, migrations, ...(macSeal && { macSeal }) };
}

/** What a packaging script prints: a Mac's signing certificate and code directory hash, or on Linux the package's checksum. */
const SEAL_LINE = /^nimis-seal=([a-f0-9]{40}:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/;

/** Only an explicit install or an approved relaunch may use the persistent key. */
export async function packageForRelaunch(branch: string, dir: string, run: CommandRunner, line: (s: string) => void): Promise<string> {
  if (isolatedTest() && run === loginShell) throw new Error("Packaging is disabled in tests.");
  let seal: string | undefined;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = process.platform === "linux" ? "package-linux.mjs" : "package-mac.mjs";
  await run(`node ${quote(packageScript(script))} --stage ${quote(branch)}`, dir, output => {
    const match = SEAL_LINE.exec(output);
    if (match) seal = match[1];
    else line(output);
  });
  if (!seal) throw new Error(process.platform === "darwin" ? "Missing macOS package signature" : "Missing the package's checksum");
  return seal;
}

/** The Electron binary a build's packages installed. */
export function electronBinary(dir: string): string {
  const electron = join(dir, "node_modules", "electron");
  return join(electron, "dist", readFileSync(join(electron, "path.txt"), "utf8").trim());
}

/** How long a relaunched app has to record itself in the pid file before the launcher gives up on it. */
export const START_TIMEOUT_MS = 90_000;
/** How long the launcher gives an app it gave up on to quit before it kills it. */
export const KILL_GRACE_MS = 10_000;

export interface LaunchOptions {
  macSeal?: string;
  /** The folder of the app that's quitting, to start again if the new one doesn't come up. */
  fallback?: string | null;
  /** The id of the relaunch a thread asked for, passed to whichever app starts (see LAUNCH_ENV). */
  relaunchId?: string | null;
  commit?: string;
  startTimeoutMs?: number;
  killGraceMs?: number;
}

/**
 * Starts the app in `dir` once process `pid` has exited (at once without a pid), from a detached
 * shell that outlives whoever calls this. Its output goes to `launch.log` in the run folder.
 *
 * With a `fallback`, the launcher watches the new app: if it exits, or hasn't written its pid file
 * (see writePidFile) within `startTimeoutMs`, it's stopped and the fallback is started instead, so a
 * build that won't start never leaves the user without nimis.
 *
 * Resolves once the launcher runs on its own. Only then may the app be asked to quit.
 */
export function launchWhenExited(root: string, dir: string, pid: number | null, o: LaunchOptions = {}): Promise<void> {
  // The launcher suite exercises the wait/rollback shell with disposable
  // shell scripts. Never let a default launcher stage or start a real app.
  if (isolatedTest()) {
    if (o.commit) throw new Error("App installation is disabled in tests.");
    for (const slot of [dir, o.fallback]) {
      if (!slot) continue;
      const binary = electronBinary(slot);
      if (!existsSync(binary)) throw new Error(`There's no Electron in ${slot}; build it again.`);
      const base = realpathSync(tmpdir()) + "/nimis-test-";
      if (!realpathSync(slot).startsWith(base) || realpathSync(binary) !== join(realpathSync(slot), "node_modules/electron/dist/fake-electron")
          || !readFileSync(binary, "utf8").startsWith("#!/bin/sh\n") || isInstalled(slot)) {
        throw new Error("App launch is disabled in tests.");
      }
    }
  }
  const installed = [dir, o.fallback].find(path => path && isInstalled(path));
  if (installed || o.macSeal || (process.platform === "darwin" && o.commit)) {
    const node = findCommand("node");
    if (!node) throw new Error("Cannot update Nimis without Node on PATH.");
    mkdirSync(root, { recursive: true });
    const unlock = o.commit ? lockRunFolder(root) : () => {};
    return stageInstalled(node, root, dir, pid, installed, o).finally(unlock);
  }
  const binary = electronBinary(dir);
  if (!existsSync(binary)) throw new Error(`There's no Electron in ${dir}; build it again.`);
  // Code from before the pid file never writes it, and would be taken for a build that didn't start.
  const fallback = o.fallback && writesPidFile(dir) ? o.fallback : null;
  const fallbackBinary = fallback ? electronBinary(fallback) : "";
  const ticks = (ms: number) => String(Math.ceil(ms / 200));
  mkdirSync(root, { recursive: true });
  const log = openSync(launchLog(root), "a");
  try {
    const args = [String(pid ?? 0), binary, dir, pidFile(root), fallbackBinary, fallback ?? "", ticks(o.startTimeoutMs ?? START_TIMEOUT_MS), ticks(o.killGraceMs ?? KILL_GRACE_MS)];
    const env = { ...cleanEnv(), ...(o.relaunchId ? { [LAUNCH_ENV.id]: o.relaunchId } : {}) };
    const child = spawn("/bin/sh", ["-c", ORPHAN, "sh", LAUNCHER, ...args], { cwd: dir, env, detached: true, stdio: ["ignore", log, log] });
    return new Promise((resolve, reject) => {
      child.once("error", (err) => reject(new Error(`Couldn't start the launcher for ${dir}: ${err.message}`)));
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Couldn't start the launcher for ${dir}. See ${launchLog(root)}.`))));
    });
  } finally {
    closeSync(log);
  }
}

// The updater must finish staging before we give up the slot or quit.
async function stageInstalled(node: string, root: string, dir: string, pid: number | null, installed: string | null | undefined, o: LaunchOptions): Promise<void> {
  const log = openSync(launchLog(root), "a");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(node, [packageScript(process.platform === "darwin" ? "install-mac.mjs" : "install-linux.mjs"), "prepare", root, String(pid ?? 0),
        o.relaunchId ?? "", o.commit ?? "", installed ?? "", o.macSeal ?? ""], {
        cwd: dir, env: cleanEnv(), stdio: ["ignore", log, process.platform === "darwin" ? log : "pipe"],
      });
      // On Linux it says there what the user has to do, such as setting up the sandbox.
      let reason = "";
      child.stderr?.setEncoding("utf8").on("data", (text: string) => {
        reason += text;
        writeSync(log, text);
      });
      child.once("error", reject).once("close", code => {
        if (code === 0) resolve();
        else if (process.platform === "darwin") reject(new Error(`Could not stage Nimis.app. See ${launchLog(root)}.`));
        else reject(new Error(`Could not stage Nimis. ${reason.trim()}\n\nSee ${launchLog(root)}.`));
      });
    });
  } finally {
    closeSync(log);
  }
}

/** Whether the build in `dir` records itself in the pid file, which code from before relaunching doesn't. */
function writesPidFile(dir: string): boolean {
  try {
    return readFileSync(join(dir, "out", "main", "index.js"), "utf8").includes(PID_FILE);
  } catch {
    return false;
  }
}

/**
 * The launcher launchWhenExited runs. Arguments: $0 the pid to wait for (0 for none), $1 and $2 the
 * new app's Electron and folder, $3 the pid file, $4 and $5 the fallback's Electron and folder (empty
 * for none), $6 how many 0.2 s ticks the new app has to write its pid into the pid file, $7 how many
 * it then has to quit before it's killed.
 */
const LAUNCHER = `
while [ "$0" != 0 ] && kill -0 "$0" 2>/dev/null; do sleep 0.2; done
[ -z "$4" ] && exec "$1" "$2"
# Not dead, and not a zombie (which a shell that doesn't reap its children would leave).
alive() { s=$(ps -o stat= -p "$1" 2>/dev/null) && case "$s" in Z*) false ;; *) true ;; esac; }
${LAUNCH_ENV.watched}=1 "$1" "$2" &
child=$!
n=0
while [ "$n" -lt "$6" ]; do
  grep -qE '"pid":'"$child"'[,}]' "$3" 2>/dev/null && exit 0
  alive "$child" || break
  sleep 0.2
  n=$((n + 1))
done
echo "[nimis launcher] $2 didn't start (pid $child); starting $5 again instead."
kill "$child" 2>/dev/null
n=0
while alive "$child" && [ "$n" -lt "$7" ]; do sleep 0.2; n=$((n + 1)); done
kill -9 "$child" 2>/dev/null
[ "$2" = "$5" ] || export ${LAUNCH_ENV.failedUpdate}=1
${LAUNCH_ENV.fellBack}=1 exec "$4" "$5"
`;

/**
 * Starts the script $1 in the background with the other arguments, and exits. That leaves the launcher
 * nobody's child: as one of `pnpm run relaunch` in a thread, it would be stopped with that thread's
 * session as nimis quits (see SessionProcesses), and nothing would start nimis again.
 */
const ORPHAN = 'launcher=$1; shift; /bin/sh -c "$launcher" "$@" &';

/** What the running app records about itself, so `pnpm run relaunch` can ask it to quit. */
export interface RunningApp {
  pid: number;
  dir: string;
}

const PID_FILE = "nimis.pid";
/** Where the launcher writes what happened, in the run folder. */
const launchLog = (root: string) => join(root, "launch.log");
const pidFile = (root: string) => join(root, PID_FILE);

export function writePidFile(root: string, app: RunningApp): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(pidFile(root), JSON.stringify(app));
}

/**
 * Notes that the installed app `dir` (on macOS the bundle) started, so what's left of an update that was
 * cut off isn't needed: the version before it, in the staging folder beside the app (see launch.sh, and
 * clearStarted in mac-update.mjs). Before the pid file, which the updater waits for.
 */
export function confirmStarted(dir: string): void {
  const root = dirname(dir);
  // Going back later is safe; not starting because of this wouldn't be.
  const attempt = (note: () => void) => {
    try {
      note();
    } catch (err) {
      console.warn(`[nimis] Couldn't note that this version started: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  attempt(() => {
    for (const name of readdirSync(root).filter((n) => /^\.(stage-|nimis-[A-Za-z0-9]{6}$)/.test(n))) {
      attempt(() => writeFileSync(join(root, name, "started"), ""));
    }
  });
}

/**
 * Records that `app` started (see writePidFile). Whether to go on and resume the threads: without the
 * record (on a full disk, say) an app works all the same, except that `pnpm run relaunch` can't ask it
 * to quit. Not one a launcher is `watching`, which takes it for a build that doesn't start and replaces it.
 */
export function recordStarted(root: string, app: RunningApp, watching: boolean): boolean {
  try {
    writePidFile(root, app);
    return true;
  } catch (err) {
    console.warn(`[nimis] Couldn't record that Nimis started: ${err instanceof Error ? err.message : String(err)}`);
    return !watching;
  }
}

/** Removes the pid file if it's this process's. */
export function removePidFile(root: string, pid: number): void {
  if (readPidFile(root)?.pid === pid) rmSync(pidFile(root), { force: true });
}

export function readPidFile(root: string): RunningApp | null {
  try {
    return JSON.parse(readFileSync(pidFile(root), "utf8"));
  } catch {
    return null;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The processes that have `file` open (lsof), or null if that couldn't be found out. */
export async function processesUsing(file: string): Promise<number[] | null> {
  if (!existsSync(file)) return [];
  try {
    const { stdout } = await promisify(execFile)("lsof", ["-t", "--", file]);
    return stdout.split("\n").filter(Boolean).map(Number);
  } catch (err) {
    // Linux without lsof: read /proc instead.
    if (lsofMissing(err)) return procOpeners(file);
    // lsof exits 1, printing nothing, when no process has the file open.
    const e = err as { code?: unknown; stdout?: string };
    return e.code === 1 && !e.stdout ? [] : null;
  }
}

/**
 * Which of the database's openers are the recorded nimis (`recorded`, its pid): the process itself,
 * or its Electron utility child, which runs the backend. A pid file left by a crash may name some
 * other process by now, so the recorded nimis is the one only if one of these has the database open.
 */
export async function databaseOwners(openers: number[], recorded: number | undefined): Promise<Set<number>> {
  const owners = new Set<number>();
  if (recorded === undefined) return owners;
  for (const pid of openers) {
    if (pid === recorded) owners.add(pid);
    else if (process.platform !== "win32") {
      // macOS ps and Linux procps both take these columns.
      const ps: { stdout: string } | null = await promisify(execFile)("/bin/ps", ["-p", String(pid), "-o", "ppid=,command="]).catch(() => null);
      const fields: string[] | undefined = ps?.stdout.trim().split(/\s+/);
      if (Number(fields?.[0]) === recorded && fields?.includes("--type=utility")) owners.add(pid);
    }
  }
  return owners;
}

/** Where `dir` (an app's folder) gets its code: its origin remote, its commit, and the branch it's on, if any. */
export async function describeCheckout(root: string, dir: string): Promise<{ source: string; commit: string; branch: string | null } | null> {
  try {
    if (isInstalled(dir)) return JSON.parse(readFileSync(join(dir, "build.json"), "utf8"));
    const source = await git(dir, "config", "--get", "remote.origin.url");
    const commit = await git(dir, "rev-parse", "HEAD");
    const branch = await git(dir, "rev-parse", "--abbrev-ref", "HEAD");
    if (branch !== "HEAD") return { source, commit, branch };
    // Slots are on a detached HEAD; the launch record says which branch it was built from.
    const launched = launchedSlot(root);
    return { source, commit, branch: launched && same(launched.dir, dir) && launched.commit === commit ? launched.branch : null };
  } catch {
    return null;
  }
}

// Read the desktop policy directly, including profiles not yet migrated.
function checkCliPolicy(file: string): boolean {
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()) return false;
    const row = db.prepare("SELECT value FROM settings WHERE key = 'relaunchPolicy'").get();
    const policy = row && JSON.parse(String(row.value));
    if (policy === "never") throw new Error("Automatic relaunches are disabled in Settings.");
    return policy === "approve" || policy === "assistant";
  } finally {
    db.close();
  }
}

export interface RelaunchFromCliOptions {
  root: string;
  source: string;
  branch: string;
  /** Relaunch even if the build's code doesn't match the database. */
  force: boolean;
  database: string;
  log: (line: string) => void;
  /** How long to wait for the running nimis to quit before saying the new one starts when it does. */
  quitTimeoutMs?: number;
  /** Overrides for tests. */
  confirmInTest?: (message: string) => Promise<boolean>;
  verify?: typeof verifyBuild;
  build?: (o: BuildOptions) => Promise<BuiltApp>;
  launch?: (root: string, dir: string, pid: number | null) => void;
  processesUsing?: (file: string) => Promise<number[] | null>;
}

/**
 * `pnpm run relaunch`: builds the branch, then hands over from the running nimis to the build. The
 * build is started by a detached launcher that waits for the running nimis to exit, which is then
 * asked to quit (SIGTERM, which it treats as a normal quit). Only a nimis that recorded itself in the
 * pid file is asked to; any other process with the database open (a build from before relaunching
 * existed, say) has to be quit by hand first, or two would share the database.
 */
export async function relaunchFromCli(o: RelaunchFromCliOptions): Promise<void> {
  if (isolatedTest() && (!o.confirmInTest || !o.build || !o.launch || !o.processesUsing)) {
    throw new Error("CLI relaunch tests require isolated confirmation, build, launch and process adapters.");
  }
  checkCliPolicy(o.database);
  const findOpeners = o.processesUsing ?? processesUsing;
  // Checked before building as well, so a missing lsof doesn't cost a whole build first.
  if (!(await findOpeners(o.database)) && existsSync(o.database)) {
    throw new Error("Couldn't check whether Nimis is running (lsof didn't work), so nothing was built. Install lsof, or quit Nimis and start a build by hand.");
  }
  const built = await (o.build ?? buildBranch)({
    root: o.root,
    source: o.source,
    branch: o.branch,
    running: readPidFile(o.root)?.dir,
    onStep: (step) => o.log(`\n== ${step}`),
    onLine: o.log,
  });
  o.log(`\nBuilt ${o.branch} at ${built.commit.slice(0, 7)} (${built.subject}) in ${built.dir}.`);

  const database = readDatabaseState(o.database);
  const warning = migrationWarning(built, database);
  const migrations = (built.migrations?.length ?? 0) - database.version;
  const automatic = checkCliPolicy(o.database);
  if (warning && !automatic && !o.force) throw new Error(`${warning}\nRun again with --force to relaunch anyway.`);

  const message = [
    "Every thread’s session will stop.",
    signsBuild(built.macSeal) && "This signs the build with your local Nimis identity. Only approve code you trust with Nimis’s permissions.",
    migrations > 0 && `Database changes on startup: ${migrations}. These persist even if Nimis rolls back.`,
    warning,
    `Commit: ${built.commit}`,
    `Branch: ${built.branch}`,
  ].filter(Boolean).join("\n\n");
  const confirm = isolatedTest() ? o.confirmInTest! : confirmCliRelaunch;
  if (automatic) o.log(message);
  else if (!(await confirm(message))) {
    throw new Error("Relaunch wasn't confirmed. Use Settings if a graphical prompt isn't available.");
  }
  // Checked now, after the build, since nimis may have been started or quit meanwhile.
  const recorded = readPidFile(o.root);
  const openers = await findOpeners(o.database);
  // Without lsof, nothing can be told about who has the database open, so nothing is signalled or started.
  if (!openers && existsSync(o.database)) {
    throw new Error(`Couldn't check whether Nimis is running (lsof didn't work), so nothing was started. Quit Nimis, then start ${built.dir} by hand.`);
  }
  const owners = await databaseOwners(openers ?? [], recorded?.pid);
  const running = owners.size ? recorded : null;
  const others = (openers ?? []).filter((pid) => !owners.has(pid));
  if (others.length) {
    throw new Error(
      `Process ${others.join(", ")} has Nimis's database open but can't be asked to quit (it may be a Nimis from before relaunching existed). Quit it, then run this again.`,
    );
  }

  // An installed app's update locks and checks the approved seal while staging. A slot runs
  // directly, so hold the build lock from final verification until the handoff is recorded.
  const packaged = process.platform === "darwin" || !!built.macSeal;
  const unlock = packaged ? undefined : lockRunFolder(o.root);
  try {
    await (o.verify ?? verifyBuild)(built);
    if (!checkCliPolicy(o.database) && automatic) throw new Error("Relaunch policy changed. Retry to confirm.");
    const latest = migrationWarning(built, readDatabaseState(o.database));
    if (latest && latest !== warning) throw new Error(latest);
    if (o.launch) o.launch(o.root, built.dir, running?.pid ?? null);
    else await launchWhenExited(o.root, built.dir, running?.pid ?? null, { commit: built.commit, macSeal: built.macSeal, fallback: packaged ? running?.dir : undefined });
    recordLaunch(o.root, built);
  } finally {
    unlock?.();
  }
  if (!running) {
    o.log("Started Nimis.");
    return;
  }
  // Staging a package can take minutes. Never signal a recycled PID.
  if (!o.launch && packaged) {
    const current = readPidFile(o.root);
    const stillOpen = await findOpeners(o.database);
    if (!current || current.pid !== running.pid || current.dir !== running.dir ||
        !stillOpen?.length || !stillOpen.every(pid => owners.has(pid))) {
      o.log("Database ownership changed during staging. No process was signalled.");
      return;
    }
  }
  o.log(`Asking Nimis (pid ${running.pid}) to quit; the new build starts once it has…`);
  process.kill(running.pid, "SIGTERM");
  const deadline = Date.now() + (o.quitTimeoutMs ?? 30_000);
  while (isAlive(running.pid)) {
    if (Date.now() > deadline) {
      o.log(`Nimis (pid ${running.pid}) hasn't quit yet. The new build will start as soon as it does.`);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  o.log("Nimis quit; the new build is starting.");
}

export interface RelauncherOptions {
  root: string;
  /** The folder the running app was started from. */
  running: string;
  /** What the database the app is using has run. */
  database: () => DatabaseState;
  emit: (state: RelaunchState) => void;
  /** Quits the app normally, so threads are left to resume in the new one. */
  quit: () => void;
  /**
   * Why the running app can't be started again as it is, if it can't: one run by `pnpm run dev` loads
   * its UI from a dev server that goes with it. Then it isn't a fallback for a build that won't start either.
   */
  cannotRestart?: string;
  /**
   * The app's own process, whose exit the new build waits for (it holds the single-instance lock until
   * then). This process by default; the backend's process passes the main process's.
   */
  appPid?: number;
  /** Overrides for tests. */
  build?: (o: BuildOptions) => Promise<BuiltApp>;
  launch?: (root: string, dir: string, pid: number | null, o: LaunchOptions) => void | Promise<void>;
  verify?: (built: BuiltApp) => Promise<void>;
  /** The relaunch this app was started for, if a thread asked for one (see launchedFor). */
  launchedFor?: { id: string; fellBack: boolean } | null;
  /** When this app was started, if that was because an update failed (see fellBackAt). */
  fellBackAt?: number | null;
  describeWorktree?: (path: string) => Promise<LocalCheckout>;
}

/** Checks a slot still holds the build it was said to: `pnpm run relaunch` may have built over it since. */
export async function verifyBuild(built: BuiltApp): Promise<void> {
  const commit = await git(built.dir, "rev-parse", "HEAD").catch(() => null);
  if (commit !== built.commit || !existsSync(join(built.dir, "out", "main", "index.js"))) {
    throw new Error(`The build of ${built.branch} has changed since it finished (was something else built meanwhile?). Build it again.`);
  }
}

/** What to relaunch into: the code running now, a branch as it is on the app's remote, or the branch a checkout on this machine has checked out. */
export type RelaunchTarget = { kind: "current" } | { kind: "branch"; branch: string } | { kind: "worktree"; path: string };

/** Code ready to relaunch into (see Relauncher.prepare). */
export interface PreparedRelaunch {
  /** What it runs, for people: "main at 1a2b3c4 (Fix the thing)". */
  label: string;
  /** The build, unless it's the code running now. */
  built: BuiltApp | null;
  /** Why running it needs confirming (see migrationWarning), or null. */
  warning: string | null;
  /** How many changes it makes to nimis's database, which stay made if the launcher has to start this code again instead. */
  migrates: number;
  /** Where the launcher writes what happened, as a build that won't start leaves it. */
  log: string;
}

/** A git checkout on this machine, with the branch it has checked out. */
export interface LocalCheckout {
  dir: string;
  branch: string;
  commit: string;
}

/**
 * The nimis checkout at `path` (absolute), to build its branch from. Refuses one with uncommitted
 * changes, which the build wouldn't include, one with no branch checked out, and anything that isn't nimis.
 */
export async function describeWorktree(path: string): Promise<LocalCheckout> {
  if (!existsSync(path)) throw new Error(`There's no folder ${path}.`);
  const dir = await checkoutRoot(path).catch(() => {
    throw new Error(`${path} isn't a git checkout.`);
  });
  let name: unknown;
  try {
    name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
  } catch {
    name = null;
  }
  if (name !== "nimis") throw new Error(`${dir} isn't a checkout of Nimis.`);
  const branch = await git(dir, "symbolic-ref", "--quiet", "--short", "HEAD").catch(() => {
    throw new Error(`${dir} has no branch checked out. Check one out (or create one) first.`);
  });
  // Untracked files too, whatever the user's status.showUntrackedFiles says: the build wouldn't have them either.
  const status = await git(dir, "status", "--porcelain", "--untracked-files=normal");
  if (status) {
    throw new Error(`${dir} has uncommitted changes, which the build wouldn't include. Commit them to ${branch} first, then try again.`);
  }
  return { dir, branch, commit: await git(dir, "rev-parse", "HEAD") };
}

/** The app's side of relaunching: one build at a time, then a relaunch into it. */
export class Relauncher {
  private state: RelaunchState = { status: "idle" };
  private ready: BuiltApp | null = null;

  constructor(private o: RelauncherOptions) {}

  /** The relaunch a thread asked for that this app was started for, and whether it's the old code started again instead. */
  get launchedFor(): { id: string; fellBack: boolean } | null {
    return this.o.launchedFor ?? null;
  }

  /** What the app is running and how the build is going, or null if the app isn't running from a git checkout. */
  async info(): Promise<RelaunchInfo | null> {
    const running = await describeCheckout(this.o.root, this.o.running);
    return running && { running: { branch: running.branch, commit: running.commit }, state: this.state, ...(this.o.fellBackAt ? { fellBackAt: this.o.fellBackAt } : {}) };
  }

  /** Starts building `branch`; resolves once it has started. */
  async build(branch: string): Promise<void> {
    const { done } = await this.startBuild(branch);
    // Its outcome is in the state; nothing waits for it here.
    done.catch(() => {});
  }

  /**
   * Starts building `branch` (from the checkout `from`, if given), sharing the state Settings shows.
   * Throws if it can't start; `done` settles with the build.
   */
  private async startBuild(branch: string, from?: string): Promise<{ done: Promise<BuiltApp> }> {
    if (isolatedTest() && !this.o.build) throw new Error("Real builds are disabled in tests.");
    branch = branch.trim();
    if (!branch) throw new Error("Enter a branch to build.");
    if (this.state.status === "building") throw new Error(`Nimis is already building ${this.state.branch}.`);
    if (this.state.status === "relaunching") throw new Error("Nimis is relaunching.");
    // Building from here on, before anything is awaited, so a second request can't start another.
    const before = this.state;
    const readyBefore = this.ready;
    this.ready = null;
    this.set({ status: "building", branch, step: "Starting" });
    const running = await describeCheckout(this.o.root, this.o.running);
    if (!running) {
      this.ready = readyBefore;
      this.set(before);
      throw new Error("This Nimis isn't running from a git checkout, so it can't build another branch.");
    }
    const done = (this.o.build ?? buildBranch)({
      root: this.o.root,
      source: running.source,
      branch,
      ...(from ? { from } : {}),
      running: this.o.running,
      onStep: (step) => this.set({ status: "building", branch, step }),
    })
      .then((built) => {
        this.ready = built;
        this.set({ status: "ready", branch, commit: built.commit, subject: built.subject, macSeal: built.macSeal, warning: migrationWarning(built, this.o.database()) });
        return built;
      })
      // Anything going wrong, reading the database included, ends the build, so another can start.
      .catch((err: unknown) => {
        this.set({ status: "failed", branch, error: err instanceof Error ? err.message : String(err) });
        throw err;
      });
    return { done };
  }

  /** Quits into the ready build. `confirmed` is the warning the user agreed to, if it had one. */
  async relaunch(confirmed: string | null, macSeal?: string): Promise<void> {
    const built = this.ready;
    if (!built || this.state.status !== "ready") throw new Error("There's no build ready to relaunch into.");
    if (built.macSeal !== (macSeal ?? undefined)) throw new Error("The build changed. Review the current build before relaunching.");
    await this.launchBuild(built, confirmed, null);
  }

  /**
   * Gets `target` ready to relaunch into, building it if it's other code (which Settings shows as it
   * goes). Changes nothing else: a build that fails throws, with the app as it was.
   */
  async prepare(target: RelaunchTarget): Promise<PreparedRelaunch> {
    const log = launchLog(this.o.root);
    if (target.kind === "current") {
      if (this.o.cannotRestart) throw new Error(this.o.cannotRestart);
      if (this.state.status === "relaunching") throw new Error("Nimis is relaunching.");
      const running = await describeCheckout(this.o.root, this.o.running);
      const label = running ? `the code it runs now (${running.branch ?? "a detached checkout"} at ${running.commit.slice(0, 7)})` : "the code it runs now";
      return { label, built: null, warning: null, migrates: 0, log };
    }
    let from: LocalCheckout | null = null;
    if (target.kind === "worktree") from = await (this.o.describeWorktree ?? describeWorktree)(target.path);
    const { done } = await this.startBuild(target.kind === "branch" ? target.branch : from!.branch, from?.dir);
    const built = await done;
    if (from && built.commit !== from.commit) {
      throw new Error(`${from.dir} moved on to another commit while it was being built. Try again.`);
    }
    const where = from ? `, from ${from.dir}` : "";
    const database = this.o.database();
    return {
      label: `${built.branch} at ${built.commit.slice(0, 7)} (${built.subject})${where}`,
      built,
      warning: migrationWarning(built, database),
      migrates: Math.max(0, (built.migrations?.length ?? 0) - database.version),
      log,
    };
  }

  /**
   * Quits into what prepare() made ready. `prepared.warning` is the one the user agreed to; a build
   * that now needs another (the database moved on meanwhile) throws instead. `id` goes to the app
   * that starts (see launchedFor), so it can tell the thread that asked how the relaunch went.
   */
  async relaunchInto(prepared: PreparedRelaunch, id: string, recheck?: () => void): Promise<void> {
    if (this.state.status === "relaunching") throw new Error("Nimis is already relaunching.");
    // Another build may be going into the very slot this one is in.
    if (this.state.status === "building") throw new Error(`Nimis is building ${this.state.branch}. Try again once that's done.`);
    if (prepared.built) await this.launchBuild(prepared.built, prepared.warning, id, recheck);
    else await this.launchAndQuit(this.o.running, null, prepared.label, id);
  }

  private async launchBuild(built: BuiltApp, confirmed: string | null, id: string | null, recheck?: () => void): Promise<void> {
    await (this.o.verify ?? verifyBuild)(built);
    // Read again: the database may have moved on since the build finished. If it has, ask again.
    const warning = migrationWarning(built, this.o.database());
    if (warning && warning !== confirmed) {
      if (this.state.status === "ready" && this.ready === built) this.set({ ...this.state, warning });
      throw new Error(warning);
    }
    recheck?.();
    await this.launchAndQuit(built.dir, built, built.branch, id);
  }

  private async launchAndQuit(dir: string, built: BuiltApp | null, branch: string, id: string | null): Promise<void> {
    // The launcher waits for this process to exit: until then it holds the single-instance lock. If
    // the new app doesn't start, it starts this one's code again, unless that can't be started as it is.
    if (this.state.status === "relaunching") throw new Error("Nimis is already relaunching.");
    if (isolatedTest() && !this.o.launch) throw new Error("App launch is disabled in tests.");
    const before = this.state;
    this.set({ status: "relaunching", branch });
    try {
      await (this.o.launch ?? launchWhenExited)(this.o.root, dir, this.o.appPid ?? process.pid, {
        fallback: this.o.cannotRestart ? null : this.o.running, relaunchId: id, commit: built?.commit, macSeal: built?.macSeal,
      });
    } catch (error) {
      this.set(before);
      throw error;
    }
    if (built) recordLaunch(this.o.root, built);
    this.o.quit();
  }

  private set(state: RelaunchState): void {
    this.state = state;
    this.o.emit(state);
  }
}
