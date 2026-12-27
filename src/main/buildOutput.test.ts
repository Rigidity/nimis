import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import { commit, holdNextTurn, makeProject, makeRepo, sh, tempDir, waitFor, withhold } from "../test/helpers";
import type { BackendOptions } from "./backend";
import { BuildOutput, type BuildOutputHost, findProfiles, LIMITS } from "./buildOutput";
import { claudeEvents } from "./claude/events";
import { type FileUser, fileUsers, parseOpenFiles } from "./openFiles";
import { procFileUsers } from "./procFs";
import type { RunnerHooks } from "./runner";

const HOUR = 3_600_000;
const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n";

function write(path: string, content = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** A profile folder as Cargo 1.97 leaves it, with a program that's also linked from deps. */
function profile(folder: string): void {
  for (const name of [".fingerprint/app-0e8884d40dd7c60d/lib-app", "build/app-12b27c39abacb709/build-script-build", "deps/app-62517cd1bd6b2a7a.1td3c8g.rcgu.o", "incremental/app-2u3mzqpknxa1d/s-hpd4b6hi9v-06ix02z-4gwf0tgloho64bzz/dep-graph.bin"]) {
    write(join(folder, name), "o".repeat(50_000));
  }
  write(join(folder, ".cargo-lock"), "");
  write(join(folder, "deps", "app-62517cd1bd6b2a7a"), "program");
  write(join(folder, "deps", "app-62517cd1bd6b2a7a.d"));
  linkSync(join(folder, "deps", "app-62517cd1bd6b2a7a"), join(folder, "app"));
}

/** The same as Cargo 1.100 leaves it: a folder for each unit. */
function newProfile(folder: string): void {
  for (const name of ["app/902dd6f87a2d54b8/fingerprint/bin-app", "app/902dd6f87a2d54b8/out/app.d", "app/902dd6f87a2d54b8/out/app.1td3c8g.rcgu.o", "app/1a37a658e0cdae1e/fingerprint/build-script-build-script-build", "app/1a37a658e0cdae1e/out/build_script_build.build_script_build.1a2b-cgu.0.rcgu.o", "dy-lib/97d25d5690e122b3/fingerprint/lib-dy_lib", "dy-lib/97d25d5690e122b3/out/libdy_lib-97d25d5690e122b3.rmeta"]) {
    write(join(folder, "build", name), "o".repeat(50_000));
  }
  write(join(folder, "incremental/app-0bn8losxk59xr/s-hpd4b6hi9v-06ix02z.lock"));
  write(join(folder, ".cargo-lock"), "");
  write(join(folder, "build/app/902dd6f87a2d54b8/out/app"), "program");
  linkSync(join(folder, "build/app/902dd6f87a2d54b8/out/app"), join(folder, "app"));
}

function cargoTarget(path: string, ...profiles: string[]): string {
  write(join(path, "CACHEDIR.TAG"), TAG);
  for (const name of profiles.length ? profiles : ["debug"]) profile(join(path, name));
  return path;
}

const built = (folder: string) => ["deps", "build", "incremental", ".fingerprint"].filter((name) => existsSync(join(folder, name)));

/** The folder that a target folder's work folders were moved to, if it's still there. */
const aside = (target: string) =>
  readdirSync(target, { recursive: true, withFileTypes: true }).filter((e) => /^\.nimis-clear(ing|ed)-/.test(e.name)).map((e) => join(e.parentPath, e.name))[0];

/** Every file under a folder with its content, to show nothing else changed. */
function files(folder: string): Record<string, string> {
  const all = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return Object.fromEntries(all.map((e) => join(e.parentPath, e.name)).filter((p) => !p.includes("/.git/")).sort().map((p) => [p, readFileSync(p, "utf8")]));
}

/** A clearer over real worktrees with a host and process list the test controls. */
function setup(limits?: typeof LIMITS) {
  const repo = makeRepo(join(tempDir(), "repo"));
  const threads: Thread[] = [];
  let clock = Date.now();
  const state = { blocked: null as string | null, hours: 72 as number | null, users: [] as FileUser[], session: new Set<number>() };
  const host: BuildOutputHost = {
    threads: () => threads,
    blocked: vi.fn(() => state.blocked),
    session: async () => state.session,
    clearAfterHours: () => state.hours,
    now: () => clock,
    cleared: vi.fn(),
  };
  const users = vi.fn(async () => state.users);
  const add = (id: string) => {
    const path = join(tempDir(), id);
    sh(repo, "worktree", "add", "-q", "-b", id, path);
    threads.push({ id, worktreePath: path, createdAt: clock, updatedAt: clock } as Thread);
    return realpathSync(path);
  };
  const user = (path: string, more: Partial<FileUser> = {}): FileUser => ({ pid: 500, ppid: 1, command: "cargo", paths: [path], ...more });
  return { repo, state, host, threads, add, user, users, output: new BuildOutput(host, users, limits), advance: (ms: number) => (clock += ms) };
}

describe("clearing build output", () => {
  it("deletes only Cargo's work folders, and keeps programs, screenshots, logs, docs, packages and tmp", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"), "debug", "release", "ci", "lint", "aarch64-apple-darwin/debug");
    cargoTarget(join(root, "app", "src-tauri", "target"));
    const kept = ["target/debug/shot.png", "target/debug/notes/deps.md", "target/run.log", "target/screenshots/a.png", "target/tmp/x.png", "target/doc/index.html", "target/package/app.crate", "design/idea.md"];
    for (const name of kept) write(join(root, name), name);

    const before = files(root);
    const { freedBytes } = await t.output.clear("one");

    const work = /\/(deps|build|incremental|\.fingerprint)\//;
    expect(files(root)).toEqual(Object.fromEntries(Object.entries(before).filter(([path]) => !work.test(path))));
    for (const name of ["debug", "release", "ci", "lint", "aarch64-apple-darwin/debug"]) {
      expect(built(join(target, name))).toEqual([]);
      expect(readFileSync(join(target, name, "app"), "utf8")).toBe("program");
    }
    expect(aside(target)).toBeUndefined();
    expect(freedBytes).toBeGreaterThan(5 * 4 * 50_000);
    expect(t.host.cleared).toHaveBeenCalledTimes(1);
  });

  it("leaves folders alone that Cargo didn't mark, or that only look like build output", async () => {
    const t = setup();
    const root = t.add("one");
    profile(join(root, "target", "debug")); // No tag.
    profile(join(root, "a", "target", "debug"));
    write(join(root, "a", "target", "CACHEDIR.TAG"), TAG.replace("cargo", "another tool"));
    profile(join(root, "b", "target", "debug"));
    write(join(root, "b", "target", "CACHEDIR.TAG"), "created by cargo");
    cargoTarget(join(root, "output")); // Not called target.
    write(join(root, "c", "target", "CACHEDIR.TAG"), TAG);
    write(join(root, "c", "target", "reports", "deps", "app-62517cd1bd6b2a7a.1td3c8g.rcgu.o")); // Tagged, but not a profile.
    write(join(root, "c", "target", "reports", "build", "log.txt"));

    const before = files(root);
    expect(await t.output.clear("one")).toEqual({ freedBytes: 0 });
    expect(files(root)).toEqual(before);
  });

  it("never follows symlinks out of the worktree, at any level", async () => {
    const t = setup();
    const root = t.add("one");
    const outside = tempDir();
    cargoTarget(join(outside, "shared"));
    profile(join(outside, "profile"));
    write(join(outside, "deps", "precious.txt"));
    // Named as Cargo would, so only being outside saves them.
    write(join(outside, "deps", "libapp-0123456789abcdef.rlib"));
    write(join(outside, "deps", "app-0123456789abcdef", "output"));
    symlinkSync(join(outside, "shared"), join(root, "target"));
    cargoTarget(join(root, "x", "target"));
    symlinkSync(join(outside, "profile"), join(root, "x", "target", "release"));
    rmSync(join(root, "x", "target", "debug", "build"), { recursive: true });
    symlinkSync(join(outside, "deps"), join(root, "x", "target", "debug", "build"));
    symlinkSync(join(outside, "deps"), join(root, "x", "target", "debug", "incremental", "app-3vf7a1lql4dko"));
    cargoTarget(join(root, "y", "target"));
    rmSync(join(root, "y", "target", "debug", "deps"), { recursive: true });
    symlinkSync(join(outside, "deps"), join(root, "y", "target", "debug", "deps"));
    symlinkSync(outside, join(root, "linked"));

    const before = files(outside);
    await t.output.clear("one");
    expect(files(outside)).toEqual(before);
    // Neither symlink is Cargo's.
    expect(built(join(root, "x", "target", "debug"))).toEqual(["build", "incremental"]);
    expect(readdirSync(join(root, "x", "target", "debug", "incremental"))).toEqual(["app-3vf7a1lql4dko"]);
    expect(built(join(root, "y", "target", "debug"))).toEqual(["deps"]);
  });

  it("leaves other checkouts inside the worktree alone", async () => {
    const t = setup();
    const root = t.add("one");
    const inner = join(root, "nested");
    sh(t.repo, "worktree", "add", "-q", "-b", "inner", inner);
    cargoTarget(join(inner, "target"));
    await t.output.clear("one");
    expect(built(join(inner, "target", "debug"))).toHaveLength(4);
  });

  it("leaves a target folder alone that git tracks files in, however their names are written, and clears the others", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"));
    sh(root, "add", "-f", "target/debug/deps/app-62517cd1bd6b2a7a.1td3c8g.rcgu.o");
    expect(await t.output.clear("one")).toEqual({ freedBytes: 0 });
    expect(built(join(target, "debug"))).toHaveLength(4);
    sh(root, "rm", "-q", "--cached", "target/debug/deps/app-62517cd1bd6b2a7a.1td3c8g.rcgu.o");
    const blob = sh(root, "hash-object", "-w", "target/CACHEDIR.TAG");
    sh(root, "update-index", "--add", "--cacheinfo", `100644,${blob},Target/kept.txt`);

    // An accent can be written in two ways, which are the same folder on a Mac.
    const accented = cargoTarget(join(root, "caf\u00e9", "target"));
    sh(root, "update-index", "--add", "--cacheinfo", `100644,${blob},cafe\u0301/target/kept.txt`);
    const other = cargoTarget(join(root, "other", "target"));
    expect((await t.output.clear("one")).freedBytes).toBeGreaterThan(0);
    expect(built(join(target, "debug"))).toHaveLength(4);
    expect(built(join(accented, "debug"))).toHaveLength(4);
    expect(built(join(other, "debug"))).toEqual([]);
  });

  it("refuses a folder that isn't a linked worktree, such as a project's own checkout", async () => {
    const t = setup();
    cargoTarget(join(t.repo, "target"));
    t.threads.push({ id: "main", worktreePath: t.repo, createdAt: 0, updatedAt: 0 } as Thread);
    await expect(t.output.clear("main")).rejects.toThrow(/folder is missing/);
    expect(built(join(t.repo, "target", "debug"))).toHaveLength(4);
  });

  it("refuses while a process uses the folder, but not for the thread's own waiting session", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"));
    t.state.users = [t.user(root, { command: "zsh" })];
    await expect(t.output.clear("one")).rejects.toThrow("zsh is using its folder.");
    t.state.users = [t.user(root, { command: "git" })];
    await expect(t.output.clear("one")).rejects.toThrow("git is using its folder.");
    // A terminal, or another thread's session, is no less in the way for being started by Nimis.
    t.state.users = [t.user(root, { command: "bash", ppid: process.pid })];
    await expect(t.output.clear("one")).rejects.toThrow("bash is using its folder.");
    t.state.session = new Set([600, 601]);
    t.state.users = [t.user(join(target, "debug", "app"), { command: "app", pid: 601 })];
    await expect(t.output.clear("one")).rejects.toThrow("app is using its folder.");
    t.users.mockRejectedValueOnce(new Error("no lsof"));
    await expect(t.output.clear("one")).rejects.toThrow("no lsof");
    expect(built(join(target, "debug"))).toHaveLength(4);

    // Its session waits in the worktree, Nimis measures the folder, and another folder's name starts the same.
    t.state.users = [t.user(root, { command: "claude", pid: 600 }), t.user(target, { command: "du", ppid: process.pid }), t.user(`${root}-other`)];
    // A git that Nimis is only just starting still has Nimis's own name.
    t.users.mockResolvedValueOnce([t.user(root, { command: "node", ppid: process.pid })]);
    await t.output.clear("one");
    expect(built(join(target, "debug"))).toEqual([]);
  });

  it("checks the thread again right before moving anything", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    t.users.mockImplementationOnce(async () => {
      t.state.blocked = "The thread is working.";
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow("The thread is working.");
    expect(built(join(target, "debug"))).toHaveLength(4);
    expect(t.host.cleared).not.toHaveBeenCalled();
  });

  it("lets nothing start between the last check of the thread and the move", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    let seen: string[] | null = null;
    vi.mocked(t.host.blocked).mockReturnValueOnce(null).mockImplementationOnce(() => {
      queueMicrotask(() => (seen = built(debug)));
      return null;
    });
    await t.output.clear("one");
    expect(seen).toEqual([]);
  });

  it("clears one thread at a time", async () => {
    const t = setup();
    for (const id of ["one", "two"]) cargoTarget(join(t.add(id), "target"));
    let release = () => {};
    t.users.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve([]))));
    const both = [t.output.clear("one"), t.output.clear("two")];
    await waitFor(() => t.users.mock.calls.length > 0, "the first check");
    expect(t.output.report().map((r) => r.blocked)).toEqual(["Its build output is being cleared.", null]);
    await new Promise((r) => setTimeout(r, 50));
    expect(t.users).toHaveBeenCalledTimes(1);
    release();
    await Promise.all(both);
  });

  it("refuses if something was saved in a folder while it was being checked", async () => {
    const t = setup();
    const deps = join(cargoTarget(join(t.add("one"), "target")), "debug", "deps");
    t.users.mockImplementationOnce(async () => {
      write(join(deps, "shot.png"));
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
    expect(existsSync(join(deps, "shot.png"))).toBe(true);
    // Before anything moved.
    expect(t.users).toHaveBeenCalledTimes(1);
  });

  it("stays in the worktree if a folder is swapped for a symlink while it's being checked", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"));
    write(join(target, "debug", "deps", "shot.png")); // So files are moved one by one.
    for (const swapped of ["target", "target/debug", "target/debug/deps"]) {
      const outside = join(tempDir(), "outside");
      let before = {};
      t.users.mockImplementationOnce(async () => {
        renameSync(join(root, swapped), outside);
        symlinkSync(outside, join(root, swapped));
        before = files(outside);
        return [];
      });
      await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
      expect(files(outside)).toEqual(before);
      rmSync(join(root, swapped));
      renameSync(outside, join(root, swapped));
    }
  });

  it("refuses if a folder was replaced while it was being checked", async () => {
    const t = setup();
    const root = t.add("one");
    const deps = join(cargoTarget(join(root, "target")), "debug", "deps");
    utimesSync(deps, 1000, 1000);
    t.users.mockImplementationOnce(async () => {
      renameSync(deps, join(root, "old-deps"));
      write(join(deps, "mine.txt"));
      utimesSync(deps, 1000, 1000);
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
    expect(existsSync(join(deps, "mine.txt"))).toBe(true);
  });

  it("moves everything back if a process opened it at the last moment", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"));
    const before = files(root);
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      expect(built(join(target, "debug"))).toEqual([]);
      return [t.user(join(aside(target)!, "deps", "app.o"))];
    });
    await expect(t.output.clear("one")).rejects.toThrow("cargo is using its folder.");
    expect(files(root)).toEqual(before);
  });

  it("doesn't disturb a build that starts midway, and deletes what it had to leave the next time", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      write(join(target, "debug", "incremental", "app-2u3mzqpknxa1d", "s-hpd4b6hi9v-06ix02z.lock"), "new");
      return [t.user(join(aside(target)!, "deps"))];
    });
    await expect(t.output.clear("one")).rejects.toThrow("is using its folder");
    expect(built(join(target, "debug"))).toEqual(["incremental"]);

    await t.output.clear("one");
    expect(aside(target)).toBeUndefined();
    expect(built(join(target, "debug"))).toEqual([]);
  });

  it("moves everything back if something was saved in a folder while it moved, or git began to track something", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"));
    const lib = write(join(target, "debug/deps/libapp-62517cd1bd6b2a7a.rlib"));
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      write(join(aside(target)!, "deps", "shot.png"));
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
    expect(existsSync(join(target, "debug/deps/shot.png"))).toBe(true);
    expect(built(join(target, "debug"))).toHaveLength(4);
    t.users.mockImplementationOnce(async () => {
      sh(root, "add", "-f", lib);
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
    expect(sh(root, "status", "--short", "-uno")).toBe("A  target/debug/deps/libapp-62517cd1bd6b2a7a.rlib");
    expect(aside(target)).toBeUndefined();
  });

  it("returns a file that was saved in a folder it couldn't move back the next time", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      write(join(aside(target)!, "deps", "shot.png"));
      write(join(target, "debug/deps/new-0123456789abcdef.o"));
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while/);
    await t.output.clear("one");
    expect(readdirSync(join(target, "debug", "deps"))).toEqual(["shot.png"]);
    expect(aside(target)).toBeUndefined();
  });

  it("returns files from every interrupted clearing, next to newer ones of the same name", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    const left = join(debug, ".nimis-clearing-0123456789ab");
    write(join(left, "deps/libapp-62517cd1bd6b2a7a.rlib"));
    write(join(left, "deps/shot.png"), "old");
    write(join(left, ".nimis-clearing-ba9876543210/deps/inner.png"), "inner");
    write(join(debug, "deps/shot.png"), "new");
    await t.output.clear("one");
    const deps = join(debug, "deps");
    expect(Object.fromEntries(Object.entries(files(deps)).map(([path, text]) => [path.slice(deps.length + 1), text]))).toEqual({ "inner.png": "inner", "shot.png": "new", "shot.png~": "old" });
    expect(aside(debug)).toBeUndefined();
  });

  it("returns files next to what has taken their folder's place, not through it", async () => {
    const t = setup();
    const outside = tempDir();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    const left = join(debug, ".nimis-clearing-0123456789ab");
    for (const name of ["deps/a.png", "build/x/b.png", "incremental/c.png"]) write(join(left, name), name);
    rmSync(join(debug, "deps"), { recursive: true });
    symlinkSync(outside, join(debug, "deps"));
    write(join(debug, "build/x"), "a file now");
    symlinkSync("nowhere", join(debug, "incremental/c.png"));
    mkdirSync(join(debug, ".nimis-clearing-ba9876543210"));
    await t.output.clear("one");
    for (const [name, text] of [["a.png", "deps/a.png"], ["b.png", "build/x/b.png"], ["incremental/c.png~", "incremental/c.png"], ["build/x", "a file now"]]) expect(readFileSync(join(debug, name!), "utf8")).toBe(text);
    expect(readdirSync(outside)).toEqual([]);
    expect(aside(debug)).toBeUndefined();
  });

  it("finishes what was already sure to go when Nimis quit", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    write(join(target, "debug/.nimis-cleared-0123456789ab/build/app/1a37a658e0cdae1e/out/g.rs"));
    write(join(target, "debug/.nimis-clearing-0123456789ab/deps/libapp-62517cd1bd6b2a7a.rlib"));
    await t.output.clear("one");
    expect(aside(target)).toBeUndefined();
    expect(readdirSync(join(target, "debug")).sort()).toEqual([".cargo-lock", "app"]);
  });

  it("moves a large folder in batches, and moves it all back if a turn starts in between", async () => {
    const t = setup();
    const root = t.add("one");
    const deps = join(cargoTarget(join(root, "target")), "debug", "deps");
    write(join(deps, "shot.png")); // So every other file moves by itself.
    for (let i = 0; i < 300; i++) writeFileSync(join(deps, `m-${String(i).padStart(16, "0")}.o`), "");
    const before = files(root);
    // The turn can only start if something else gets to run in between.
    let midway: string[] = [];
    t.users.mockImplementationOnce(async () => {
      setImmediate(() => {
        t.state.blocked = "The thread is working.";
        midway = built(dirname(deps));
      });
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow("The thread is working.");
    // Without its fingerprints, Cargo doesn't take the rest to be there.
    expect(midway).toEqual(["deps", "incremental"]);
    t.state.blocked = null;
    expect(files(root)).toEqual(before);
    expect(aside(join(root, "target"))).toBeUndefined();
    await t.output.clear("one");
    expect(readdirSync(deps)).toEqual(["shot.png"]);
  });

  it("moves the fingerprints back last, so no build takes the rest to be there before it is", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    write(join(debug, "deps/shot.png"));
    for (let i = 0; i < 300; i++) writeFileSync(join(debug, "deps", `m-${String(i).padStart(16, "0")}.o`), "");
    const all = readdirSync(join(debug, "deps")).length;
    let back: number | null = null;
    const look = () => {
      if (existsSync(join(debug, ".fingerprint"))) back = readdirSync(join(debug, "deps")).length;
      else setImmediate(look);
    };
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      look();
      return [t.user(debug)];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/using its folder/);
    await waitFor(() => back !== null, "the fingerprints");
    expect(back).toBe(all);
  });

  it("stays in the worktree if a folder is swapped for a symlink between batches", async () => {
    const t = setup();
    const deps = join(cargoTarget(join(t.add("one"), "target")), "debug", "deps");
    const outside = tempDir();
    write(join(deps, "shot.png"));
    const names = Array.from({ length: 300 }, (_, i) => `m-${String(i).padStart(16, "0")}.o`);
    for (const name of names) writeFileSync(join(deps, name), "");
    // What the next batch would move from there. The first is moved by then, and would be moved back there.
    for (const name of names.slice(150)) writeFileSync(join(outside, name), "");
    t.users.mockImplementationOnce(async () => {
      setImmediate(() => {
        renameSync(deps, `${deps}-moved`);
        symlinkSync(outside, deps);
      });
      return [];
    });
    await expect(t.output.clear("one")).rejects.toThrow(/changed while it was being checked/);
    expect(readdirSync(outside).sort()).toEqual(names.slice(150));
  });

  it("clears what Cargo 1.100 lays out by unit, next to older output, and keeps programs", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    newProfile(join(target, "ci"));
    // Both layouts in one profile, after an upgrade.
    write(join(target, "debug/build/app/902dd6f87a2d54b8/fingerprint/bin-app"));
    write(join(target, "debug/build/app/902dd6f87a2d54b8/out/libapp-902dd6f87a2d54b8.rlib"));
    expect((await t.output.clear("one")).freedBytes).toBeGreaterThan(8 * 50_000);
    for (const name of ["debug", "ci"]) {
      expect(readdirSync(join(target, name)).sort()).toEqual([".cargo-lock", "app"]);
      expect(readFileSync(join(target, name, "app"), "utf8")).toBe("program");
    }
  });

  it("never moves files in Cargo's folders that no build made", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    const debug = join(target, "debug");
    newProfile(join(target, "ci"));
    // Tests write next to their own program, often under its name. A library without a hash may be needed by a finished program.
    const kept = [
      "deps/checkout.png", "deps/app-62517cd1bd6b2a7a.png", "deps/app-62517cd1bd6b2a7a.log", "deps/run-1.png", "deps/shot-0123456789abcdef0", "deps/trace-1766520000123456", "deps/shots-0123456789abcdef/a.png",
      "deps/rustcoutput/notes.md", "deps/libengine.dylib", "deps/engine.d", "deps/app-62517cd1bd6b2a7a.wasm", "deps/old-0123456789abcdef.o/notes.md", "build/report/monday/run/log.txt", "build/notes.log", "build/shot-0123456789abcdef", "build/report/index.html", "build/run-0123456789abcdef/report.md",
      "incremental/plots/s-curve.png", "incremental/app-3vf7a1lql4dko/s-curve.png", ".fingerprint/todo.txt", ".fingerprint/todo/a.txt",
    ].map((name) => join(debug, name));
    kept.push(...["shot.png", "app-902dd6f87a2d54b8.png", "shots/a.png", "notes", "../shots/a.png", "../run/r.png"].map((name) => join(target, "ci/build/app/902dd6f87a2d54b8/out", name)));
    kept.push(join(target, "ci/build/app/902dd6f87a2d54b8/notes.md"), join(target, "ci/build/app/todo.md"));
    for (const path of kept) write(path, path);
    const made = ["deps/engine.engine.1a2b-cgu.0.rcgu.o", "deps/libapp-62517cd1bd6b2a7a.rlib", "build/app-12b27c39abacb709/build_script_build-12b27c39abacb709.d"].map((name) => join(debug, name));
    for (const path of made) write(path);

    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      for (const path of kept) expect(readFileSync(path, "utf8")).toBe(path);
      return [];
    });
    await t.output.clear("one");
    // Next time it can still tell what a test saved under its program's name, so that program stays with it.
    kept.push(join(debug, "deps/app-62517cd1bd6b2a7a"));
    await t.output.clear("one");
    const left = Object.keys(files(target)).filter((path) => ![".cargo-lock", "app", "CACHEDIR.TAG"].some((name) => dirname(path) === debug || path === join(target, name) || path === join(target, "ci", name)));
    expect(left).toEqual([...kept].sort());
    for (const path of made) expect(existsSync(path)).toBe(false);
  });

  it("keeps what finished programs may load while they run, every time: dynamic libraries but not macros, and all that build scripts wrote", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"), "debug", "aarch64-apple-darwin/release");
    newProfile(join(target, "ci"));
    const macro = `\0__rustc_proc_macro_decls_0123abcd__\0`;
    const kept = [
      "debug/deps/libbevy_dylib-16d8fcd55b64ebb2.dylib", "aarch64-apple-darwin/release/deps/libbevy_dylib-16d8fcd55b64ebb2.so", "ci/build/dy-lib/97d25d5690e122b3/out/libdy_lib-97d25d5690e122b3.so", "ci/build/dy-lib/97d25d5690e122b3/out/libdy_lib.dylib",
      "debug/build/sdl-16d8fcd55b64ebb2/output", "debug/build/sdl-16d8fcd55b64ebb2/out/lib/libSDL.so.2", "debug/build/sdl-16d8fcd55b64ebb2/out/SDL.framework/SDL", "debug/build/sdl-16d8fcd55b64ebb2/out/libz-0123456789abcdef.a",
      "ci/build/sdl/16d8fcd55b64ebb2/fingerprint/run-build-script-build-script-build", "ci/build/sdl/16d8fcd55b64ebb2/run/stdout", "ci/build/sdl/16d8fcd55b64ebb2/out/libz-0123456789abcdef.a", "ci/build/sdl/16d8fcd55b64ebb2/out/data.bin",
    ].map((name) => join(target, name));
    for (const path of kept) write(path, path);
    // Only like a macro: the name alone, as in a library that looks for macros.
    write(join(target, "debug/deps/libexpand-16d8fcd55b64ebb2.dylib"), "\0__rustc_proc_macro_decls_\0");
    kept.push(join(target, "debug/deps/libexpand-16d8fcd55b64ebb2.dylib"));
    symlinkSync("libbevy_dylib-16d8fcd55b64ebb2.dylib", join(target, "debug/deps/liblink-16d8fcd55b64ebb2.dylib"));
    for (const name of ["debug/deps/libserde_derive-16d8fcd55b64ebb2.dylib", "aarch64-apple-darwin/release/deps/libserde_derive-16d8fcd55b64ebb2.so", "ci/build/serde/97d25d5690e122b3/out/libserde_derive-97d25d5690e122b3.dylib"]) write(join(target, name), `__rustc_proc_macro_decls_${macro}`);

    for (let times = 0; times < 2; times++) {
      await t.output.clear("one");
      const programs = ["debug", "ci", "aarch64-apple-darwin/release"].flatMap((name) => ["app", ".cargo-lock"].map((file) => join(target, name, file)));
      expect(Object.keys(files(target)).sort()).toEqual([...kept, ...programs, join(target, "CACHEDIR.TAG")].sort());
      expect(readFileSync(join(target, "debug/deps/liblink-16d8fcd55b64ebb2.dylib"), "utf8")).toBe(kept[0]);
    }
  });

  it("moves everything back if one folder can't be moved", async () => {
    const t = setup();
    const root = t.add("one");
    const target = cargoTarget(join(root, "target"), "debug", "release");
    const before = files(root);
    chmodSync(join(target, "release"), 0o555); // Nothing can be made in it, or moved out of it.
    try {
      await expect(t.output.clear("one")).rejects.toThrow();
    } finally {
      chmodSync(join(target, "release"), 0o755);
    }
    expect(files(root)).toEqual(before);
    expect(aside(target)).toBeUndefined();
  });

  it("says so if something couldn't be deleted, and deletes it the next time", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => {
      chmodSync(join(aside(target)!, "build", "app-12b27c39abacb709"), 0o555);
      return [];
    });
    try {
      await expect(t.output.clear("one")).rejects.toThrow(/couldn't be deleted/);
      expect(aside(target)).toContain("/.nimis-cleared-");
    } finally {
      chmodSync(join(aside(target)!, "build", "app-12b27c39abacb709"), 0o755);
    }
    await t.output.clear("one");
    expect(aside(target)).toBeUndefined();
  });

  it("reports how much there is to clear, not counting programs that are kept", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    rmSync(join(debug, "app"));
    writeFileSync(join(debug, "deps", "app-62517cd1bd6b2a7a"), "p".repeat(3_000_000));
    linkSync(join(debug, "deps", "app-62517cd1bd6b2a7a"), join(debug, "app"));
    await waitFor(() => !t.output.report()[0]!.size.measuring, "the size");
    const { size } = t.output.report()[0]!;
    expect(size.bytes).toBeGreaterThanOrEqual(200_000);
    expect(size.bytes).toBeLessThan(1_000_000);
    // Neither are files no build made.
    write(join(debug, "deps", "video.mp4"), "v".repeat(5_000_000));
    const { bytes } = size;
    t.output.report(true);
    await waitFor(() => !t.output.report()[0]!.size.measuring, "the size again");
    expect(Math.abs(t.output.report()[0]!.size.bytes - bytes)).toBeLessThan(50_000);
    const { freedBytes } = await t.output.clear("one");
    expect(Math.abs(freedBytes - bytes)).toBeLessThan(50_000);
    await waitFor(() => t.output.report()[0]!.size.bytes < 50_000, "the new size");
  });
});

// Cargo's launcher finds its toolchain in the home folder, and CI sets another as HOME. The user's own Cargo settings stay out.
const own = Object.entries(process.env).filter(([name]) => !/^(CARGO|RUSTC|RUSTFLAGS|RUSTDOC)/.test(name));
const rustEnv = { RUSTUP_HOME: join(userInfo().homedir, ".rustup"), ...Object.fromEntries(own) };
// CI has it, and must never skip this.
const cargo = !!process.env.CI || ["cargo", "cc"].every((name) => spawnSync(name, ["--version"], { env: rustEnv }).status === 0);

describe("clearing what a real Cargo built", () => {
  it.runIf(cargo)("leaves programs that load libraries from the build's folders launching", { timeout: 180_000 }, async () => {
    const t = setup();
    const root = t.add("one");
    // Libraries from a repository get a hash in their name, as from a registry. One loads the other.
    const libs = makeRepo(join(tempDir(), "libs"));
    const crate = (folder: string, name: string, more: string, source: string, file = "lib.rs") => {
      write(join(folder, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${more}`);
      write(join(folder, "src", file), source);
    };
    crate(join(libs, "inner"), "inner", '[lib]\ncrate-type = ["dylib"]\n', "pub fn seven() -> u32 { 7 }");
    crate(join(libs, "outer"), "outer", '[lib]\ncrate-type = ["dylib"]\n[dependencies]\ninner = { path = "../inner" }\n', "pub fn six_times() -> u32 { inner::seven() * 6 }");
    crate(join(libs, "mac"), "mac", "[lib]\nproc-macro = true\n", "#[proc_macro] pub fn one(_: proc_macro::TokenStream) -> proc_macro::TokenStream { \"1u32\".parse().unwrap() }");
    sh(libs, "add", ".");
    sh(libs, "commit", "-qm", "crates");
    const from = `{ git = "file://${libs}" }`;
    crate(root, "app", `[dependencies]\nouter = ${from}\nmac = ${from}\n[profile.custom]\ninherits = "dev"\n[workspace]\n`, `extern "C" { fn native() -> u32; }
      fn main() { println!("{} {} {}", outer::six_times() + mac::one!(), unsafe { native() }, std::fs::read_to_string(concat!(env!("OUT_DIR"), "/data.txt")).unwrap()); }`, "main.rs");
    write(join(root, "native.c"), "unsigned native(void) { return 5; }");
    const mac = process.platform === "darwin";
    write(join(root, "build.rs"), `fn main() {
      let out = std::env::var("OUT_DIR").unwrap();
      let lib = format!("{out}/libnative.${mac ? "dylib" : "so"}");
      let made = std::process::Command::new("cc").args(["-shared", "-fPIC", "native.c", "-o", &lib${mac ? ', "-install_name", &lib' : ""}]).status().unwrap();
      assert!(made.success());
      std::fs::write(format!("{out}/data.txt"), "data").unwrap();
      println!("cargo:rustc-link-search=native={out}\\ncargo:rustc-link-lib=dylib=native\\ncargo:rustc-link-arg=-Wl,-rpath,{out}");
    }`);
    const env = { ...rustEnv, CARGO_HOME: tempDir(), CARGO_TARGET_DIR: join(root, "target"), CARGO_BUILD_JOBS: "2" };
    const programs: string[] = [];
    const build = (...args: string[]) => execFileSync("cargo", ["build", "-q", ...args], { cwd: root, env, stdio: "pipe" });
    for (const name of ["debug", "custom"]) {
      build("--profile", name === "debug" ? "dev" : name);
      programs.push(join(root, "target", name, "app"));
    }
    // As `cargo run` starts them. On a Mac they know where the build's own libraries are, so only Rust's needs finding.
    const rust = execFileSync("rustc", ["--print", "target-libdir"], { encoding: "utf8", env }).trim();
    const found = Object.keys(files(join(root, "target"))).filter((path) => /\.(so|dylib)$/.test(path)).map((path) => dirname(path));
    const paths = mac ? { DYLD_FALLBACK_LIBRARY_PATH: rust } : { LD_LIBRARY_PATH: [rust, ...new Set(found)].join(":") };
    const launch = () => programs.map((path) => execFileSync(path, { cwd: tempDir(), encoding: "utf8", env: { ...process.env, ...paths } }).trim());
    const works = ["43 5 data", "43 5 data"];
    expect(launch()).toEqual(works);

    const freed = [];
    for (let times = 0; times < 2; times++) {
      freed.push((await t.output.clear("one")).freedBytes);
      expect(launch()).toEqual(works);
    }
    expect(freed[0]).toBeGreaterThan(100_000);
    expect(freed[1]).toBe(0);
    const left = Object.keys(files(join(root, "target")));
    expect(left.filter((path) => /\.(rlib|rmeta|o)$|libmac/.test(path))).toEqual([]);

    build();
    expect(launch()).toEqual(works);
  });
});

describe("trimming what a real Cargo built", () => {
  it.runIf(cargo)("leaves the newest builds usable with all they were made from, and Cargo able to make the others again", { timeout: 120_000 }, async () => {
    const t = setup({ worktree: 0, left: 0, total: Infinity });
    const root = t.add("one");
    // More versions of a crate at once than the builds of one thing that are kept, each with a build script.
    const versions = [1, 2, 3, 4, 5];
    const deps = tempDir();
    for (const n of versions) {
      write(join(deps, `${n}`, "Cargo.toml"), `[package]\nname = "dep"\nversion = "${n}.0.0"\nedition = "2021"\n[features]\na = []\nb = []\nc = []\n`);
      write(join(deps, `${n}`, "src", "lib.rs"), `pub const N: u32 = ${n};`);
      write(join(deps, `${n}`, "build.rs"), `fn main() { println!("cargo:rustc-cfg=v${n}"); }`);
    }
    write(join(root, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[features]\na = ["dep1/a"]\nb = ["dep1/b"]\nc = ["dep1/c"]\n[workspace]\n[dependencies]\n' + versions.map((n) => `dep${n} = { package = "dep", path = "${deps}/${n}" }\n`).join(""));
    write(join(root, "src", "lib.rs"), "pub fn seven() -> u32 { dep1::N + dep2::N + dep3::N + dep4::N + dep5::N - 8 }");
    write(join(root, "src", "main.rs"), 'fn main() { println!("{}", app::seven()); }');
    const env = { ...rustEnv, CARGO_HOME: tempDir(), CARGO_TARGET_DIR: join(root, "target"), CARGO_BUILD_JOBS: "2" };
    const run = (...features: string[]) => {
      const { stderr, stdout, status } = spawnSync("cargo", ["run", "-v", ...(features.length ? ["--features", features.join()] : [])], { cwd: root, env, encoding: "utf8" });
      expect([status, stdout.trim()]).toEqual([0, "7"]);
      return stderr.includes("Compiling") ? "built" : "fresh";
    };
    const all = [[], ["a"], ["b"], ["c"]];
    expect(all.map((features) => run(...features))).toEqual(["built", "built", "built", "built"]);
    expect(all.map((features) => run(...features))).toEqual(["fresh", "fresh", "fresh", "fresh"]);
    const libraries = () => Object.keys(files(join(root, "target"))).filter((path) => /libdep-[^/]*\.rlib$/.test(path)).length;
    // The first version was built for each set of features.
    expect(libraries()).toBe(8);
    await t.output.sweep();
    expect(libraries()).toBe(7);
    const compiled = () => Object.keys(files(join(root, "target"))).filter((path) => /build[-_]script[-_]build[^/]*\.d$/.test(path)).length;
    expect(compiled()).toBe(7);
    expect(all.toReversed().map((features) => run(...features))).toEqual(["fresh", "fresh", "fresh", "built"]);
  });
});

describe("clearing idle threads automatically", () => {
  it("waits until both the thread and its last build are old enough", async () => {
    const t = setup();
    const root = t.add("one");
    const debug = join(cargoTarget(join(root, "target"), "debug", "release"), "debug");
    await t.output.sweep();
    expect(built(debug)).toHaveLength(4);

    t.advance(73 * HOUR);
    // Someone built there by hand an hour ago.
    const recent = (Date.now() + 72 * HOUR) / 1000;
    utimesSync(join(root, "target", "release", "deps"), recent, recent);
    await t.output.sweep();
    expect(built(debug)).toHaveLength(4);
    // Or only linked a program again.
    const old = Date.now() / 1000;
    utimesSync(join(root, "target", "release", "deps"), old, old);
    utimesSync(join(root, "target", "release"), recent, recent);
    t.advance(1.1 * HOUR);
    await t.output.sweep();
    expect(built(debug)).toHaveLength(4);

    t.advance(72 * HOUR);
    await t.output.sweep();
    expect(built(debug)).toEqual([]);
    expect(existsSync(join(debug, "app"))).toBe(true);
  });

  it("tries again an hour after something got in the way at the last moment", async () => {
    const t = setup();
    const target = cargoTarget(join(t.add("one"), "target"));
    const debug = join(target, "debug");
    const old = Date.now() / 1000 - 100 * 3600;
    write(join(debug, "deps", "shot.png"));
    for (const name of ["deps", "build", "incremental", ".fingerprint", "."]) utimesSync(join(debug, name), old, old);
    for (const name of ["build/app-12b27c39abacb709", "incremental/app-2u3mzqpknxa1d"]) utimesSync(join(debug, name), old, old);
    Object.assign(t.threads[0]!, { createdAt: old * 1000, updatedAt: old * 1000 });
    t.users.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [t.user(join(debug, "app"))]);
    await t.output.sweep();
    expect(built(debug)).toHaveLength(4);
    t.advance(1.1 * HOUR);
    await t.output.sweep();
    expect(built(debug)).toEqual(["deps"]);
  });

  it("counts work in the thread and changes to it as use", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    const old = { activityAt: t.host.now(), updatedAt: t.host.now(), createdAt: 0 };
    t.advance(100 * HOUR);
    for (const recent of [{ activityAt: t.host.now() }, { updatedAt: t.host.now() }]) {
      Object.assign(t.threads[0]!, old, recent);
      await t.output.sweep();
      expect(built(debug)).toHaveLength(4);
    }
    Object.assign(t.threads[0]!, old);
    await t.output.sweep();
    expect(built(debug)).toEqual([]);
  });

  it("does nothing while it's off, and skips a blocked thread without holding up the others", async () => {
    const t = setup();
    const [one, two] = ["one", "two"].map((id) => join(cargoTarget(join(t.add(id), "target")), "debug"));
    t.advance(100 * HOUR);
    t.state.hours = null;
    await t.output.sweep();
    expect(built(one!)).toHaveLength(4);
    t.state.hours = 72;
    vi.mocked(t.host.blocked).mockImplementation((thread) => (thread.id === "one" ? "The thread is working." : null));
    await t.output.sweep();
    expect(built(one!)).toHaveLength(4);
    expect(built(two!)).toEqual([]);
  });

  it("stops if it's turned off while a thread is being checked", async () => {
    const t = setup();
    const debug = join(cargoTarget(join(t.add("one"), "target")), "debug");
    t.advance(100 * HOUR);
    t.users.mockImplementationOnce(async () => {
      t.state.hours = null;
      return [];
    });
    await t.output.sweep();
    expect(built(debug)).toHaveLength(4);
  });
});

describe("keeping build output within its limits", () => {
  const KB = 1024;
  const none = { worktree: Infinity, left: 0, total: Infinity };
  const hash = (n: number) => n.toString(16).padStart(16, "0");

  /** Cargo's fingerprint of a build, and the number that stands for it in what was made from it. */
  const print = (n: number) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt.asUintN(64, BigInt(n + 1) * 0x9e3779b97f4a7c15n));
    return { hex: bytes.toString("hex"), number: bytes.readBigUInt64LE() };
  };

  /** A build of `name` as Cargo 1.97 leaves it, or 1.100 with `own` folders, made `at` minutes after the first from the builds `from`. */
  function build(debug: string, name: string, n: number, at = n, { own = false, target = `lib-${name}`, from = [] as number[] } = {}): string[] {
    const folder = own ? join("build", name, hash(n), "fingerprint") : join(".fingerprint", `${name}-${hash(n)}`);
    const output = own ? join("build", name, hash(n), "out", `lib${name}.rlib`) : join("deps", `lib${name}-${hash(n)}.rlib`);
    const paths = [join(folder, `${target}.json`), join(folder, target), own ? output.replace(".rlib", `-${hash(n)}.rlib`) : output, ...(own ? [] : [join("deps", `${name}-${hash(n)}.d`)])];
    write(join(debug, ".cargo-lock"), "");
    for (const path of paths) write(join(debug, path), "o".repeat(path.includes(".rlib") ? 100 * KB : 10));
    writeFileSync(join(debug, paths[0]!), `{"rustc":1,"features":"[\\"a\\"]","deps":[${from.map((m) => `[${m},"x",false,${print(m).number}]`).join()}],"local":[{"Precalculated":"1"}]}`);
    writeFileSync(join(debug, paths[1]!), print(n).hex);
    const time = 1_700_000_000 + at * 60;
    for (const path of paths.slice(0, 2)) utimesSync(join(debug, path), time, time);
    return paths;
  }

  const target = (root: string) => {
    write(join(root, "target", "CACHEDIR.TAG"), TAG);
    return join(root, "target", "debug");
  };
  const left = (debug: string, builds: string[][]) => builds.map((paths) => paths.filter((path) => existsSync(join(debug, path))).length / paths.length);

  it.each([false, true])("deletes older builds of the same thing from a thread in use, each whole (Cargo 1.100: %s)", async (own) => {
    const t = setup({ ...none, worktree: 700 * KB, left: 500 * KB });
    const debug = target(t.add("one"));
    // Made out of order, and one other thing older than all of them.
    const app = [5, 2, 4, 1, 3, 6].map((n) => build(debug, "app", n, n, { own }));
    const serde = build(debug, "serde", 9, 0, { own });
    write(join(debug, "app"), "program");
    await t.output.sweep();
    expect(left(debug, app)).toEqual([1, 0, 1, 0, 0, 1]);
    expect(left(debug, [serde])).toEqual([1]);
    expect(readFileSync(join(debug, "app"), "utf8")).toBe("program");
    expect(aside(join(debug, ".."))).toBeUndefined();
  });

  it("keeps the newest three builds of each thing, however large they are", async () => {
    const t = setup({ ...none, worktree: 0 });
    const debug = target(t.add("one"));
    const lib = [1, 2, 3, 4].map((n) => build(debug, "app", n));
    // The same package's tests, and the same name in another profile, are other things.
    const tests = [11, 12, 13].map((n) => build(debug, "app", n, n, { target: "test-lib-app" }));
    const release = [21, 22, 23].map((n) => build(join(debug, "..", "release"), "app", n, 0));
    const sessions = [1, 2, 3, 4].map((n) => {
      const path = `incremental/app-${n}u3mzqpknxa1d`;
      write(join(debug, path, "s-hpd4b6hi9v-06ix02z-4gwf0tgloho64bzz", "dep-graph.bin"), "o".repeat(100 * KB));
      utimesSync(join(debug, path), 1_700_000_000 + n, 1_700_000_000 + n);
      return [path];
    });
    // What a build script wrote stays, and so does what says it ran.
    const script = [1, 2, 3, 4].map((n) => {
      write(join(debug, `build/sys-${hash(30 + n)}/out/lib.a`));
      write(join(debug, `.fingerprint/sys-${hash(30 + n)}/run-build-script-build-script-build.json`));
      return [`build/sys-${hash(30 + n)}/out/lib.a`, `.fingerprint/sys-${hash(30 + n)}`];
    });
    await t.output.sweep();
    expect(left(debug, lib)).toEqual([0, 1, 1, 1]);
    expect(left(debug, tests)).toEqual([1, 1, 1]);
    expect(left(join(debug, "..", "release"), release)).toEqual([1, 1, 1]);
    expect(left(debug, sessions)).toEqual([0, 1, 1, 1]);
    expect(left(debug, script)).toEqual([1, 1, 1, 1]);
  });

  it.each([false, true])("keeps what the newest builds were made from, however old (Cargo 1.100: %s)", async (own) => {
    const t = setup({ ...none, worktree: 0 });
    const debug = target(t.add("one"));
    // Five versions of a crate, with newer builds of it that only older builds of the app used.
    const versions = [1, 2, 3, 4, 5].map((n) => build(debug, "dep", n, n, { own, from: n === 3 ? [30] : [] }));
    const newer = [6, 7, 8, 9].map((n) => build(debug, "dep", n));
    // One needs what its build script wrote, and so the script, which needed a crate too.
    const ran = join(debug, own ? `build/dep/${hash(30)}/fingerprint` : `.fingerprint/dep-${hash(30)}`);
    write(join(ran, "run-build-script-build-script-build.json"), `{"deps":[[1,"build_script_build",false,${print(31).number}]]}`);
    write(join(ran, "run-build-script-build-script-build"), print(30).hex);
    const scripts = [31, 32, 33, 34, 35].map((n) => build(debug, "dep", n, n, { own, target: "build-script-build-script-build", from: n === 31 ? [41] : [40] }));
    const cc = [40, 41, 42, 43, 44, 45].map((n) => build(debug, "cc", n));
    // For another platform.
    const other = join(debug, "..", "wasm32-unknown-unknown", "debug");
    const app = [51, 52, 53, 54].map((n) => build(other, "app", n, n, { from: n === 51 ? [6] : [1, 2, 3, 4, 5] }));
    await t.output.sweep();
    expect(left(other, app)).toEqual([0, 1, 1, 1]);
    expect(left(debug, versions)).toEqual([1, 1, 1, 1, 1]);
    expect(left(debug, newer)).toEqual([0, 1, 1, 1]);
    expect(left(debug, scripts)).toEqual([1, 0, 1, 1, 1]);
    // The newest three scripts were made from the first.
    expect(left(debug, cc)).toEqual([1, 1, 0, 1, 1, 1]);
  });

  it("deletes the oldest first, whatever it's a build of, and only until enough is gone", async () => {
    const t = setup({ ...none, worktree: 1050 * KB, left: 1000 * KB });
    const debug = target(t.add("one"));
    const app = [1, 3, 5, 7, 9].map((n) => build(debug, "app", n));
    const serde = [2, 4, 6, 8, 10].map((n) => build(debug, "serde", n));
    // An interrupted clearing left this.
    write(join(debug, ".nimis-cleared-0123456789ab", "deps", "old.o"));
    // And moved this, with a screenshot in it.
    const interrupted = join(debug, ".nimis-clearing-0123456789ab");
    build(interrupted, "app", 11);
    rmSync(join(interrupted, ".cargo-lock"));
    write(join(interrupted, "deps", "shot.png"));
    await t.output.sweep();
    expect(left(debug, app)).toEqual([0, 1, 1, 1, 1]);
    expect(left(debug, serde)).toEqual([0, 1, 1, 1, 1]);
    expect(aside(join(debug, ".."))).toBeUndefined();
    expect(existsSync(join(debug, "deps", "shot.png"))).toBe(true);
  });

  it("deletes nothing while a process uses the folder", async () => {
    const t = setup({ ...none, worktree: 0 });
    const debug = target(t.add("one"));
    const builds = [1, 2, 3, 4].map((n) => build(debug, "app", n));
    t.state.users = [t.user(join(debug, "deps"))];
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([1, 1, 1, 1]);
  });

  it("clears an idle one if what's left of a trimmed one still takes the total over", async () => {
    const t = setup({ worktree: 400 * KB, left: 0, total: 400 * KB });
    const [idle, used] = ["idle", "used"].map((id) => target(t.add(id))) as [string, string];
    const one = build(idle, "app", 1);
    const five = [1, 2, 3, 4, 5].map((n) => build(used, "app", n));
    t.threads[1]!.activityAt = t.advance(2 * HOUR);
    await t.output.sweep();
    expect(left(used, five)).toEqual([0, 0, 1, 1, 1]);
    expect(left(idle, [one])).toEqual([0]);
  });

  it("clears nothing whose size it can't tell, or once its thread is gone", async () => {
    const t = setup({ ...none, total: 300 * KB });
    const debugs = ["a", "b", "c"].map((id) => target(t.add(id)));
    const builds = debugs.map((debug) => build(debug, "app", 1));
    t.advance(2 * HOUR);
    const { sizes } = t.output as unknown as { sizes: { measure(...args: unknown[]): Promise<unknown> } };
    const measure = vi.spyOn(sizes, "measure").mockRejectedValue(new Error("du failed"));
    await t.output.sweep();
    expect(debugs.map((debug, i) => left(debug, [builds[i]!])[0])).toEqual([1, 1, 1]);
    measure.mockRestore();
    // The last is deleted once all were measured, and the others are within the limit without it.
    const original = sizes.measure.bind(sizes);
    let measured = 0;
    vi.spyOn(sizes, "measure").mockImplementation(async (...args) => {
      const size = await original(...args);
      if (++measured === 3) t.threads.pop();
      return size;
    });
    await t.output.sweep();
    expect(measured).toBe(3);
    expect(debugs.map((debug, i) => left(debug, [builds[i]!])[0])).toEqual([1, 1, 1]);
  });

  it("tells packages with the same target apart, and leaves what it can't tell", async () => {
    const t = setup({ ...none, worktree: 0 });
    const debug = target(t.add("one"));
    const scripts = [1, 2, 3, 4].map((n) => build(debug, `crate${n}`, n, n, { target: "build-script-build-script-build", own: n > 2 }));
    const others = [1, 2, 3, 4].flatMap((n) => [`incremental/crate${n}-2u3mzqpknxa1d/s-hpd4b6hi9v-06ix02z-4gwf0tgloho64bzz/dep-graph.bin`, `deps/libapp-${hash(20 + n)}.rlib`, "deps/notes.txt"]);
    for (const path of others) write(join(debug, path));
    await t.output.sweep();
    expect(left(debug, [...scripts, others])).toEqual([1, 1, 1, 1, 1]);
  });

  it("deletes nothing if clearing is turned off while it checks", async () => {
    for (const limits of [{ ...none, worktree: 0 }, { ...none, total: 0 }]) {
      const t = setup(limits);
      const debug = target(t.add("one"));
      const builds = [1, 2, 3, 4].map((n) => build(debug, "app", n));
      t.advance(2 * HOUR);
      t.users.mockImplementationOnce(async () => {
        t.state.hours = null;
        return [];
      });
      await t.output.sweep();
      expect(t.users).toHaveBeenCalled();
      expect(left(debug, builds)).toEqual([1, 1, 1, 1]);
    }
  });

  it("leaves a worktree alone that's within its limit, whose thread is busy, or while clearing is off", async () => {
    const t = setup({ ...none, worktree: 300 * KB });
    const debug = target(t.add("one"));
    const builds = [1, 2, 3, 4].map((n) => build(debug, "app", n));
    t.state.blocked = "The thread is working.";
    await t.output.sweep();
    t.state.blocked = null;
    t.state.hours = null;
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([1, 1, 1, 1]);
    // As soon as it's between turns.
    t.state.hours = 72;
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([0, 1, 1, 1]);

    const u = setup({ ...none, worktree: 900 * KB });
    const other = target(u.add("one"));
    const small = [1, 2, 3, 4].map((n) => build(other, "app", n));
    await u.output.sweep();
    expect(left(other, small)).toEqual([1, 1, 1, 1]);
  });

  it("measures again once the thread was used, or after a while, and trims at most hourly", async () => {
    const t = setup({ ...none, worktree: 400 * KB });
    const debug = target(t.add("one"));
    const builds = [1, 2, 3].map((n) => build(debug, "app", n));
    await t.output.sweep();
    builds.push(build(debug, "app", 4));
    t.advance(HOUR);
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([1, 1, 1, 1]);
    t.threads[0]!.activityAt = t.host.now();
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([0, 1, 1, 1]);
    builds.push(build(debug, "app", 5));
    t.advance(HOUR * 0.6);
    t.threads[0]!.activityAt = t.host.now();
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([0, 1, 1, 1, 1]);
    t.advance(HOUR * 0.6);
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([0, 0, 1, 1, 1]);
    // Someone built there by hand.
    builds.push(build(debug, "app", 6));
    t.advance(HOUR * 6);
    await t.output.sweep();
    expect(left(debug, builds)).toEqual([0, 0, 0, 1, 1, 1]);
  });

  it("doesn't restart the wait for clearing an idle thread", async () => {
    const t = setup({ ...none, worktree: 0 });
    const debug = target(t.add("one"));
    for (const n of [1, 2, 3, 4]) build(debug, "app", n);
    const old = Date.now() / 1000 - 1000;
    const folders = ["", "deps", ".fingerprint"].map((name) => join(debug, name));
    for (const folder of folders) utimesSync(folder, old, old);
    await t.output.sweep();
    expect(readdirSync(join(debug, "deps"))).toHaveLength(6);
    for (const folder of folders) expect(statSync(folder).mtimeMs / 1000).toBeCloseTo(old, 0);
  });

  it("clears the longest idle threads while all of them are over the total, but none used within the hour", async () => {
    const t = setup({ ...none, total: 300 * KB });
    const debugs = ["new", "older", "oldest", "busy"].map((id) => target(t.add(id)));
    const builds = debugs.map((debug, i) => build(debug, "app", i + 1));
    const now = t.advance(100 * HOUR);
    t.state.hours = 1000;
    [0.5, 2, 3, 4].forEach((hours, i) => (t.threads[i]!.activityAt = now - hours * HOUR));
    vi.mocked(t.host.blocked).mockImplementation((thread) => (thread.id === "busy" ? "The thread is working." : null));
    await t.output.sweep();
    // 400 KB and a bit: two have to go.
    expect(debugs.map((debug, i) => left(debug, [builds[i]!])[0])).toEqual([1, 0, 0, 1]);

    const more = build(debugs[2]!, "app", 9);
    build(debugs[1]!, "app", 8);
    const later = t.advance(7 * HOUR);
    t.threads[0]!.activityAt = later;
    t.threads[1]!.activityAt = later;
    t.threads[2]!.activityAt = later - HOUR / 2;
    await t.output.sweep();
    expect(left(debugs[2]!, [more])).toEqual([1]);
  });

  it("stops at the total, the longest idle first", async () => {
    const t = setup({ ...none, total: 300 * KB });
    const debugs = ["a", "b", "c"].map((id) => target(t.add(id)));
    const builds = debugs.map((debug, i) => build(debug, "app", i + 1));
    const now = t.advance(100 * HOUR);
    t.state.hours = 1000;
    [5, 9, 7].forEach((hours, i) => (t.threads[i]!.activityAt = now - hours * HOUR));
    await t.output.sweep();
    expect(debugs.map((debug, i) => left(debug, [builds[i]!])[0])).toEqual([1, 0, 1]);
  });

  it("leaves a worktree someone built in within the hour, though its thread is idle", async () => {
    const t = setup({ ...none, total: 0 });
    const debug = target(t.add("one"));
    const app = build(debug, "app", 1);
    const now = t.advance(10 * HOUR);
    const at = (hours: number) => utimesSync(join(debug, "deps"), (now - hours * HOUR) / 1000, (now - hours * HOUR) / 1000);
    at(0.5);
    await t.output.sweep();
    expect(left(debug, [app])).toEqual([1]);
    at(1.5);
    // It's tried once an hour.
    await t.output.sweep();
    expect(left(debug, [app])).toEqual([1]);
    t.advance(HOUR);
    await t.output.sweep();
    expect(left(debug, [app])).toEqual([0]);
  });

  it("goes by what's there now, not by what was hours ago", async () => {
    const t = setup({ ...none, worktree: 400 * KB, total: 550 * KB });
    const [a, b, c] = ["a", "b", "c"].map((id) => target(t.add(id))) as [string, string, string];
    const first = [build(a, "app", 1), build(a, "app", 2)];
    build(b, "app", 3);
    build(b, "app", 4);
    t.advance(HOUR);
    await t.output.sweep();
    // Cleaned by hand, which nothing tells Nimis, while another grew.
    rmSync(b, { recursive: true });
    const grown = [5, 6].map((n) => build(c, "app", n));
    t.threads[2]!.activityAt = t.advance(2 * HOUR);
    await t.output.sweep();
    expect(left(a, first)).toEqual([1, 1]);
    // One that was just trimmed counts for what's left of it.
    grown.push(...[7, 8, 9].map((n) => build(c, "app", n)));
    rmSync(join(a, "deps", `libapp-${hash(1)}.rlib`));
    t.threads[2]!.activityAt = t.advance(HOUR);
    await t.output.sweep();
    expect(left(c, grown)).toEqual([0, 0, 1, 1, 1]);
    expect(left(a, first)[1]).toBe(1);
  });

  it("counts what a clearing that failed partway did delete", async () => {
    const t = setup({ ...none, total: 200 * KB });
    const [a, b] = ["a", "b"].map((id) => target(t.add(id))) as [string, string];
    const builds = [build(a, "app", 1), build(b, "app", 2)];
    const session = join("incremental", "app-2u3mzqpknxa1d", "s-hpd4b6hi9v-06ix02z-4gwf0tgloho64bzz");
    write(join(a, session, "dep-graph.bin"));
    chmodSync(join(a, session), 0o555);
    const now = t.advance(100 * HOUR);
    t.state.hours = 1000;
    [9, 5].forEach((hours, i) => (t.threads[i]!.activityAt = now - hours * HOUR));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await t.output.sweep();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Some build output couldn't be deleted"));
      expect([left(a, [builds[0]!]), left(b, [builds[1]!])]).toEqual([[0], [1]]);
    } finally {
      warn.mockRestore();
      chmodSync(join(aside(join(a, "..")) ?? a, session), 0o755);
    }
  });

  it("sets what docs/conversations.md and Settings say (change all)", () => {
    expect(LIMITS).toEqual({ worktree: 25 * 1024 ** 3, left: 20 * 1024 ** 3, total: 150 * 1024 ** 3 });
  });
});

describe("findProfiles", () => {
  it("knows a cross-compiled target, but not one in node_modules, or what tests and docs hold", async () => {
    const root = join(tempDir(), "w");
    makeRepo(root);
    cargoTarget(join(root, "target"), "x86_64-unknown-linux-gnu/release");
    cargoTarget(join(root, "node_modules", "target"));
    for (const name of ["tmp", "doc", "package"]) profile(join(root, "target", name, "debug"));
    const target = join(realpathSync(root), "target");
    expect(await findProfiles(realpathSync(root))).toMatchObject([{ target, path: join(target, "x86_64-unknown-linux-gnu", "release"), pieces: { length: 4 } }]);
  });
});

describe("the backend's threads", () => {
  async function project(backend: BackendOptions = {}) {
    let clock = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, scheduleTimer: false, now: () => clock, ...backend } });
    commit(t.repo, ".gitignore", "target\n");
    await t.backend.updateSettings({ autoTitle: false });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const path = t.thread(thread.id)!.worktreePath!;
    // Not this computer's real processes, which are checked below.
    Object.assign(t.backend.buildOutput, { users: async () => [] });
    return { ...t, id: thread.id, path, debug: join(cargoTarget(join(path, "target")), "debug"), advance: (ms: number) => (clock += ms) };
  }

  it("clears a thread that isn't settled, and changes nothing else about it", async () => {
    const t = await project();
    write(join(t.path, "work.txt"), "uncommitted");
    const before = t.thread(t.id);
    const events = t.backend.getEvents(t.id);
    expect((await t.backend.clearBuildOutput(t.id)).freedBytes).toBeGreaterThan(0);
    expect(built(t.debug)).toEqual([]);
    expect(t.thread(t.id)).toEqual(before);
    expect(t.backend.getEvents(t.id)).toEqual(events);
    expect(readFileSync(join(t.path, "work.txt"), "utf8")).toBe("uncommitted");
  });

  it("refuses while the thread works or has queued messages", async () => {
    const t = await project();
    const release = holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(t.id, "work");
    await waitFor(() => t.statusOf(t.id) === "running", "the turn");
    await expect(t.backend.clearBuildOutput(t.id)).rejects.toThrow("The thread is working.");
    t.backend.sendMessage(t.id, "next");
    await expect(t.backend.clearBuildOutput(t.id)).rejects.toThrow("The thread has queued messages.");
    expect(t.backend.buildOutput.report()[0]).toMatchObject({ threadId: t.id, blocked: "The thread has queued messages." });
    expect(built(t.debug)).toHaveLength(4);
    release();
    await waitFor(() => t.statusOf(t.id) === "idle" && !t.backend.getQueue(t.id).items.length, "the queue");
  });

  it("refuses while anything else of the thread's could be using the worktree", async () => {
    const t = await project();
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    const system = (m: Record<string, unknown>) => {
      for (const event of claudeEvents({ uuid: crypto.randomUUID(), session_id: "s", type: "system", ...m })) hooks.onEvent(event);
    };
    const refuses = async (reason: string) => {
      await expect(t.backend.clearBuildOutput(t.id)).rejects.toThrow(reason);
      expect(built(t.debug)).toHaveLength(4);
    };
    const inside = t.backend as unknown as Record<"hasPendingApproval" | "inTurn", () => boolean> & {
      devServers: { get(id: string): number[] | undefined };
      sideChats: { get(id: string): { status: string }[] };
      committing: Set<string>;
      quitting: boolean;
    };
    const during = async (mock: { mockRestore(): void }, reason: string) => {
      await refuses(reason);
      mock.mockRestore();
    };
    await during(vi.spyOn(inside, "hasPendingApproval").mockReturnValue(true), "An approval or question is waiting.");
    await during(vi.spyOn(inside.devServers, "get").mockReturnValue([5173]), "A server it started is still running.");
    await during(vi.spyOn(inside.sideChats, "get").mockReturnValue([{ status: "running" }]), "A side chat is being answered.");
    const sets: [string, string][] = [["deleting", "The thread or its worktree is being deleted."], ["setups", "The thread is being set up."], ["setupResumes", "The thread is being set up."]];
    for (const name of ["compacting", "resumes", "pendingStops", "forcing", "handoffs", "changingPermissions", "slots"]) sets.push([name, "The thread is working."]);
    for (const [name, reason] of sets) {
      const set = (t.backend as unknown as Record<string, { has(id: string): boolean }>)[name]!;
      await during(vi.spyOn(set, "has").mockReturnValue(true), reason);
    }
    inside.committing.add(t.path);
    await refuses("Commit & PR is running.");
    inside.committing.delete(t.path);
    inside.quitting = true;
    await refuses("Nimis is closing.");
    inside.quitting = false;

    vi.spyOn(t.backend.desktops, "threadDevice").mockReturnValueOnce("Studio");
    await refuses("That thread is on Studio, and clearing build output works only with threads on this computer.");
    expect(t.backend.buildOutput.report()[0]!.blocked).toBeNull();
    system({ subtype: "task_started", task_id: "b1", tool_use_id: "toolu_b1", description: "cargo watch", task_type: "local_bash", is_backgrounded: true });
    await refuses("Background work is still running.");
  });

  it("isn't stopped by the thread's own session, which waits in its worktree", async () => {
    const t = await project();
    const { processes } = t.backend as unknown as { processes: { snapshot(id?: string): Promise<{ pid: number }[]> } };
    vi.spyOn(processes, "snapshot").mockImplementation(async (id) => (id === t.id ? [{ pid: 77 }] : []));
    Object.assign(t.backend.buildOutput, { users: async () => [{ pid: 77, ppid: 1, command: "claude", paths: [realpathSync(t.path)] }] });
    await t.backend.clearBuildOutput(t.id);
    expect(built(t.debug)).toEqual([]);
  });

  it("lets a turn start midway, which finds no half-deleted build", async () => {
    const t = await project();
    const users = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      t.backend.sendMessage(t.id, "build it");
      write(join(t.debug, "deps", "new-0123456789abcdef.o"), "new");
      return [];
    });
    Object.assign(t.backend.buildOutput, { users });
    await t.backend.clearBuildOutput(t.id);
    expect(readdirSync(join(t.debug, "deps"))).toEqual(["new-0123456789abcdef.o"]);
    expect(built(t.debug)).toEqual(["deps"]);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn");
  });

  it("clears and checks the disk on the timer", async () => {
    const t = await project({ sweepIntervalMs: 50 });
    const check = vi.spyOn(t.backend.space, "check");
    t.advance(73 * HOUR);
    await waitFor(() => !built(t.debug).length && check.mock.calls.length > 0, "the sweep");
  });

  it("warns every window about low disk space, and remembers that it was dismissed", async () => {
    const t = await project();
    const GB = 1024 ** 3;
    const read = vi.fn(async () => ({ free: 5 * GB, total: 1000 * GB }));
    const { host } = t.backend.space as unknown as { host: { read: typeof read } };
    host.read = read;
    const warned = () => t.events.filter((e) => e.type === "disk-warning-changed").length;
    expect(await t.backend.space.check()).toMatchObject({ warn: true });
    t.backend.space.dismiss();
    expect(await t.backend.space.check()).toMatchObject({ low: true, warn: false });
    expect(warned()).toBe(2);
  });

  it("doesn't offer a worktree another thread or project uses, or a project's own folder", async () => {
    const t = await project();
    const local = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(local.id) === "idle", "the local turn");
    expect(t.backend.buildOutput.report().map((r) => r.threadId)).toEqual([t.id]);
    await expect(t.backend.clearBuildOutput(local.id)).rejects.toThrow(/no worktree of its own/);
    await t.backend.addProject(t.path);
    expect(t.backend.buildOutput.report()).toEqual([]);
    await expect(t.backend.clearBuildOutput(t.id)).rejects.toThrow(/no worktree of its own/);
  });

  it("leaves private threads alone", async () => {
    const t = await project();
    withhold(t.store, t.id);
    t.advance(100 * HOUR);
    await t.backend.buildOutput.sweep();
    await expect(t.backend.clearBuildOutput(t.id)).rejects.toThrow(/no worktree of its own/);
    expect(t.backend.buildOutput.report()).toEqual([]);
    expect(built(t.debug)).toHaveLength(4);
  });

  it("keeps local notes beside a build script through both scheduled sweeps", async () => {
    const t = await project();
    const folder = join(t.debug, "build/app-12b27c39abacb709");
    const notes = write(join(folder, "build-script-notes.md"), "local");
    chmodSync(join(t.debug, "app"), 0o755);
    write(join(t.debug, "app.d"));
    await t.backend.settleThread(t.id);
    t.advance(4 * 24 * HOUR);
    await t.backend.buildOutput.sweep();
    expect(existsSync(join(folder, "build-script-build"))).toBe(false);
    await t.backend.sweepSettled();
    expect(t.thread(t.id)?.cleanupBlocked).toContain("build-script-notes.md");
    expect(readFileSync(notes, "utf8")).toBe("local");
  });

  it("checks local files among Cargo products before automatic cleanup, then removes generated output", async () => {
    const t = await project();
    chmodSync(join(t.debug, "app"), 0o755);
    write(join(t.debug, "app.d"));
    write(join(t.debug, "libapp.d"));
    write(join(t.debug, "libapp.rlib"));
    const ci = join(t.path, "target/ci");
    newProfile(ci);
    chmodSync(join(ci, "app"), 0o755);
    write(join(ci, "app.d"));
    write(join(ci, "build/sdl/16d8fcd55b64ebb2/run/stdout"));
    write(join(ci, "libapp.a"));
    await t.backend.settleThread(t.id);
    t.advance(4 * 24 * HOUR);
    for (const local of [
      "debug/reproduce", "debug/build/app-12b27c39abacb709/build-script-notes.md", "ci/build/sdl/16d8fcd55b64ebb2/run/notes.md",
      "debug/deps/shot.png", "debug/deps/trace-1766520000123456", "debug/build/notes.log", "debug/build/report/index.html",
      "debug/incremental/plots/s-curve.png", "debug/.fingerprint/todo.txt", "ci/build/app/902dd6f87a2d54b8/out/shot.png",
    ]) {
      const file = write(join(t.path, "target", local), "local");
      if (local === "debug/reproduce") chmodSync(file, 0o755);
      await t.backend.sweepSettled();
      expect(t.thread(t.id)?.cleanupBlocked, local).toMatch(/ignored or untracked files/);
      expect(readFileSync(file, "utf8")).toBe("local");
      renameSync(file, join(t.dir, "saved-" + local.replaceAll("/", "-")));
      t.advance(HOUR);
    }
    await t.backend.sweepSettled();
    expect(existsSync(t.path)).toBe(false);
    expect(t.thread(t.id)).toBeUndefined();
  });

  it("lets a delete wait for clearing to finish", async () => {
    const t = await project();
    chmodSync(join(t.debug, "app"), 0o755);
    write(join(t.debug, "app.d"));
    // Hold the check after the folders were moved aside.
    let release = () => {};
    const held = new Promise<FileUser[]>((resolve) => (release = () => resolve([])));
    const users = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(held);
    Object.assign(t.backend.buildOutput, { users });
    const clearing = t.backend.clearBuildOutput(t.id);
    await waitFor(() => users.mock.calls.length === 2, "the folders to be moved");
    const settled = vi.spyOn(t.backend.buildOutput, "settled");
    const deletion = t.backend.deleteThread(t.id, true);
    await waitFor(() => settled.mock.calls.length > 0, "the delete to reach its worktree");
    let waited = true;
    void settled.mock.results[0]!.value.then(() => (waited = false));
    await new Promise((r) => setTimeout(r, 100));
    expect(waited).toBe(true);
    expect(existsSync(t.path)).toBe(true);
    release();
    await Promise.all([clearing, deletion]);
    expect(existsSync(t.path)).toBe(false);
    expect(t.thread(t.id)).toBeUndefined();
  });

  it("clears after 3 days by default, and checks the delay it's given", async () => {
    const t = await project();
    expect(t.backend.getSettings().clearBuildAfterHours).toBe(72);
    for (const bad of [0, 0.5, Number.NaN, "3"]) await expect(t.backend.updateSettings({ clearBuildAfterHours: bad as number })).rejects.toThrow(/at least an hour/);
    t.advance(71 * HOUR);
    await t.backend.buildOutput.sweep();
    expect(built(t.debug)).toHaveLength(4);
    t.advance(2 * HOUR);
    await t.backend.updateSettings({ clearBuildAfterHours: null });
    await t.backend.buildOutput.sweep();
    expect(built(t.debug)).toHaveLength(4);
    await t.backend.updateSettings({ clearBuildAfterHours: 72 });
    await t.backend.buildOutput.sweep();
    expect(built(t.debug)).toEqual([]);
  });
});

describe("which processes use a folder", () => {
  it("reads lsof's output, escaped names included", () => {
    const rows = parseOpenFiles(["p10", "R1", "cnimis", "fcwd", "n/", "p20", "R10", "cclaude", "fcwd", "n/w/a b", "p30", "R1", "cmy\\x20app", "ftxt", "n/w/caf\\xc3\\xa9", "f3", "n*:80", "f4", "n/System/Volumes/Data/w/x"].join("\n"));
    expect(rows).toEqual([
      { pid: 10, ppid: 1, command: "nimis", paths: ["/"] },
      { pid: 20, ppid: 10, command: "claude", paths: ["/w/a b"] },
      { pid: 30, ppid: 1, command: "my app", paths: ["/w/café", "/w/x"] },
    ]);
  });

  it("fails rather than taking every folder to be unused", async () => {
    const fake = (body: string) => {
      const path = write(join(tempDir(), "lsof"), `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    await expect(fileUsers(fake("exit 1"))).rejects.toThrow(/couldn't check/);
    await expect(fileUsers(fake("echo p1; echo n/tmp"))).rejects.toThrow(/couldn't check/);
    await expect(fileUsers(fake(`echo p${process.pid}; echo n/tmp; exec sleep 20`), 200)).rejects.toThrow(/couldn't check/);
  });

  it.runIf(process.platform === "linux")("reads /proc where lsof isn't installed", () => {
    expect(procFileUsers().find((r) => r.pid === process.pid)?.paths).toContain(realpathSync(process.cwd()));
  });

  it("reads working folders, programs, open and mapped files from /proc", () => {
    const proc = tempDir();
    write(join(proc, "42", "stat"), "42 (my (odd) app) S 7 42 42 0");
    write(join(proc, "42", "maps"), "7f00-7f01 r-xp 00000000 08:01 12 /w/target/lib a.so\n7f02-7f03 rw-p 00000000 00:00 0 [heap]\n");
    mkdirSync(join(proc, "42", "fd"));
    symlinkSync("/w", join(proc, "42", "cwd"));
    symlinkSync("/w/target/debug/app (deleted)", join(proc, "42", "exe"));
    symlinkSync("/w/run.log", join(proc, "42", "fd", "3"));
    symlinkSync("socket:[99]", join(proc, "42", "fd", "4"));
    mkdirSync(join(proc, "self"));
    expect(procFileUsers(proc)).toEqual([{ pid: 42, ppid: 7, command: "my (odd) app", paths: ["/w", "/w/target/debug/app", "/w/run.log", "/w/target/lib a.so"] }]);
  });

  it("finds a real process working in a folder", async () => {
    const folder = realpathSync(tempDir());
    const child = spawn("sleep", ["60"], { cwd: folder });
    try {
      await waitFor(() => child.pid !== undefined, "the process");
      expect((await fileUsers()).find((u) => u.paths.includes(folder))).toMatchObject({ command: "sleep", pid: child.pid, ppid: process.pid });
    } finally {
      child.kill();
    }
  });
});
