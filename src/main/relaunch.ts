import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { RelaunchInfo, RelaunchState } from "@shared/types";
import { APPLIED_MIGRATIONS_KEY, migrationHash } from "./db";
import { git, realPath } from "./git";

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
  /** The folder the running app was started from, which mustn't be built over. */
  running?: string;
  onStep?: (step: string) => void;
  onLine?: (line: string) => void;
  /** How npm runs; tests run it without a login shell. */
  run?: CommandRunner;
  /** How the build's migrations are read; tests stub it. */
  readMigrations?: (dir: string) => Promise<string[] | null>;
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
  if (migrations === null) return `Couldn't tell whether ${branch} knows every change made to nimis's database, so it may not work with your threads.`;
  if (migrations.length < db.version) {
    return `${branch} is older than nimis's database (it knows ${migrations.length} of its ${db.version} changes), so it may not work with your threads, and switching back may not undo anything it writes.`;
  }
  // A change with the same number but different contents: one on a branch that was revised, or a
  // different branch's. The database ran the other one, and won't run this one.
  const differs = migrations.slice(0, db.version).findIndex((hash, i) => db.applied[i] != null && db.applied[i] !== hash);
  if (differs !== -1) {
    return `${branch} changes nimis's database differently from the code that last ran it (change ${differs + 1} isn't the same), so it may not work with your threads.`;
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
  const unlock = lockRunFolder(o.root);
  try {
    return await buildUnlocked(o);
  } finally {
    unlock();
  }
}

/**
 * Takes the run folder for one build at a time, across processes (the app and `npm run relaunch`
 * would otherwise pick the same slot). A lock whose process is gone is taken over. Returns the release.
 */
export function lockRunFolder(root: string): () => void {
  mkdirSync(root, { recursive: true });
  const lock = join(root, "build.lock");
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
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
          `nimis is already building in ${root}${holder ? ` (process ${holder})` : ""}. Wait for that build to finish, or delete ${lock} if no build is running.`,
        );
      }
      rmSync(lock, { force: true });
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
    rmSync(dir, { recursive: true, force: true });
    await git(o.root, "clone", "--quiet", "--no-checkout", o.source, dir);
  } else {
    await git(dir, "remote", "set-url", "origin", o.source);
  }
  // --prune, so a branch deleted from the remote isn't built from what's left of it.
  await git(dir, "fetch", "--quiet", "--prune", "origin");
  let commit: string;
  try {
    commit = await git(dir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${o.branch}^{commit}`);
  } catch {
    throw new Error(`There's no branch ${o.branch} on ${o.source}.`);
  }

  step(`Checking out ${o.branch}`);
  await git(dir, "checkout", "--quiet", "--force", "--detach", commit);
  // The slot is nimis's own: drop anything a previous build left, ignored files included (out/),
  // but keep the installed packages.
  await git(dir, "clean", "-fdxq", "-e", "/node_modules");

  const lockfile = join(dir, "package-lock.json");
  const hash = existsSync(lockfile) ? createHash("sha256").update(readFileSync(lockfile)).digest("hex") : "";
  const installed = join(dir, "node_modules", ".nimis-lockfile-hash");
  if (!existsSync(installed) || readFileSync(installed, "utf8") !== hash) {
    step("Installing dependencies");
    // Forget the last install first, so one that fails partway is redone next time.
    rmSync(installed, { force: true });
    await run("npm ci --no-audit --no-fund", dir, line);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(installed, hash);
  }

  step("Building");
  await run("npm run build", dir, line);
  if (!existsSync(join(dir, "out", "main", "index.js"))) throw new Error(`Building ${o.branch} didn't produce out/main/index.js.`);

  step("Checking the database version");
  const migrations = await (o.readMigrations ?? readMigrations)(dir);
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
    child.on("error", (err) => console.error(`[nimis] Couldn't start the launcher for ${dir}: ${err.message}`));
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

/** The processes that have `file` open (lsof), or null if that couldn't be found out. */
export async function processesUsing(file: string): Promise<number[] | null> {
  if (!existsSync(file)) return [];
  try {
    const { stdout } = await promisify(execFile)("lsof", ["-t", "--", file]);
    return stdout.split("\n").filter(Boolean).map(Number);
  } catch (err) {
    // lsof exits 1, printing nothing, when no process has the file open.
    const e = err as { code?: unknown; stdout?: string };
    return e.code === 1 && !e.stdout ? [] : null;
  }
}

/** Where `dir` (an app's folder) gets its code: its origin remote, its commit, and the branch it's on, if any. */
export async function describeCheckout(root: string, dir: string): Promise<{ source: string; commit: string; branch: string | null } | null> {
  try {
    const source = await git(dir, "remote", "get-url", "origin");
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
  build?: (o: BuildOptions) => Promise<BuiltApp>;
  launch?: (root: string, dir: string, pid: number | null) => void;
  processesUsing?: (file: string) => Promise<number[] | null>;
}

/**
 * `npm run relaunch`: builds the branch, then hands over from the running nimis to the build. The
 * build is started by a detached launcher that waits for the running nimis to exit, which is then
 * asked to quit (SIGTERM, which it treats as a normal quit). Only a nimis that recorded itself in the
 * pid file is asked to; any other process with the database open (a build from before relaunching
 * existed, say) has to be quit by hand first, or two would share the database.
 */
export async function relaunchFromCli(o: RelaunchFromCliOptions): Promise<void> {
  const findOpeners = o.processesUsing ?? processesUsing;
  // Checked before building as well, so a missing lsof doesn't cost a whole build first.
  if (!(await findOpeners(o.database)) && existsSync(o.database)) {
    throw new Error("Couldn't check whether nimis is running (lsof didn't work), so nothing was built. Install lsof, or quit nimis and start a build by hand.");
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

  const warning = migrationWarning(built, readDatabaseState(o.database));
  if (warning && !o.force) throw new Error(`${warning}\nRun again with --force to relaunch anyway.`);

  // Checked now, after the build, since nimis may have been started or quit meanwhile.
  const recorded = readPidFile(o.root);
  const openers = await findOpeners(o.database);
  // Without lsof, nothing can be told about who has the database open, so nothing is signalled or started.
  if (!openers && existsSync(o.database)) {
    throw new Error(`Couldn't check whether nimis is running (lsof didn't work), so nothing was started. Quit nimis, then start ${built.dir} by hand.`);
  }
  // The recorded nimis is the one only if it has the database open: a pid file left by a crash may
  // name some other process by now.
  const running = recorded && openers?.includes(recorded.pid) ? recorded : null;
  const others = (openers ?? []).filter((pid) => pid !== running?.pid);
  if (others.length) {
    throw new Error(
      `Process ${others.join(", ")} has nimis's database open but can't be asked to quit (it may be a nimis from before relaunching existed). Quit it, then run this again.`,
    );
  }

  (o.launch ?? launchWhenExited)(o.root, built.dir, running?.pid ?? null);
  recordLaunch(o.root, built);
  if (!running) {
    o.log("Started nimis.");
    return;
  }
  o.log(`Asking nimis (pid ${running.pid}) to quit; the new build starts once it has…`);
  process.kill(running.pid, "SIGTERM");
  const deadline = Date.now() + (o.quitTimeoutMs ?? 30_000);
  while (isAlive(running.pid)) {
    if (Date.now() > deadline) {
      o.log(`nimis (pid ${running.pid}) hasn't quit yet. The new build will start as soon as it does.`);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  o.log("nimis quit; the new build is starting.");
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
  /** Overrides for tests. */
  build?: (o: BuildOptions) => Promise<BuiltApp>;
  launch?: (root: string, dir: string, pid: number | null) => void;
  verify?: (built: BuiltApp) => Promise<void>;
}

/** Checks a slot still holds the build it was said to: `npm run relaunch` may have built over it since. */
export async function verifyBuild(built: BuiltApp): Promise<void> {
  const commit = await git(built.dir, "rev-parse", "HEAD").catch(() => null);
  if (commit !== built.commit || !existsSync(join(built.dir, "out", "main", "index.js"))) {
    throw new Error(`The build of ${built.branch} has changed since it finished (was something else built meanwhile?). Build it again.`);
  }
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
    if (this.state.status === "relaunching") throw new Error("nimis is relaunching.");
    // Building from here on, before anything is awaited, so a second request can't start another.
    const before = this.state;
    const readyBefore = this.ready;
    this.ready = null;
    this.set({ status: "building", branch, step: "Starting" });
    const running = await describeCheckout(this.o.root, this.o.running);
    if (!running) {
      this.ready = readyBefore;
      this.set(before);
      throw new Error("This nimis isn't running from a git checkout, so it can't build another branch.");
    }
    void (this.o.build ?? buildBranch)({
      root: this.o.root,
      source: running.source,
      branch,
      running: this.o.running,
      onStep: (step) => this.set({ status: "building", branch, step }),
    })
      .then((built) => {
        this.ready = built;
        this.set({ status: "ready", branch, commit: built.commit, subject: built.subject, warning: migrationWarning(built, this.o.database()) });
      })
      // Anything going wrong, reading the database included, ends the build, so another can start.
      .catch((err: unknown) => this.set({ status: "failed", branch, error: err instanceof Error ? err.message : String(err) }));
  }

  /** Quits into the ready build. `confirmed` is the warning the user agreed to, if it had one. */
  async relaunch(confirmed: string | null): Promise<void> {
    const built = this.ready;
    if (!built || this.state.status !== "ready") throw new Error("There's no build ready to relaunch into.");
    await (this.o.verify ?? verifyBuild)(built);
    // Read again: the database may have moved on since the build finished. If it has, ask again.
    const warning = migrationWarning(built, this.o.database());
    if (warning && warning !== confirmed) {
      this.set({ ...this.state, warning });
      throw new Error(warning);
    }
    // The launcher waits for this process to exit: until then it holds the single-instance lock.
    (this.o.launch ?? launchWhenExited)(this.o.root, built.dir, process.pid);
    recordLaunch(this.o.root, built);
    this.set({ status: "relaunching", branch: built.branch });
    this.o.quit();
  }

  private set(state: RelaunchState): void {
    this.state = state;
    this.o.emit(state);
  }
}
