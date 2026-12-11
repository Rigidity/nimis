import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { RelaunchState } from "@shared/types";
import { commit, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { DEFAULT_SETTINGS } from "./backend";
import { APPLIED_MIGRATIONS_KEY, MIGRATIONS, migrationHash, Store } from "./db";
import {
  type BuildOptions,
  type BuiltApp,
  buildBranch,
  cleanEnv,
  type CommandRunner,
  type DatabaseState,
  describeCheckout,
  launchedSlot,
  launchWhenExited,
  loginShell,
  migrationWarning,
  readDatabaseState,
  readMigrations,
  readPidFile,
  recordLaunch,
  processesUsing,
  relaunchFromCli,
  Relauncher,
  verifyBuild,
  removePidFile,
  slotToBuild,
  writePidFile,
} from "./relaunch";

const repoRoot = resolve(import.meta.dirname, "../..");

/** A repo shaped enough like nimis for buildBranch: a lockfile and nimis's .gitignore, with a `feature` branch. */
function makeSource(): string {
  const source = makeRepo(join(tempDir(), "source"));
  commit(source, ".gitignore", "node_modules/\nout/\n", "Ignore build output");
  commit(source, "package-lock.json", '{"lockfileVersion":3}\n', "Add a lockfile");
  sh(source, "branch", "feature");
  return source;
}

/** Stands in for npm: `npm ci` makes node_modules, `npm run build` writes out/main/index.js. Records each command. */
function fakeNpm(commands: string[], fail?: string): CommandRunner {
  return async (command, cwd, onLine) => {
    commands.push(command);
    onLine(`> ${command}`);
    if (fail && command.includes(fail)) throw new Error(`\`${command}\` failed (exit 1):\nboom`);
    if (command.startsWith("npm ci")) mkdirSync(join(cwd, "node_modules"), { recursive: true });
    if (command === "npm run build") {
      mkdirSync(join(cwd, "out", "main"), { recursive: true });
      writeFileSync(join(cwd, "out", "main", "index.js"), "");
    }
  };
}

const HASHES = ["h1", "h2", "h3"];

function options(root: string, source: string, overrides: Partial<BuildOptions> = {}, commands: string[] = []): BuildOptions {
  return { root, source, branch: "main", run: fakeNpm(commands), readMigrations: async () => HASHES, ...overrides };
}

describe("building a branch", () => {
  it("clones the source into a slot, installs, builds, and says what it built", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const commands: string[] = [];
    const steps: string[] = [];
    const built = await buildBranch(options(root, source, { onStep: (s) => steps.push(s) }, commands));

    expect(built).toEqual({ dir: join(root, "a"), branch: "main", commit: sh(source, "rev-parse", "main"), subject: "Add a lockfile", migrations: HASHES });
    expect(existsSync(join(root, "a", "package-lock.json"))).toBe(true);
    expect(commands).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
    expect(steps).toEqual(["Fetching", "Checking out main", "Installing dependencies", "Building", "Checking the database version"]);
  });

  it("builds the branch as it is on the source, not as it was when the slot last fetched", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    commit(source, "new.txt", "new\n", "Add new.txt");
    // The same slot again (nothing was launched), so it fetches rather than clones.
    const built = await buildBranch(options(root, source));
    expect(built.dir).toBe(join(root, "a"));
    expect(built.subject).toBe("Add new.txt");
    expect(existsSync(join(root, "a", "new.txt"))).toBe(true);
  });

  it("installs only when the lockfile changed, and drops what an earlier build left, ignored files too", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    writeFileSync(join(root, "a", "stale.txt"), "left over\n");
    // A tracked file changed in the slot is put back.
    writeFileSync(join(root, "a", "README.md"), "edited\n");

    const again: string[] = [];
    await buildBranch(options(root, source, {}, again));
    expect(again).toEqual(["npm run build"]);
    expect(existsSync(join(root, "a", "stale.txt"))).toBe(false);
    expect(readFileSync(join(root, "a", "README.md"), "utf8")).toBe("hi\n");
    expect(existsSync(join(root, "a", "node_modules"))).toBe(true);

    // The last build's out/ is gone too, so a build that makes nothing doesn't pass for one that did.
    await expect(buildBranch(options(root, source, { run: async () => {} }))).rejects.toThrow("Building main didn't produce out/main/index.js.");

    commit(source, "package-lock.json", '{"lockfileVersion":3,"packages":{}}\n', "Change the lockfile");
    const changed: string[] = [];
    await buildBranch(options(root, source, {}, changed));
    expect(changed).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
  });

  it("installs again after an install that failed", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    commit(source, "package-lock.json", '{"lockfileVersion":3,"packages":{}}\n', "Change the lockfile");
    await expect(buildBranch(options(root, source, { run: fakeNpm([], "npm ci") }))).rejects.toThrow();
    // Back to the lockfile the last good install was for: the failed one may have left node_modules half replaced.
    sh(source, "revert", "--no-edit", "HEAD");
    const commands: string[] = [];
    await buildBranch(options(root, source, {}, commands));
    expect(commands).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
  });

  it("builds another branch", async () => {
    const source = makeSource();
    sh(source, "checkout", "-q", "feature");
    commit(source, "feature.txt", "feature\n", "Add the feature");
    sh(source, "checkout", "-q", "main");
    const built = await buildBranch(options(tempDir(), source, { branch: "feature" }));
    expect(built.subject).toBe("Add the feature");
    expect(existsSync(join(built.dir, "feature.txt"))).toBe(true);
  });

  it("refuses a branch the source doesn't have, or no longer has", async () => {
    const source = makeSource();
    const root = tempDir();
    await expect(buildBranch(options(root, source, { branch: "nope" }))).rejects.toThrow(`There's no branch nope on ${source}.`);
    await buildBranch(options(root, source, { branch: "feature" }));
    sh(source, "branch", "-D", "feature");
    await expect(buildBranch(options(root, source, { branch: "feature" }))).rejects.toThrow("There's no branch feature");
  });

  it("follows the source when it moves, and starts again in a slot left half made", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    const moved = join(tempDir(), "moved");
    sh(tempDir(), "clone", "-q", "--bare", source, moved);
    sh(source, "commit", "-q", "--allow-empty", "-m", "Only on the old source");
    expect((await buildBranch(options(root, moved))).subject).toBe("Add a lockfile");

    const half = join(tempDir(), "half");
    mkdirSync(join(half, "a"), { recursive: true });
    writeFileSync(join(half, "a", "partial"), "");
    expect((await buildBranch(options(half, source))).dir).toBe(join(half, "a"));
  });

  it("builds one at a time in a run folder, across processes, taking over a lock left by one that's gone", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const other = spawn("sleep", ["30"]);
    try {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "build.lock"), String(other.pid));
      await expect(buildBranch(options(root, source))).rejects.toThrow(`nimis is already building in ${root} (process ${other.pid})`);
      await expect(buildBranch(options(root, source))).rejects.toThrow(`delete ${join(root, "build.lock")} if no build is running`);
    } finally {
      other.kill();
    }
    await new Promise((r) => other.on("exit", r));
    await buildBranch(options(root, source));
    // Released afterwards, failed builds included.
    expect(existsSync(join(root, "build.lock"))).toBe(false);
    await expect(buildBranch(options(root, source, { branch: "nope" }))).rejects.toThrow();
    expect(existsSync(join(root, "build.lock"))).toBe(false);
  });

  it("fails when the build fails", async () => {
    const source = makeSource();
    await expect(buildBranch(options(tempDir(), source, { run: fakeNpm([], "npm run build") }))).rejects.toThrow(/npm run build.*failed/);
  });

  it("never builds into the running app or the last one launched", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const first = await buildBranch(options(root, source));
    recordLaunch(root, first);
    // Running from the repo, with slot a launched last: build b.
    expect(slotToBuild(root, source)).toBe(join(root, "b"));
    const second = await buildBranch(options(root, source, { running: source }));
    expect(second.dir).toBe(join(root, "b"));
    // Running from b after launching it: build a.
    recordLaunch(root, second);
    expect(slotToBuild(root, join(root, "b"))).toBe(join(root, "a"));
    // Running from a, with b launched last (it may have failed to start): the only free slot is b.
    expect(slotToBuild(root, join(root, "a"))).toBe(join(root, "b"));
  });

  it("leaves the slot that was launched alone when a build fails", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const launched = await buildBranch(options(root, source));
    recordLaunch(root, launched);
    await expect(buildBranch(options(root, source, { branch: "nope", running: launched.dir }))).rejects.toThrow();
    expect(existsSync(join(launched.dir, "out", "main", "index.js"))).toBe(true);
    expect(launchedSlot(root)).toEqual({ dir: launched.dir, branch: "main", commit: launched.commit });
  });
});

describe("running commands", () => {
  it("passes on what a command prints and resolves when it succeeds", async () => {
    const lines: string[] = [];
    await loginShell("echo out; echo err >&2; printf last", tempDir(), (l) => lines.push(l));
    expect(lines.sort()).toEqual(["err", "last", "out"]);
  });

  it("keeps a character whole when it arrives in two pieces", async () => {
    const lines: string[] = [];
    await loginShell("printf '\\303'; sleep 0.2; printf '\\251\\n'", tempDir(), (l) => lines.push(l));
    expect(lines).toEqual(["é"]);
  });

  it("rejects with the exit code and the end of the output when it fails", async () => {
    await expect(loginShell("echo out; echo err >&2; exit 3", tempDir(), () => {})).rejects.toThrow(/failed \(exit 3\):\n(out\nerr|err\nout)/);
  });

  it("runs without Electron's variables", async () => {
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.npm_lifecycle_event = "start";
    const lines: string[] = [];
    try {
      await loginShell('echo "[$ELECTRON_RUN_AS_NODE][$npm_lifecycle_event]"', tempDir(), (l) => lines.push(l));
      const env = cleanEnv();
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE;
      delete process.env.npm_lifecycle_event;
    }
    expect(lines).toEqual(["[][]"]);
  });
});

describe("the database check", () => {
  it("records what each migration was, so a different one under the same number shows", () => {
    const file = join(tempDir(), "nimis.db");
    expect(readDatabaseState(file)).toEqual({ version: 0, applied: [] });
    new Store(file);
    expect(readDatabaseState(file)).toEqual({ version: MIGRATIONS.length, applied: MIGRATIONS.map(migrationHash) });
  });

  it("keeps the record of earlier migrations when a later one runs", () => {
    const file = join(tempDir(), "nimis.db");
    new Store(file, MIGRATIONS.slice(0, 3));
    expect(readDatabaseState(file)).toEqual({ version: 3, applied: MIGRATIONS.slice(0, 3).map(migrationHash) });
    new Store(file);
    expect(readDatabaseState(file)).toEqual({ version: MIGRATIONS.length, applied: MIGRATIONS.map(migrationHash) });
  });

  it("keeps no record for migrations run before nimis kept them", () => {
    const file = join(tempDir(), "nimis.db");
    const db = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 2)) db.exec(sql);
    db.exec("PRAGMA user_version = 2");
    db.close();
    new Store(file);
    expect(readDatabaseState(file).applied).toEqual([null, null, ...MIGRATIONS.slice(2).map(migrationHash)]);
  });

  it("reads the migrations a build has, the way Store records them", async () => {
    expect(await readMigrations(repoRoot)).toEqual(MIGRATIONS.map(migrationHash));
    expect(await readMigrations(tempDir())).toBeNull();
  });

  it("warns about code older than the database, different from what it ran, or of unknown age", () => {
    const db: DatabaseState = { version: 2, applied: ["h1", "h2"] };
    expect(migrationWarning({ branch: "main", migrations: ["h1", "h2"] }, db)).toBeNull();
    expect(migrationWarning({ branch: "main", migrations: ["h1", "h2", "h3"] }, db)).toBeNull();
    expect(migrationWarning({ branch: "old", migrations: ["h1"] }, db)).toMatch(/old is older than nimis's database \(it knows 1 of its 2 changes\)/);
    expect(migrationWarning({ branch: "other", migrations: ["h1", "x2", "h3"] }, db)).toMatch(/other changes nimis's database differently .*change 2 isn't the same/);
    // Unknown where nimis kept no record.
    expect(migrationWarning({ branch: "other", migrations: ["x1", "h2"] }, { version: 2, applied: [null, "h2"] })).toBeNull();
    expect(migrationWarning({ branch: "odd", migrations: null }, db)).toMatch(/Couldn't tell whether odd knows every change/);
  });
});

describe("launching", () => {
  /** A slot whose "Electron" records its arguments. */
  function fakeSlot(): { dir: string; record: string } {
    const dir = tempDir();
    const record = join(dir, "launched-with");
    mkdirSync(join(dir, "node_modules", "electron", "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "electron", "path.txt"), "fake-electron");
    const binary = join(dir, "node_modules", "electron", "dist", "fake-electron");
    writeFileSync(binary, `#!/bin/sh\necho "$@" > "${record}"\necho "renderer=$ELECTRON_RENDERER_URL" >> "${record}"\n`);
    chmodSync(binary, 0o755);
    return { dir, record };
  }

  it("starts the build only once the old app has exited, without the old app's Electron settings", async () => {
    const { dir, record } = fakeSlot();
    const root = tempDir();
    const old = spawn("sleep", ["30"]);
    process.env.ELECTRON_RENDERER_URL = "http://localhost:5173";
    try {
      launchWhenExited(root, dir, old.pid!);
    } finally {
      delete process.env.ELECTRON_RENDERER_URL;
    }
    await new Promise((r) => setTimeout(r, 600));
    expect(existsSync(record)).toBe(false);
    old.kill();
    await waitFor(() => existsSync(record) && readFileSync(record, "utf8").includes("renderer="), "the new app to start");
    expect(readFileSync(record, "utf8")).toBe(`${dir}\nrenderer=\n`);
  });

  it("starts at once without an app to wait for", async () => {
    const { dir, record } = fakeSlot();
    launchWhenExited(tempDir(), dir, null);
    await waitFor(() => existsSync(record), "the new app to start");
  });

  it("refuses a slot without Electron", () => {
    expect(() => launchWhenExited(tempDir(), tempDir(), null)).toThrow();
    const { dir } = fakeSlot();
    writeFileSync(join(dir, "node_modules", "electron", "path.txt"), "missing");
    expect(() => launchWhenExited(tempDir(), dir, null)).toThrow(`There's no Electron in ${dir}`);
  });

  it("keeps a pid file, and removes only its own", () => {
    const root = tempDir();
    writePidFile(root, { pid: process.pid, dir: "/app" });
    expect(readPidFile(root)).toEqual({ pid: process.pid, dir: "/app" });
    removePidFile(root, process.pid + 1);
    expect(readPidFile(root)).not.toBeNull();
    removePidFile(root, process.pid);
    expect(readPidFile(root)).toBeNull();
  });
});

describe("checking a build before relaunching into it", () => {
  it("accepts a slot as built, and refuses one changed since", async () => {
    const source = makeSource();
    const root = tempDir();
    const built = await buildBranch(options(root, source));
    await verifyBuild(built);
    rmSync(join(built.dir, "out"), { recursive: true });
    await expect(verifyBuild(built)).rejects.toThrow(/has changed since it finished/);
    await expect(verifyBuild({ ...built, commit: "0".repeat(40) })).rejects.toThrow(/has changed since it finished/);
  });
});

describe("what's running", () => {
  it("finds the processes with the database open", async () => {
    const file = join(tempDir(), "nimis.db");
    expect(await processesUsing(file)).toEqual([]);
    writeFileSync(file, "");
    expect(await processesUsing(file)).toEqual([]);
    const store = new Store(file);
    expect(await processesUsing(file)).toEqual([process.pid]);
    void store;
  });

  it("names the branch a launched slot was built from, though it's on a detached commit", async () => {
    const source = makeSource();
    const root = tempDir();
    const slot = join(tempDir(), "slot");
    sh(tempDir(), "clone", "-q", source, slot);
    sh(slot, "checkout", "-q", "--detach");
    const commit = sh(slot, "rev-parse", "HEAD");
    expect(await describeCheckout(root, slot)).toEqual({ source, commit, branch: null });
    recordLaunch(root, { dir: slot, branch: "feature", commit });
    expect((await describeCheckout(root, slot))?.branch).toBe("feature");
    // Not for a record of another slot at the same commit.
    recordLaunch(root, { dir: join(tempDir(), "other"), branch: "feature", commit });
    expect((await describeCheckout(root, slot))?.branch).toBeNull();
    recordLaunch(root, { dir: slot, branch: "feature", commit });
    // Not once the slot holds something else.
    sh(slot, "checkout", "-q", "--detach", "HEAD~1");
    expect((await describeCheckout(root, slot))?.branch).toBeNull();
    // A checkout on a branch says so.
    sh(slot, "checkout", "-q", "main");
    expect((await describeCheckout(root, slot))?.branch).toBe("main");
  });
});

describe("relaunching from the command line", () => {
  function cli(overrides: Partial<Parameters<typeof relaunchFromCli>[0]> = {}) {
    const root = tempDir();
    const database = join(tempDir(), "nimis.db");
    new Store(database);
    const log: string[] = [];
    const launches: { dir: string; pid: number | null }[] = [];
    const built: BuiltApp = { dir: "/slot", branch: "main", commit: "c0ffee1234", subject: "Do the thing", migrations: MIGRATIONS.map(migrationHash) };
    const options = {
      root,
      source: "/source",
      branch: "main",
      force: false,
      database,
      log: (l: string) => log.push(l),
      quitTimeoutMs: 1_000,
      build: async (o: BuildOptions) => ({ ...built, branch: o.branch }),
      launch: (_root: string, dir: string, pid: number | null) => launches.push({ dir, pid }),
      processesUsing: async () => [] as number[],
      ...overrides,
    };
    return { root, options, log, launches, run: () => relaunchFromCli(options) };
  }

  it("starts the build at once when no nimis is running", async () => {
    const t = cli();
    await t.run();
    expect(t.launches).toEqual([{ dir: "/slot", pid: null }]);
    expect(launchedSlot(t.root)).toEqual({ dir: "/slot", branch: "main", commit: "c0ffee1234" });
  });

  it("leaves the start to a launcher waiting on the running nimis, then asks it to quit", async () => {
    const app = spawn("sleep", ["30"]);
    const t = cli({ processesUsing: async () => [app.pid!] });
    writePidFile(t.root, { pid: app.pid!, dir: "/running" });
    let builtWith: BuildOptions | undefined;
    t.options.build = async (o) => ((builtWith = o), { dir: "/slot", branch: "main", commit: "c0ffee1234", subject: "s", migrations: MIGRATIONS.map(migrationHash) });
    await t.run();
    expect(builtWith?.running).toBe("/running");
    expect(t.launches).toEqual([{ dir: "/slot", pid: app.pid }]);
    expect(app.exitCode !== null || app.signalCode === "SIGTERM").toBe(true);
    expect(t.log.at(-1)).toBe("nimis quit; the new build is starting.");
  });

  it("doesn't wait forever for a nimis that won't quit; its launcher starts the build when it does", async () => {
    const stubborn = spawn("sh", ["-c", "trap '' TERM; echo ready; while :; do sleep 0.1; done"]);
    await new Promise((r) => stubborn.stdout.once("data", r));
    try {
      const t = cli({ processesUsing: async () => [stubborn.pid!] });
      writePidFile(t.root, { pid: stubborn.pid!, dir: "/running" });
      await t.run();
      expect(t.launches).toEqual([{ dir: "/slot", pid: stubborn.pid }]);
      expect(t.log.at(-1)).toMatch(/hasn't quit yet\. The new build will start as soon as it does\./);
    } finally {
      stubborn.kill("SIGKILL");
    }
  });

  it("refuses while a nimis it can't ask to quit has the database open", async () => {
    const t = cli({ processesUsing: async () => [4242] });
    await expect(t.run()).rejects.toThrow(/Process 4242 has nimis's database open but can't be asked to quit/);
    expect(t.launches).toEqual([]);
    expect(launchedSlot(t.root)).toBeNull();
  });

  it("ignores a pid file left by a nimis that's gone, whatever has its pid now", async () => {
    const t = cli();
    // This test's own process: alive, but without the database open.
    writePidFile(t.root, { pid: process.pid, dir: "/running" });
    await t.run();
    expect(t.launches).toEqual([{ dir: "/slot", pid: null }]);
  });

  it("records nothing when the launcher can't start", async () => {
    const t = cli({
      launch: () => {
        throw new Error("no Electron");
      },
    });
    await expect(t.run()).rejects.toThrow("no Electron");
    expect(launchedSlot(t.root)).toBeNull();
  });

  it("without lsof, refuses before building, and signals nothing", async () => {
    const app = spawn("sleep", ["30"]);
    try {
      let builds = 0;
      const t = cli({ processesUsing: async () => null, build: async () => (builds++, Promise.reject(new Error("built"))) });
      writePidFile(t.root, { pid: app.pid!, dir: "/running" });
      await expect(t.run()).rejects.toThrow(/Couldn't check whether nimis is running \(lsof didn't work\), so nothing was built/);
      expect(builds).toBe(0);
      expect(t.launches).toEqual([]);
      expect(app.exitCode).toBeNull();
      expect(app.signalCode).toBeNull();
    } finally {
      app.kill();
    }
    // lsof stopping working during the build still starts nothing.
    let calls = 0;
    const t = cli({ processesUsing: async () => (calls++ ? null : []) });
    await expect(t.run()).rejects.toThrow(/so nothing was started/);
    expect(t.launches).toEqual([]);
  });

  it("needs --force to relaunch into code that doesn't match the database", async () => {
    const old = (o: BuildOptions) => Promise.resolve({ dir: "/slot", branch: o.branch, commit: "c0ffee1234", subject: "s", migrations: MIGRATIONS.slice(0, 1).map(migrationHash) });
    const t = cli({ build: old });
    await expect(t.run()).rejects.toThrow(/older than nimis's database[\s\S]*--force/);
    expect(t.launches).toEqual([]);
    const forced = cli({ build: old, force: true });
    await forced.run();
    expect(forced.launches).toHaveLength(1);
  });
});

describe("the app's relauncher", () => {
  function relauncher(build: (o: BuildOptions) => Promise<BuiltApp>, database: DatabaseState = { version: 3, applied: HASHES }) {
    // The app runs from a clone, with an origin to build from.
    const origin = makeSource();
    const source = join(tempDir(), "running");
    sh(tempDir(), "clone", "-q", origin, source);
    const root = tempDir();
    const states: RelaunchState[] = [];
    const launched: { dir: string; pid: number | null }[] = [];
    let quits = 0;
    let launch = (_root: string, dir: string, pid: number | null) => void launched.push({ dir, pid });
    const r = new Relauncher({
      root,
      running: source,
      database: () => database,
      emit: (s) => states.push(s),
      quit: () => quits++,
      build,
      launch: (...args) => launch(...args),
      verify: async (b) => {
        if (b.commit === "changed") throw new Error("The build of main has changed since it finished");
      },
    });
    return { r, root, origin, source, states, launched, quits: () => quits, failLaunch: () => (launch = () => { throw new Error("no Electron"); }) };
  }
  const built = (o: BuildOptions, migrations: string[] | null = HASHES): BuiltApp => ({ dir: "/slot", branch: o.branch, commit: "c0ffee1234", subject: "Do the thing", migrations });
  const ready = (t: { states: RelaunchState[] }) => waitFor(() => t.states.at(-1)?.status === "ready", "the build");

  it("describes what's running", async () => {
    const t = relauncher(async (o) => built(o));
    expect(await t.r.info()).toEqual({ running: { branch: "main", commit: sh(t.source, "rev-parse", "HEAD") }, state: { status: "idle" } });
  });

  it("isn't available for an app not run from a git checkout", async () => {
    const r = new Relauncher({ root: tempDir(), running: tempDir(), database: () => ({ version: 0, applied: [] }), emit: () => {}, quit: () => {} });
    expect(await r.info()).toBeNull();
    await expect(r.build("main")).rejects.toThrow(/isn't running from a git checkout/);
  });

  it("keeps a finished build ready when another build can't start", async () => {
    const t = relauncher(async (o) => built(o));
    await t.r.build("main");
    await ready(t);
    sh(t.source, "remote", "remove", "origin");
    await expect(t.r.build("other")).rejects.toThrow(/isn't running from a git checkout/);
    expect(t.states.at(-1)?.status).toBe("ready");
    await t.r.relaunch(null);
    expect(t.launched).toHaveLength(1);
  });

  it("builds from where the app's code came from, never over the app, and reports progress", async () => {
    let options: BuildOptions | undefined;
    const t = relauncher(async (o) => {
      options = o;
      o.onStep?.("Building");
      return built(o);
    });
    await t.r.build(" main ");
    await ready(t);
    expect(options).toMatchObject({ root: t.root, source: t.origin, branch: "main", running: t.source });
    expect(t.states).toEqual([
      { status: "building", branch: "main", step: "Starting" },
      { status: "building", branch: "main", step: "Building" },
      { status: "ready", branch: "main", commit: "c0ffee1234", subject: "Do the thing", warning: null },
    ]);
  });

  it("relaunches through a launcher that waits for this app to exit, once", async () => {
    const t = relauncher(async (o) => built(o));
    await t.r.build("main");
    await ready(t);
    expect(t.quits()).toBe(0);
    await t.r.relaunch(null);
    expect(t.launched).toEqual([{ dir: "/slot", pid: process.pid }]);
    expect(t.quits()).toBe(1);
    expect(t.states.at(-1)).toEqual({ status: "relaunching", branch: "main" });
    expect(launchedSlot(t.root)).toEqual({ dir: "/slot", branch: "main", commit: "c0ffee1234" });
    await expect(t.r.relaunch(null)).rejects.toThrow("There's no build ready to relaunch into.");
    await expect(t.r.build("main")).rejects.toThrow("nimis is relaunching.");
    expect(t.launched).toHaveLength(1);
  });

  it("won't relaunch into a slot that was built over since", async () => {
    const t = relauncher(async (o) => ({ ...built(o), commit: "changed" }));
    await t.r.build("main");
    await ready(t);
    await expect(t.r.relaunch(null)).rejects.toThrow(/has changed since it finished/);
    expect(t.launched).toEqual([]);
    expect(t.quits()).toBe(0);
  });

  it("neither records nor quits when the launcher can't start", async () => {
    const t = relauncher(async (o) => built(o));
    await t.r.build("main");
    await ready(t);
    t.failLaunch();
    await expect(t.r.relaunch(null)).rejects.toThrow("no Electron");
    expect(t.quits()).toBe(0);
    expect(launchedSlot(t.root)).toBeNull();
  });

  it("needs confirming to relaunch into code that doesn't match the database", async () => {
    const t = relauncher(async (o) => built(o, HASHES.slice(0, 1)));
    await t.r.build("old");
    await ready(t);
    expect(t.states.at(-1)).toMatchObject({ warning: expect.stringMatching(/older than nimis's database/) });
    await expect(t.r.relaunch(null)).rejects.toThrow(/older than nimis's database/);
    expect(t.launched).toEqual([]);
    const shown = (t.states.at(-1) as { warning: string }).warning;
    await t.r.relaunch(shown);
    expect(t.launched).toHaveLength(1);
  });

  it("asks again when the warning changed from the one agreed to", async () => {
    const database: DatabaseState = { version: 3, applied: HASHES };
    const t = relauncher(async (o) => built(o, HASHES.slice(0, 1)), database);
    await t.r.build("old");
    await ready(t);
    const shown = (t.states.at(-1) as { warning: string }).warning;
    database.version = 4;
    await expect(t.r.relaunch(shown)).rejects.toThrow(/knows 1 of its 4 changes/);
    expect(t.states.at(-1)).toMatchObject({ warning: expect.stringMatching(/knows 1 of its 4 changes/) });
    expect(t.launched).toEqual([]);
  });

  it("asks again when the database moved on after the build", async () => {
    const database: DatabaseState = { version: 3, applied: HASHES };
    const t = relauncher(async (o) => built(o), database);
    await t.r.build("main");
    await ready(t);
    expect(t.states.at(-1)).toMatchObject({ warning: null });
    database.version = 4;
    await expect(t.r.relaunch(null)).rejects.toThrow(/older than nimis's database/);
    expect(t.states.at(-1)).toMatchObject({ status: "ready", warning: expect.stringMatching(/older than/) });
    expect(t.launched).toEqual([]);
  });

  it("reports a failed build, and has nothing to relaunch into", async () => {
    const t = relauncher(async () => {
      throw new Error("`npm run build` failed (exit 2):\nnope");
    });
    await t.r.build("broken");
    await waitFor(() => t.states.at(-1)?.status === "failed", "the build to fail");
    expect(t.states.at(-1)).toEqual({ status: "failed", branch: "broken", error: "`npm run build` failed (exit 2):\nnope" });
    await expect(t.r.relaunch(null)).rejects.toThrow("There's no build ready to relaunch into.");
    expect(t.quits()).toBe(0);
  });

  it("starts one build for two requests made together", async () => {
    let builds = 0;
    const t = relauncher(async (o) => (builds++, built(o)));
    const results = await Promise.allSettled([t.r.build("main"), t.r.build("main")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await ready(t);
    expect(builds).toBe(1);
  });

  it("ends a build whose result can't be checked as failed, so another can start", async () => {
    let broken = true;
    const t = relauncher(async (o) => built(o));
    (t.r as unknown as { o: { database: () => DatabaseState } }).o.database = () => {
      if (broken) throw new Error("database unreadable");
      return { version: 3, applied: HASHES };
    };
    await t.r.build("main");
    await waitFor(() => t.states.at(-1)?.status === "failed", "the build to fail");
    expect(t.states.at(-1)).toMatchObject({ error: "database unreadable" });
    broken = false;
    await t.r.build("main");
    await ready(t);
  });

  it("builds one branch at a time, and forgets a ready build once another starts", async () => {
    let finish!: (b: BuiltApp) => void;
    const t = relauncher((o) => (o.branch === "slow" ? new Promise((r) => (finish = r)) : Promise.resolve(built(o))));
    await t.r.build("main");
    await ready(t);
    await t.r.build("slow");
    await expect(t.r.build("main")).rejects.toThrow("nimis is already building slow.");
    await expect(t.r.relaunch(null)).rejects.toThrow("There's no build ready to relaunch into.");
    await expect(t.r.build("  ")).rejects.toThrow("Enter a branch to build.");
    finish({ dir: "/slow", branch: "slow", commit: "5101", subject: "Slow", migrations: HASHES });
    await ready(t);
    await t.r.relaunch(null);
    expect(t.launched).toEqual([{ dir: "/slow", pid: process.pid }]);
  });
});

it("keeps the applied-migrations record out of the user's settings", () => {
  const store = new Store(join(tempDir(), "nimis.db"));
  expect(store.getValue(APPLIED_MIGRATIONS_KEY)).toHaveLength(MIGRATIONS.length);
  expect(store.getSettings(DEFAULT_SETTINGS)).not.toHaveProperty(APPLIED_MIGRATIONS_KEY);
});
