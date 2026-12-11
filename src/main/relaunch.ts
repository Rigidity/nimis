import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RelaunchInfo, RelaunchState } from "@shared/types";
import { git } from "./git";

/**
 * Running nimis from a branch. The app runs from nimis's own clones of the repo (two "slots" in
 * the run folder), never from the user's checkout or a thread's worktree, so edits and worktree
 * cleanups can't change or delete the running app. A new build goes into a slot that is neither
 * running nor the last one launched, and the app only quits once that build has succeeded.
 */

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
  dir: string;
  branch: string;
  commit: string;
  subject: string;
  /** How many migrations its code knows, or null if that couldn't be read. */
  migrations: number | null;
}

/** Runs a shell command in `cwd`, passing on each line it prints; rejects with the output's tail if it fails. */
export type CommandRunner = (command: string, cwd: string, onLine: (line: string) => void, signal?: AbortSignal) => Promise<void>;

export interface BuildOptions {
  root: string;
  /** The repo to clone and fetch from (a URL or a path). */
  source: string;
  branch: string;
  /** The folder the running app was started from, which mustn't be built over. */
  running?: string;
  onStep?: (step: string) => void;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  /** How npm runs; tests run it without a login shell. */
  run?: CommandRunner;
  /** How the build's migrations are counted; tests stub it. */
  countMigrations?: (dir: string) => Promise<number | null>;
}

/**
 * The environment for anything nimis starts to build or launch itself: without what Electron and
 * npm set for this process, which would make a child run as plain Node, load a dev server's URL,
 * or pick up the npm script this process was started by.
 */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ELECTRON_") || key.startsWith("npm_")) delete env[key];
  }
  return env;
}

/** Runs a command through the user's login shell, like setup scripts, so npm is on PATH even for an app started from Finder. */
export const loginShell: CommandRunner = (command, cwd, onLine, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.SHELL || "/bin/sh", ["-lc", command], { cwd, env: cleanEnv(), signal });
    const tail: string[] = [];
    let partial = "";
    const take = (chunk: Buffer) => {
      const lines = (partial + chunk.toString()).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        onLine(line);
        tail.push(line);
        if (tail.length > 20) tail.shift();
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => {
      if (partial) tail.push(partial);
      if (code === 0) resolve();
      else reject(new Error(`\`${command}\` failed${code === null ? "" : ` (exit ${code})`}:\n${tail.join("\n")}`));
    });
  });

/** Reads how many migrations a build's code knows, by importing its db.ts with its own tsx. */
export async function countMigrations(dir: string): Promise<number | null> {
  let out = "";
  try {
    await loginShell(`./node_modules/.bin/tsx --eval "import('./src/main/db.ts').then((m) => console.log('migrations=' + m.MIGRATIONS.length))"`, dir, (line) => (out += `${line}\n`));
  } catch {
    return null;
  }
  const match = /migrations=(\d+)/.exec(out);
  return match ? Number(match[1]) : null;
}

/** The schema version of a nimis database, or 0 if there's none yet. */
export function databaseVersion(file: string): number {
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

/** What's wrong with launching a build against a database at `version`, or null if nothing is. */
export function migrationWarning(build: Pick<BuiltApp, "migrations" | "branch">, version: number): string | null {
  if (build.migrations === null) return `Couldn't tell whether ${build.branch} knows every change made to nimis's database, so it may not work with your threads.`;
  if (build.migrations < version) {
    return `${build.branch} is older than nimis's database (it knows ${build.migrations} of its ${version} changes), so it may not work with your threads, and switching back may not undo anything it writes.`;
  }
  return null;
}

function same(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(a) === real(b);
}

/** The slot last launched, recorded by recordLaunch. */
export function launchedSlot(root: string): { dir: string; branch: string; commit: string } | null {
  try {
    return JSON.parse(readFileSync(join(root, "launched.json"), "utf8"));
  } catch {
    return null;
  }
}

export function recordLaunch(root: string, build: Pick<BuiltApp, "dir" | "branch" | "commit">): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "launched.json"), JSON.stringify({ dir: build.dir, branch: build.branch, commit: build.commit }));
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
  const run = o.run ?? loginShell;
  const step = (s: string) => o.onStep?.(s);
  const line = (l: string) => o.onLine?.(l);
  const dir = slotToBuild(o.root, o.running);

  step("Fetching");
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(o.root, { recursive: true });
    rmSync(dir, { recursive: true, force: true });
    await git(o.root, { signal: o.signal }, "clone", "--quiet", "--no-checkout", o.source, dir);
  } else {
    await git(dir, "remote", "set-url", "origin", o.source);
  }
  await git(dir, { signal: o.signal }, "fetch", "--quiet", "--prune", "origin");
  let commit: string;
  try {
    commit = await git(dir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${o.branch}^{commit}`);
  } catch {
    throw new Error(`There's no branch ${o.branch} on ${o.source}.`);
  }

  step(`Checking out ${o.branch}`);
  await git(dir, "checkout", "--quiet", "--force", "--detach", commit);
  // The slot is nimis's own: drop anything a previous build left, but keep the installed packages.
  await git(dir, "clean", "-fdxq", "-e", "/node_modules");

  const lockfile = join(dir, "package-lock.json");
  const hash = existsSync(lockfile) ? createHash("sha256").update(readFileSync(lockfile)).digest("hex") : "";
  const installed = join(dir, "node_modules", ".nimis-lockfile-hash");
  if (!existsSync(installed) || readFileSync(installed, "utf8") !== hash) {
    step("Installing dependencies");
    await run("npm ci --no-audit --no-fund", dir, line, o.signal);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(installed, hash);
  }

  step("Building");
  await run("npm run build", dir, line, o.signal);
  if (!existsSync(join(dir, "out", "main", "index.js"))) throw new Error(`Building ${o.branch} didn't produce out/main/index.js.`);

  step("Checking the database version");
  const migrations = await (o.countMigrations ?? countMigrations)(dir);
  const subject = await git(dir, "log", "-1", "--format=%s", commit);
  return { dir, branch: o.branch, commit, subject, migrations };
}

/** The Electron binary a build's packages installed. */
export function electronBinary(dir: string): string {
  const electron = join(dir, "node_modules", "electron");
  return join(electron, "dist", readFileSync(join(electron, "path.txt"), "utf8").trim());
}

/**
 * Starts the app in `dir` once process `pid` has exited (at once without a pid), from a detached
 * shell that outlives whoever calls this. Its output goes to `launch.log` in the run folder.
 */
export function launchWhenExited(root: string, dir: string, pid: number | null): void {
  const binary = electronBinary(dir);
  if (!existsSync(binary)) throw new Error(`There's no Electron in ${dir}; build it again.`);
  mkdirSync(root, { recursive: true });
  const log = openSync(join(root, "launch.log"), "a");
  try {
    const wait = pid === null ? "" : 'while kill -0 "$0" 2>/dev/null; do sleep 0.2; done; ';
    const child = spawn("/bin/sh", ["-c", `${wait}exec "$1" "$2"`, String(pid ?? 0), binary, dir], {
      cwd: dir,
      env: cleanEnv(),
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/** What the running app records about itself, so `npm run relaunch` can ask it to quit. */
export interface RunningApp {
  pid: number;
  dir: string;
}

const pidFile = (root: string) => join(root, "nimis.pid");

export function writePidFile(root: string, app: RunningApp): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(pidFile(root), JSON.stringify(app));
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

/** The running app from the pid file, if it's still running. */
export function runningApp(root: string): RunningApp | null {
  const app = readPidFile(root);
  return app && isAlive(app.pid) ? app : null;
}

/** Where `dir` (an app's folder) gets its code: its origin remote, its commit, and the branch it's on, if any. */
export async function describeCheckout(root: string, dir: string): Promise<{ source: string; commit: string; branch: string | null } | null> {
  try {
    const source = await git(dir, "remote", "get-url", "origin");
    const commit = await git(dir, "rev-parse", "HEAD");
    const launched = launchedSlot(root);
    if (launched && same(launched.dir, dir) && launched.commit === commit) return { source, commit, branch: launched.branch };
    const branch = await git(dir, "rev-parse", "--abbrev-ref", "HEAD");
    return { source, commit, branch: branch === "HEAD" ? null : branch };
  } catch {
    return null;
  }
}

export interface RelauncherOptions {
  root: string;
  /** The folder the running app was started from. */
  running: string;
  /** The schema version of the database the app is using. */
  databaseVersion: () => number;
  emit: (state: RelaunchState) => void;
  /** Quits the app normally, so threads are left to resume in the new one. */
  quit: () => void;
  /** Overrides for tests. */
  build?: (o: BuildOptions) => Promise<BuiltApp>;
  launch?: (root: string, dir: string, pid: number | null) => void;
}

/** The app's side of relaunching: one build at a time, then a relaunch into it. */
export class Relauncher {
  private state: RelaunchState = { status: "idle" };
  private ready: BuiltApp | null = null;

  constructor(private o: RelauncherOptions) {}

  /** What the app is running and how the build is going, or null if the app isn't running from a git checkout. */
  async info(): Promise<RelaunchInfo | null> {
    const running = await describeCheckout(this.o.root, this.o.running);
    return running && { running: { branch: running.branch, commit: running.commit }, state: this.state };
  }

  /** Starts building `branch`; resolves once it has started. */
  async build(branch: string): Promise<void> {
    branch = branch.trim();
    if (!branch) throw new Error("Enter a branch to build.");
    if (this.state.status === "building") throw new Error(`nimis is already building ${this.state.branch}.`);
    const running = await describeCheckout(this.o.root, this.o.running);
    if (!running) throw new Error("This nimis isn't running from a git checkout, so it can't build another branch.");
    this.ready = null;
    this.set({ status: "building", branch, step: "Starting" });
    void (this.o.build ?? buildBranch)({
      root: this.o.root,
      source: running.source,
      branch,
      running: this.o.running,
      onStep: (step) => this.set({ status: "building", branch, step }),
    }).then(
      (built) => {
        this.ready = built;
        this.set({ status: "ready", branch, commit: built.commit, subject: built.subject, warning: migrationWarning(built, this.o.databaseVersion()) });
      },
      (err: unknown) => this.set({ status: "failed", branch, error: err instanceof Error ? err.message : String(err) }),
    );
  }

  /** Quits into the ready build. */
  async relaunch(confirmed: boolean): Promise<void> {
    const built = this.ready;
    if (!built || this.state.status !== "ready") throw new Error("There's no build ready to relaunch into.");
    // Read again: the database may have moved on since the build finished.
    const warning = migrationWarning(built, this.o.databaseVersion());
    if (warning && !confirmed) throw new Error(warning);
    (this.o.launch ?? launchWhenExited)(this.o.root, built.dir, process.pid);
    recordLaunch(this.o.root, built);
    this.o.quit();
  }

  private set(state: RelaunchState): void {
    this.state = state;
    this.o.emit(state);
  }
}
