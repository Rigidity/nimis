import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { RelaunchState } from "@shared/types";
import { commit, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import {
  type BuildOptions,
  type BuiltApp,
  buildBranch,
  cleanEnv,
  type CommandRunner,
  databaseVersion,
  launchedSlot,
  launchWhenExited,
  migrationWarning,
  readPidFile,
  recordLaunch,
  Relauncher,
  removePidFile,
  runningApp,
  slotToBuild,
  writePidFile,
} from "./relaunch";

/** A repo shaped enough like nimis for buildBranch: a lockfile, with a `feature` branch. */
function makeSource(): string {
  const source = makeRepo(join(tempDir(), "source"));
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

function options(root: string, source: string, overrides: Partial<BuildOptions> = {}, commands: string[] = []): BuildOptions {
  return { root, source, branch: "main", run: fakeNpm(commands), countMigrations: async () => 7, ...overrides };
}

describe("building a branch", () => {
  it("clones the source into a slot, installs, builds, and says what it built", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const commands: string[] = [];
    const steps: string[] = [];
    const built = await buildBranch(options(root, source, { onStep: (s) => steps.push(s) }, commands));

    expect(built).toEqual({ dir: join(root, "a"), branch: "main", commit: sh(source, "rev-parse", "main"), subject: "Add a lockfile", migrations: 7 });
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

  it("installs only when the lockfile changed, and drops what an earlier build left", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    writeFileSync(join(root, "a", "stale.txt"), "left over\n");

    const again: string[] = [];
    await buildBranch(options(root, source, {}, again));
    expect(again).toEqual(["npm run build"]);
    expect(existsSync(join(root, "a", "stale.txt"))).toBe(false);
    expect(existsSync(join(root, "a", "node_modules"))).toBe(true);

    commit(source, "package-lock.json", '{"lockfileVersion":3,"packages":{}}\n', "Change the lockfile");
    const changed: string[] = [];
    await buildBranch(options(root, source, {}, changed));
    expect(changed).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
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

  it("refuses a branch the source doesn't have", async () => {
    const source = makeSource();
    await expect(buildBranch(options(tempDir(), source, { branch: "nope" }))).rejects.toThrow(`There's no branch nope on ${source}.`);
  });

  it("fails when the build fails or produces no app", async () => {
    const source = makeSource();
    await expect(buildBranch(options(tempDir(), source, { run: fakeNpm([], "npm run build") }))).rejects.toThrow(/npm run build.*failed/);
    await expect(buildBranch(options(tempDir(), source, { run: async () => {} }))).rejects.toThrow("Building main didn't produce out/main/index.js.");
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

describe("the database check", () => {
  it("reads a database's version, 0 when there's none", () => {
    const file = join(tempDir(), "nimis.db");
    expect(databaseVersion(file)).toBe(0);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA user_version = 9");
    db.close();
    expect(databaseVersion(file)).toBe(9);
  });

  it("warns about code older than the database, or of unknown age", () => {
    expect(migrationWarning({ branch: "main", migrations: 9 }, 9)).toBeNull();
    expect(migrationWarning({ branch: "main", migrations: 10 }, 9)).toBeNull();
    expect(migrationWarning({ branch: "old", migrations: 7 }, 9)).toMatch(/old is older than nimis's database \(it knows 7 of its 9 changes\)/);
    expect(migrationWarning({ branch: "odd", migrations: null }, 9)).toMatch(/Couldn't tell whether odd knows every change/);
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
  });

  it("drops Electron's and npm's variables from what it starts", () => {
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.npm_lifecycle_event = "start";
    try {
      const env = cleanEnv();
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(env.npm_lifecycle_event).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE;
      delete process.env.npm_lifecycle_event;
    }
  });

  it("keeps a pid file only for a running app, and removes only its own", () => {
    const root = tempDir();
    writePidFile(root, { pid: process.pid, dir: "/app" });
    expect(runningApp(root)).toEqual({ pid: process.pid, dir: "/app" });
    removePidFile(root, process.pid + 1);
    expect(readPidFile(root)).not.toBeNull();
    removePidFile(root, process.pid);
    expect(readPidFile(root)).toBeNull();

    const gone = spawn("true");
    writePidFile(root, { pid: gone.pid!, dir: "/app" });
    return new Promise<void>((resolve) =>
      gone.on("exit", () => {
        expect(runningApp(root)).toBeNull();
        resolve();
      }),
    );
  });
});

describe("the app's relauncher", () => {
  function relauncher(build: (o: BuildOptions) => Promise<BuiltApp>, version = 9) {
    // The app runs from a clone, with an origin to build from.
    const source = join(tempDir(), "running");
    sh(tempDir(), "clone", "-q", makeSource(), source);
    const root = tempDir();
    const states: RelaunchState[] = [];
    const launched: string[] = [];
    let quits = 0;
    const r = new Relauncher({
      root,
      running: source,
      databaseVersion: () => version,
      emit: (s) => states.push(s),
      quit: () => quits++,
      build,
      launch: (_root, dir) => launched.push(dir),
    });
    return { r, root, source, states, launched, quits: () => quits };
  }
  const built = (o: BuildOptions, migrations: number | null = 9): BuiltApp => ({ dir: "/slot", branch: o.branch, commit: "c0ffee1234", subject: "Do the thing", migrations });

  it("describes what's running", async () => {
    const t = relauncher(async (o) => built(o));
    expect(await t.r.info()).toEqual({ running: { branch: "main", commit: sh(t.source, "rev-parse", "HEAD") }, state: { status: "idle" } });
  });

  it("isn't available for an app not run from a git checkout", async () => {
    const r = new Relauncher({ root: tempDir(), running: tempDir(), databaseVersion: () => 0, emit: () => {}, quit: () => {} });
    expect(await r.info()).toBeNull();
    await expect(r.build("main")).rejects.toThrow(/isn't running from a git checkout/);
  });

  it("reports the build's progress, then relaunches into it", async () => {
    const t = relauncher(async (o) => {
      o.onStep?.("Building");
      return built(o);
    });
    await t.r.build(" main ");
    await waitFor(() => t.states.at(-1)?.status === "ready", "the build");
    expect(t.states).toEqual([
      { status: "building", branch: "main", step: "Starting" },
      { status: "building", branch: "main", step: "Building" },
      { status: "ready", branch: "main", commit: "c0ffee1234", subject: "Do the thing", warning: null },
    ]);
    expect(t.quits()).toBe(0);
    await t.r.relaunch(false);
    expect(t.launched).toEqual(["/slot"]);
    expect(t.quits()).toBe(1);
    expect(launchedSlot(t.root)).toEqual({ dir: "/slot", branch: "main", commit: "c0ffee1234" });
  });

  it("needs confirming to relaunch into code older than the database", async () => {
    const t = relauncher(async (o) => built(o, 7));
    await t.r.build("old");
    await waitFor(() => t.states.at(-1)?.status === "ready", "the build");
    expect(t.states.at(-1)).toMatchObject({ warning: expect.stringMatching(/older than nimis's database/) });
    await expect(t.r.relaunch(false)).rejects.toThrow(/older than nimis's database/);
    expect(t.launched).toEqual([]);
    await t.r.relaunch(true);
    expect(t.launched).toEqual(["/slot"]);
  });

  it("reports a failed build, and has nothing to relaunch into", async () => {
    const t = relauncher(async () => {
      throw new Error("`npm run build` failed (exit 2):\nnope");
    });
    await t.r.build("broken");
    await waitFor(() => t.states.at(-1)?.status === "failed", "the build to fail");
    expect(t.states.at(-1)).toEqual({ status: "failed", branch: "broken", error: "`npm run build` failed (exit 2):\nnope" });
    await expect(t.r.relaunch(true)).rejects.toThrow("There's no build ready to relaunch into.");
    expect(t.quits()).toBe(0);
  });

  it("builds one branch at a time, and forgets a ready build once another starts", async () => {
    let finish!: (b: BuiltApp) => void;
    const t = relauncher((o) => (o.branch === "slow" ? new Promise((r) => (finish = r)) : Promise.resolve(built(o))));
    await t.r.build("main");
    await waitFor(() => t.states.at(-1)?.status === "ready", "the first build");
    await t.r.build("slow");
    await expect(t.r.build("main")).rejects.toThrow("nimis is already building slow.");
    await expect(t.r.relaunch(true)).rejects.toThrow("There's no build ready to relaunch into.");
    await expect(t.r.build("  ")).rejects.toThrow("Enter a branch to build.");
    finish({ dir: "/slow", branch: "slow", commit: "5101", subject: "Slow", migrations: 9 });
    await waitFor(() => t.states.at(-1)?.status === "ready", "the slow build");
    await t.r.relaunch(false);
    expect(t.launched).toEqual(["/slow"]);
  });
});
