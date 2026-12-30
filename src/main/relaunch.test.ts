import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { confirmCliRelaunch as nativeConfirmation } from "./confirmCliRelaunch";
import type { RelaunchState } from "@shared/types";
import { commit, makeRepo, sh, tempDir, waitFor, waitForPid } from "../test/helpers";
import { realPath } from "./git";
import { SessionProcesses } from "./sessionProcesses";
import { DEFAULT_SETTINGS } from "./backend";
import { APPLIED_MIGRATIONS_KEY, MIGRATIONS, migrationHash, Store } from "./db";
import { accountEnv } from "./accounts";
import {
  type BuildOptions,
  type BuiltApp,
  buildBranch,
  cleanEnv,
  type CommandRunner,
  type DatabaseState,
  confirmStarted,
  describeCheckout,
  describeWorktree,
  fellBackAt,
  isAlive,
  launchedFor,
  launchedSlot,
  launchWhenExited,
  loginShell,
  migrationWarning,
  packageForRelaunch,
  packagesBuilds,
  readDatabaseState,
  readMigrations,
  readPidFile,
  recordLaunch,
  recordStarted,
  processesUsing,
  relaunchFromCli,
  type LaunchOptions,
  pnpmCommand,
  Relauncher,
  type RelauncherOptions,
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
  commit(source, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n", "Add a lockfile");
  sh(source, "branch", "feature");
  return source;
}

/** Stands in for pnpm (or npm): installing makes node_modules, `run build` writes out/main/index.js. Records each command. */
function fakeNpm(commands: string[], fail?: string): CommandRunner {
  return async (command, cwd, onLine) => {
    commands.push(command);
    onLine(`> ${command}`);
    if (fail && command.includes(fail)) throw new Error(`\`${command}\` failed (exit 1):\nboom`);
    if (command.startsWith("pnpm install") || command.startsWith("npm ci")) mkdirSync(join(cwd, "node_modules"), { recursive: true });
    if (command === "pnpm run build" || command === "npm run build") {
      mkdirSync(join(cwd, "out", "main"), { recursive: true });
      writeFileSync(join(cwd, "out", "main", "index.js"), "");
    }
  };
}

const HASHES = ["h1", "h2", "h3"];
const PNPM_INSTALL = "pnpm install --frozen-lockfile";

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
    expect(existsSync(join(root, "a", "pnpm-lock.yaml"))).toBe(true);
    expect(commands).toEqual([PNPM_INSTALL, "pnpm run build"]);
    expect(steps).toEqual(["Fetching", "Checking out main", "Installing dependencies", "Building", "Checking the database version"]);
  });

  it("runs the login shell's pnpm if it's the pinned version, or else that version through npx", async () => {
    const dir = tempDir();
    const shell = (...output: string[]): CommandRunner => async (command, cwd, onLine) => {
      expect([command, cwd]).toEqual(["pnpm --version", dir]);
      output.forEach(onLine);
    };
    const missing: CommandRunner = async () => {
      throw new Error("`pnpm --version` failed (exit 127):\nsh: pnpm: command not found");
    };
    expect(await pnpmCommand(dir, missing)).toBe("pnpm");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@12.15.0+sha512.abc" }));
    expect(await pnpmCommand(dir, shell("Welcome back", "12.15.0"))).toBe("pnpm");
    expect(await pnpmCommand(dir, shell("9.15.9"))).toBe("npx --yes pnpm@12.15.0");
    expect(await pnpmCommand(dir, missing)).toBe("npx --yes pnpm@12.15.0");
    // Nothing but a plain version goes into the command.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@1.2.3; rm -rf ~" }));
    expect(await pnpmCommand(dir, missing)).toBe("pnpm");
  });

  it.each([true, false])("builds through a login shell that isn't a POSIX one, with pnpm on its PATH: %s", async (hasPnpm) => {
    const source = makeSource();
    commit(source, "package.json", JSON.stringify({ packageManager: "pnpm@12.15.0" }), "Pin pnpm");
    const bin = tempDir();
    const log = join(bin, "log");
    const script = (name: string, text: string) => writeFileSync(join(bin, name), text, { mode: 0o755 });
    // Like fish, it knows words and quotes, but not POSIX functions, `if … then` or `$@`.
    script("shell", `#!${process.execPath}
const [flag, command] = process.argv.slice(2);
const words = command.match(/'[^']*'|[^\\s']+/g);
if (flag !== "-lc" || words.some((w) => w[0] !== "'" && !/^[\\w@./=:-]+$/.test(w))) { console.error("shell: syntax error"); process.exit(127); }
const { status } = require("node:child_process").spawnSync(words[0].replaceAll("'", ""), words.slice(1).map((w) => w.replaceAll("'", "")), { stdio: "inherit" });
process.exit(status ?? 127);
`);
    const tool = (name: string) =>
      script(name, `#!/bin/sh
echo "${name} $*" >> "${log}"
case "$*" in
  *--version) echo 12.15.0 ;;
  *install*) mkdir -p node_modules ;;
  *"run build") mkdir -p out/main && : > out/main/index.js ;;
esac
`);
    tool("npx");
    if (hasPnpm) tool("pnpm");
    vi.stubEnv("SHELL", join(bin, "shell"));
    vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
    try {
      await buildBranch(options(join(tempDir(), "app"), source, { run: (...args) => loginShell(...args) }));
    } finally {
      vi.unstubAllEnvs();
    }
    const pnpm = hasPnpm ? "pnpm" : "npx --yes pnpm@12.15.0";
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      ...(hasPnpm ? ["pnpm --version"] : []),
      `${pnpm} install --frozen-lockfile`,
      `${pnpm} run build`,
    ]);
  });

  it("builds a branch from before pnpm with npm, each starting from no packages in the same slot", async () => {
    const source = makeRepo(join(tempDir(), "source"));
    commit(source, ".gitignore", "node_modules/\nout/\n", "Ignore build output");
    commit(source, "package-lock.json", '{"lockfileVersion":3}\n', "Add a lockfile");
    sh(source, "branch", "before-pnpm");
    // It would still be pnpm if npm's lockfile were left behind.
    commit(source, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n", "Switch to pnpm");
    const root = join(tempDir(), "app");
    const left = join(root, "a", "node_modules", "left");
    const build = async (branch: string) => {
      const commands: string[] = [];
      expect((await buildBranch(options(root, source, { branch }, commands))).dir).toBe(join(root, "a"));
      expect(existsSync(left)).toBe(false);
      writeFileSync(left, "");
      return commands;
    };
    const npm = ["npm ci --no-audit --no-fund", "npm run build"];
    expect(await build("before-pnpm")).toEqual(npm);
    expect(await build("main")).toEqual([PNPM_INSTALL, "pnpm run build"]);
    expect(await build("before-pnpm")).toEqual(npm);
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
    expect(again).toEqual(["pnpm run build"]);
    expect(existsSync(join(root, "a", "stale.txt"))).toBe(false);
    expect(readFileSync(join(root, "a", "README.md"), "utf8")).toBe("hi\n");
    expect(existsSync(join(root, "a", "node_modules"))).toBe(true);

    // The last build's out/ is gone too, so a build that makes nothing doesn't pass for one that did.
    await expect(buildBranch(options(root, source, { run: async () => {} }))).rejects.toThrow("Building main didn't produce out/main/index.js.");

    commit(source, "pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n", "Change the lockfile");
    const changed: string[] = [];
    await buildBranch(options(root, source, {}, changed));
    expect(changed).toEqual([PNPM_INSTALL, "pnpm run build"]);

    commit(source, "pnpm-workspace.yaml", "nodeLinker: hoisted\n", "Change pnpm's settings");
    const settings: string[] = [];
    await buildBranch(options(root, source, {}, settings));
    expect(settings).toEqual([PNPM_INSTALL, "pnpm run build"]);
  });

  it("installs again after an install that failed", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    commit(source, "pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n", "Change the lockfile");
    await expect(buildBranch(options(root, source, { run: fakeNpm([], "pnpm install") }))).rejects.toThrow();
    // Back to the lockfile the last good install was for: the failed one may have left node_modules half replaced.
    sh(source, "revert", "--no-edit", "HEAD");
    const commands: string[] = [];
    await buildBranch(options(root, source, {}, commands));
    expect(commands).toEqual([PNPM_INSTALL, "pnpm run build"]);
  });

  // Electron's fs treats .asar files as folders, which plain Node can't show. CI sets NIMIS_TEST_ELECTRON where it has downloaded Electron, so there it can't be skipped.
  it.skipIf(!process.env.NIMIS_TEST_ELECTRON && !existsSync(join(repoRoot, "node_modules/electron/path.txt")))("replaces packages that include Electron's own when built inside Electron", () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const electron = join(repoRoot, "node_modules/electron");
    const resources = join("node_modules/electron/dist", process.platform === "darwin" ? "Electron.app/Contents/Resources" : "resources");
    // One slot with a build in it, and one whose start was cut off, with no .git.
    sh(tempDir(), "clone", "-q", source, join(root, "a"));
    for (const slot of ["a", "b"]) {
      mkdirSync(join(root, slot, resources), { recursive: true });
      copyFileSync(join(repoRoot, resources, "default_app.asar"), join(root, slot, resources, "default_app.asar"));
    }
    const script = `
      import { mkdirSync, writeFileSync } from "node:fs";
      const { buildBranch } = await import(${JSON.stringify(join(import.meta.dirname, "relaunch.ts"))});
      const run = async (command, cwd) => {
        if (!command.endsWith("run build")) return;
        mkdirSync(cwd + "/out/main", { recursive: true });
        writeFileSync(cwd + "/out/main/index.js", "");
      };
      const o = { root: ${JSON.stringify(root)}, source: ${JSON.stringify(source)}, branch: "main", run, readMigrations: async () => [] };
      for (const running of [undefined, o.root + "/a"]) console.log("built " + (await buildBranch({ ...o, running })).dir);
      console.log("electron " + !!process.versions.electron);`;
    const binary = join(electron, "dist", readFileSync(join(electron, "path.txt"), "utf8").trim());
    const out = execFileSync(binary, ["--import", "tsx", "--input-type=module", "--eval", script], { cwd: repoRoot, encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
    expect(out.trim().split("\n")).toEqual([`built ${join(root, "a")}`, `built ${join(root, "b")}`, "electron true"]);
    for (const slot of ["a", "b"]) expect(existsSync(join(root, slot, "node_modules/electron"))).toBe(false);
  });

  it("waits for a packages folder that's briefly busy, and says what to do about one it can't delete", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    const modules = join(root, "a", "node_modules");
    const left = join(modules, "left");
    await buildBranch(options(root, source));
    // Its files can't be deleted while it's read-only.
    const block = () => {
      rmSync(join(modules, ".nimis-lockfile-hash"), { force: true });
      mkdirSync(left);
      writeFileSync(join(left, "file"), "");
      chmodSync(left, 0o500);
    };
    block();
    // Freed only once the build has got to deleting it.
    await buildBranch(options(root, source, { onStep: (step) => void (step === "Installing dependencies" && setTimeout(() => chmodSync(left, 0o700), 300)) }));
    expect(existsSync(left)).toBe(false);

    block();
    try {
      const failed = buildBranch(options(root, source));
      await expect(failed).rejects.toThrow(`Couldn't delete what an earlier build left in ${modules}. Another program may still be using it.`);
      await expect(failed).rejects.toThrow("delete that folder yourself, then try again.");
    } finally {
      chmodSync(left, 0o700);
    }
    await buildBranch(options(root, source));
    expect(existsSync(left)).toBe(false);
  });

  it("checks out the approved full commit after main advances and rejects absent commits", async () => {
    const source = makeSource();
    const branch = sh(source, "rev-parse", "HEAD").trim();
    commit(source, "later.txt", "new", "Advance main");
    const built = await buildBranch(options(tempDir(), source, { branch }));
    expect(sh(built.dir, "rev-parse", "HEAD").trim()).toBe(branch);
    expect(existsSync(join(built.dir, "later.txt"))).toBe(false);
    await expect(buildBranch(options(tempDir(), source, { branch: "f".repeat(40) }))).rejects.toThrow();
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
      await expect(buildBranch(options(root, source))).rejects.toThrow(`Nimis is already building in ${root} (process ${other.pid})`);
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

  it("leaves no lock behind when it can't be written", () => {
    const root = tempDir();
    // Files can be made but nothing written to them, as on a full disk.
    const command = `import(${JSON.stringify(join(import.meta.dirname, "relaunch.ts"))}).then(m => { try { m.lockRunFolder(${JSON.stringify(root)}); } catch (err) { console.log(err.code); } })`;
    const out = execFileSync("/bin/sh", ["-c", 'ulimit -f 0; "$0" --import tsx --input-type=module --eval "$1"', process.execPath, command], { cwd: repoRoot, encoding: "utf8" });
    expect(out.trim()).toBe("EFBIG");
    expect(existsSync(join(root, "build.lock"))).toBe(false);
  });

  it("fails when the build fails", async () => {
    const source = makeSource();
    await expect(buildBranch(options(tempDir(), source, { run: fakeNpm([], "pnpm run build") }))).rejects.toThrow(/pnpm run build.*failed/);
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

  it("builds a branch as it's committed in a local checkout, keeping the slot's origin on the source", async () => {
    const source = makeSource();
    const root = join(tempDir(), "app");
    await buildBranch(options(root, source));
    // A worktree of a clone, with a commit the source has never seen.
    const clone = join(tempDir(), "clone");
    sh(tempDir(), "clone", "-q", source, clone);
    const worktree = join(tempDir(), "wt");
    sh(clone, "worktree", "add", "-q", "-b", "mine", worktree);
    commit(worktree, "mine.txt", "mine\n", "Add mine.txt");

    const built = await buildBranch(options(root, source, { branch: "mine", from: worktree, running: join(root, "a") }));
    expect(built).toMatchObject({ dir: join(root, "b"), branch: "mine", commit: sh(worktree, "rev-parse", "HEAD"), subject: "Add mine.txt" });
    expect(existsSync(join(root, "b", "mine.txt"))).toBe(true);
    expect(sh(join(root, "b"), "remote", "get-url", "origin")).toBe(source);
    // The source's own branches are as fetched from it.
    expect(sh(join(root, "b"), "branch", "-r")).not.toContain("mine");

    // Into a slot used before, which fetches into the one it has.
    const again = await buildBranch(options(root, source, { branch: "mine", from: worktree, running: join(root, "b") }));
    expect(again).toMatchObject({ dir: join(root, "a"), subject: "Add mine.txt" });
    expect(sh(join(root, "a"), "remote", "get-url", "origin")).toBe(source);

    // A fresh run folder: the slot starts from nothing, not from a clone of the checkout.
    const fresh = join(tempDir(), "app");
    const first = await buildBranch(options(fresh, source, { branch: "mine", from: worktree }));
    expect(first.subject).toBe("Add mine.txt");
    expect(sh(first.dir, "remote", "get-url", "origin")).toBe(source);
    // Nothing of the checkout's remote came along, and nothing was fetched from the source.
    expect(sh(first.dir, "branch", "-r")).toBe("");

    // A slot cut off before it had a remote gets one.
    sh(first.dir, "remote", "remove", "origin");
    const resumed = await buildBranch(options(fresh, source, { branch: "mine", from: worktree }));
    expect(sh(resumed.dir, "remote", "get-url", "origin")).toBe(source);

    await expect(buildBranch(options(root, source, { branch: "nope", from: worktree, running: join(root, "a") }))).rejects.toThrow(`There's no branch nope in ${worktree}.`);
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
    vi.stubEnv("pnpm_config_verify_deps_before_run", "false");
    vi.stubEnv("PNPM_SCRIPT_SRC_DIR", "/checkout");
    vi.stubEnv("PNPM_HOME", "/pnpm");
    const lines: string[] = [];
    try {
      await loginShell('echo "[$ELECTRON_RUN_AS_NODE][$npm_lifecycle_event]"', tempDir(), (l) => lines.push(l));
      const env = cleanEnv();
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect([env.pnpm_config_verify_deps_before_run, env.PNPM_SCRIPT_SRC_DIR, env.PNPM_HOME]).toEqual([undefined, undefined, "/pnpm"]);
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE;
      delete process.env.npm_lifecycle_event;
      vi.unstubAllEnvs();
    }
    expect(lines).toEqual(["[][]"]);
  });

  it("runs without what a thread's session set for itself, but with the user's own settings", () => {
    const session = ["AI_AGENT", "CLAUDECODE", "CLAUDE_EFFORT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_ENTRYPOINT", "CODEX_CI", "CODEX_THREAD_ID", "CODEX_SANDBOX_NETWORK_DISABLED"];
    const own = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK", "CODEX_HOME"];
    for (const key of [...session, ...own]) vi.stubEnv(key, "x");
    try {
      const env = cleanEnv();
      expect(session.filter((key) => key in env)).toEqual([]);
      expect(own.filter((key) => env[key] !== "x")).toEqual([]);
      // A session on an added account runs in that one's folder, which isn't the new Nimis's.
      const account = accountEnv({ provider: "codex", home: "/accounts/work" });
      for (const [key, value] of Object.entries(account)) vi.stubEnv(key, value);
      expect(process.env.CODEX_HOME).toBe("/accounts/work");
      expect(cleanEnv().CODEX_HOME).toBe("x");
      // Set by a session or by the user: only a session's own value goes, and only in one.
      vi.stubEnv("GIT_EDITOR", "true");
      vi.stubEnv("PAGER", "less");
      expect(cleanEnv()).toMatchObject({ PAGER: "less" });
      expect("GIT_EDITOR" in cleanEnv()).toBe(false);
      for (const key of session) vi.stubEnv(key, undefined);
      expect(cleanEnv()).toMatchObject({ GIT_EDITOR: "true", PAGER: "less" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the database check", () => {
  it("warns before switching to a build that treats the general destination as a repository", () => {
    const file = join(tempDir(), "nimis.db");
    const marker = MIGRATIONS.findIndex(m => m.includes("projectless threads and schedules"));
    expect(marker).toBeGreaterThan(0);
    const previous = MIGRATIONS.slice(0, marker);
    const old = new Store(file, previous);
    old.insertProject({ id: "p", name: "repo", path: "/repo", setupScript: "", createdAt: 1 });
    const upgraded = new Store(file);
    expect(upgraded.listProjects().map(p => p.id)).toEqual(["p"]);
    const state = readDatabaseState(file);
    expect(migrationWarning({ branch: "old", migrations: previous.map(migrationHash) }, state)).toMatch(/older/);
    expect(migrationWarning({ branch: "current", migrations: MIGRATIONS.map(migrationHash) }, state)).toBeNull();
  });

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
    expect(migrationWarning({ branch: "old", migrations: ["h1"] }, db)).toMatch(/old is older than Nimis's database \(it knows 1 of its 2 changes\)/);
    expect(migrationWarning({ branch: "other", migrations: ["h1", "x2", "h3"] }, db)).toMatch(/other changes Nimis's database differently .*change 2 isn't the same/);
    // Unknown where nimis kept no record.
    expect(migrationWarning({ branch: "other", migrations: ["x1", "h2"] }, { version: 2, applied: [null, "h2"] })).toBeNull();
    expect(migrationWarning({ branch: "odd", migrations: null }, db)).toMatch(/Couldn't tell whether odd knows every change/);
  });
});

describe("launching", () => {
  it("keeps running slots on Linux until Nimis is installed there", () => {
    const home = tempDir();
    const mac = process.platform === "darwin";
    expect(packagesBuilds(home)).toBe(mac);
    mkdirSync(join(home, ".local/opt/nimis"), { recursive: true });
    expect(packagesBuilds(home)).toBe(mac);
    writeFileSync(join(home, ".local/opt/nimis/nimis-launch"), "");
    expect(packagesBuilds(home)).toBe(mac || process.platform === "linux");
  });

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

  it("starts the build even when a thread's session started the launcher, and is stopped as the old app quits", async () => {
    const { dir, record } = fakeSlot();
    const old = spawn("sleep", ["90"]);
    // What `pnpm run relaunch` does in a thread: it starts the launcher, then waits for the app to quit.
    const ready = join(tempDir(), "ready");
    const command = `import(${JSON.stringify(join(import.meta.dirname, "relaunch.ts"))}).then(async m => {
      await m.launchWhenExited(${JSON.stringify(tempDir())}, ${JSON.stringify(dir)}, ${old.pid});
      (await import("node:fs")).writeFileSync(${JSON.stringify(ready)}, "");
      setTimeout(() => {}, 90_000);
    })`;
    const session = spawn("/bin/sh", ["-c", '"$0" --import tsx --input-type=module --eval "$1"; true', process.execPath, command], { cwd: repoRoot, detached: true, stdio: ["ignore", "ignore", "inherit"] });
    const processes = new SessionProcesses({ load: () => [], save: () => {} });
    try {
      await processes.track(session, "thread", "claude");
      await waitFor(() => existsSync(ready), "the launcher to start", 20_000);
      await processes.stopAll(await processes.snapshot());
      expect(isAlive(session.pid!)).toBe(false);
      expect(existsSync(record)).toBe(false);
    } finally {
      old.kill();
      try {
        process.kill(-session.pid!, "SIGKILL");
      } catch {
        // Stopped above, as it should be.
      }
    }
    await waitFor(() => existsSync(record), "the new app to start");
  }, 60_000);

  it("starts at once without an app to wait for", async () => {
    const { dir, record } = fakeSlot();
    launchWhenExited(tempDir(), dir, null);
    await waitFor(() => existsSync(record), "the new app to start");
  });

  /**
   * A slot whose "Electron" runs `script` (sh) after recording that it started; $$ is its pid. Its
   * build writes the pid file, as nimis's has since relaunching existed, unless `old`.
   */
  function scriptedSlot(script: string, old = false): { dir: string; record: string } {
    const { dir, record } = fakeSlot();
    writeFileSync(join(dir, "node_modules", "electron", "dist", "fake-electron"), `#!/bin/sh\necho "$@" > "${record}"\n${script}\n`);
    mkdirSync(join(dir, "out", "main"), { recursive: true });
    writeFileSync(join(dir, "out", "main", "index.js"), old ? "app.whenReady()" : 'writeFileSync(join(root, "nimis.pid"), JSON.stringify(app))');
    return { dir, record };
  }

  it("leaves a new app that records itself running, and starts nothing else", async () => {
    const root = tempDir();
    const pids = join(tempDir(), "fresh.pid");
    const fresh = scriptedSlot(`echo $$ > "${pids}"; exec sleep 30`);
    const old = fakeSlot();
    launchWhenExited(root, fresh.dir, null, { fallback: old.dir, startTimeoutMs: 2_000 });
    // The new app records itself the way the app does.
    const pid = await waitForPid(pids);
    try {
      writePidFile(root, { pid, dir: fresh.dir });
      // Well past the time it had to start.
      await new Promise((r) => setTimeout(r, 2_500));
      expect(existsSync(old.record)).toBe(false);
      expect(isAlive(pid)).toBe(true);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  it("doesn't fall back from code too old to record itself", async () => {
    const root = tempDir();
    const pids = join(tempDir(), "old.pid");
    const older = scriptedSlot(`echo $$ > "${pids}"; exec sleep 30`, true);
    const old = fakeSlot();
    launchWhenExited(root, older.dir, null, { fallback: old.dir, startTimeoutMs: 600 });
    const pid = await waitForPid(pids);
    try {
      await new Promise((r) => setTimeout(r, 1500));
      expect(isAlive(pid)).toBe(true);
      expect(existsSync(old.record)).toBe(false);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  it("starts the old app again as soon as the new one exits without recording itself", async () => {
    const root = tempDir();
    // Left by the app that's quitting: another pid's record doesn't count.
    writePidFile(root, { pid: process.pid, dir: "/old" });
    // Each says what the launcher told it, which the app reads with launchedFor.
    const env = 'echo "id=$NIMIS_LAUNCH_ID watched=$NIMIS_LAUNCH_WATCHED fellBack=$NIMIS_LAUNCH_FELL_BACK failedUpdate=$NIMIS_LAUNCH_FAILED_UPDATE" >> "$1/launched-with"';
    const broken = scriptedSlot(`${env}; exit 1`);
    const old = scriptedSlot(env);
    // Long enough that only noticing the exit starts it in time. What the launcher told this app isn't passed on.
    process.env.NIMIS_LAUNCH_FELL_BACK = "1";
    process.env.NIMIS_LAUNCH_FAILED_UPDATE = "1";
    process.env.NIMIS_LAUNCH_WATCHED = "1";
    try {
      launchWhenExited(root, broken.dir, null, { fallback: old.dir, startTimeoutMs: 60_000, relaunchId: "r1" });
    } finally {
      delete process.env.NIMIS_LAUNCH_FELL_BACK;
      delete process.env.NIMIS_LAUNCH_FAILED_UPDATE;
      delete process.env.NIMIS_LAUNCH_WATCHED;
    }
    await waitFor(() => existsSync(old.record) && readFileSync(old.record, "utf8").includes("id="), "the old app to start again", 3_000);
    expect(readFileSync(broken.record, "utf8")).toBe(`${broken.dir}\nid=r1 watched=1 fellBack= failedUpdate=\n`);
    expect(readFileSync(old.record, "utf8")).toBe(`${old.dir}\nid=r1 watched= fellBack=1 failedUpdate=1\n`);
    expect(launchedFor({ NIMIS_LAUNCH_ID: "r1", NIMIS_LAUNCH_FELL_BACK: "1" })).toEqual({ id: "r1", fellBack: true });
    expect(launchedFor({ NIMIS_LAUNCH_ID: "r1", NIMIS_LAUNCH_WATCHED: "1" })).toEqual({ id: "r1", fellBack: false });
    expect(launchedFor({})).toBeNull();
    expect(readFileSync(join(root, "launch.log"), "utf8")).toContain(`${broken.dir} didn't start`);
  });

  it("doesn't call it a failed update when the same version had to be started twice", async () => {
    const root = tempDir();
    const slot = scriptedSlot('echo "fellBack=$NIMIS_LAUNCH_FELL_BACK failedUpdate=$NIMIS_LAUNCH_FAILED_UPDATE" >> "$1/launched-with"; exit 1');
    launchWhenExited(root, slot.dir, null, { fallback: slot.dir, startTimeoutMs: 60_000 });
    await waitFor(() => existsSync(slot.record) && readFileSync(slot.record, "utf8").includes("fellBack=1"), "the app to start again", 3_000);
    expect(readFileSync(slot.record, "utf8")).toContain("fellBack=1 failedUpdate=\n");
  });

  it("stops a new app that hangs without recording itself, even one that ignores SIGTERM, then starts the old one", async () => {
    const root = tempDir();
    writePidFile(root, { pid: process.pid, dir: "/old" });
    const pids = join(tempDir(), "hung.pid");
    const hung = scriptedSlot(`echo $$ > "${pids}"; trap '' TERM; while :; do sleep 0.1; done`);
    const old = fakeSlot();
    launchWhenExited(root, hung.dir, null, { fallback: old.dir, startTimeoutMs: 600, killGraceMs: 600 });
    const pid = await waitForPid(pids);
    try {
      await waitFor(() => existsSync(old.record), "the old app to start again");
      await waitFor(() => !isAlive(pid), "the hung app to be stopped");
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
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

  it("goes on starting when it can't record that, unless a launcher waits for the record", () => {
    const root = tempDir();
    const app = { pid: process.pid, dir: "/app" };
    expect(recordStarted(root, app, true)).toBe(true);
    expect(readPidFile(root)).toEqual(app);
    // Nothing can be written there, as on a full disk.
    const blocked = join(tempDir(), "app");
    writeFileSync(blocked, "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(recordStarted(blocked, app, false)).toBe(true);
      expect(recordStarted(blocked, app, true)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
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

it("gets a packaged app's branch and origin without a checkout or launch record", async () => {
  const root = tempDir();
  const dir = join(root, "nimis.app/Contents/Resources/app");
  mkdirSync(dir, { recursive: true });
  const build = { source: "https://example.com/nimis.git", commit: "abcd123", branch: "feature" };
  writeFileSync(join(dir, "build.json"), JSON.stringify(build));
  expect(await describeCheckout(root, dir)).toEqual(build);
});

it("notes that an installed Mac app started in what updates left, and nowhere else", () => {
  const root = tempDir();
  const names = ["Nimis.app", ".nimis-Ab12Cd", ".nimis-update.lock", "Other.app"];
  for (const name of names) mkdirSync(join(root, name));
  confirmStarted(join(root, "Nimis.app"));
  expect(names.map((name) => existsSync(join(root, name, "started")))).toEqual([false, true, false, false]);
  // Starting matters more than this does.
  expect(() => confirmStarted(join(root, "missing", "Nimis.app"))).not.toThrow();
});

it("notes that an installed Linux app started in what an update left", () => {
  const root = tempDir();
  for (const name of ["app", ".stage-1", ".stage-2"]) mkdirSync(join(root, name));
  confirmStarted(join(root, "app"));
  expect(["app", ".stage-1", ".stage-2"].map((name) => existsSync(join(root, name, "started")))).toEqual([false, true, true]);
});

it.runIf(process.platform === "linux")("gets the installed Linux app's branch and origin beside its AppImage", async () => {
  const dir = tempDir();
  const build = { source: "https://example.com/nimis.git", commit: "abcd123", branch: "feature" };
  writeFileSync(join(dir, "build.json"), JSON.stringify(build));
  expect(await describeCheckout(dir, dir)).toBeNull();
  writeFileSync(join(dir, "Nimis.AppImage"), "");
  expect(await describeCheckout(dir, dir)).toEqual(build);
});

const confirmCliRelaunch = vi.fn<(message: string) => Promise<boolean>>();

describe("relaunching from the command line", () => {
  function cli(overrides: Partial<Parameters<typeof relaunchFromCli>[0]> = {}) {
    vi.mocked(confirmCliRelaunch).mockReset().mockResolvedValue(true);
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
      confirmInTest: confirmCliRelaunch,
      verify: async () => {},
      build: async (o: BuildOptions) => ({ ...built, branch: o.branch }),
      launch: (_root: string, dir: string, pid: number | null) => launches.push({ dir, pid }),
      processesUsing: async () => [] as number[],
      ...overrides,
    };
    return { root, options, log, launches, run: () => relaunchFromCli(options) };
  }

  it("blocks native effects even if setup already imported the real modules or an adapter is missing", async () => {
    const t = cli();
    for (const missing of ["confirmInTest", "build", "launch", "processesUsing"]) {
      await expect(relaunchFromCli({ ...t.options, [missing]: undefined })).rejects.toThrow(/require isolated/);
    }
    expect(confirmCliRelaunch).not.toHaveBeenCalled();
    expect(t.launches).toEqual([]);
    await expect(buildBranch({ root: t.root, source: t.root, branch: "main" })).rejects.toThrow(/disabled in tests/);
    expect(() => launchWhenExited(t.root, t.root, null, { commit: "fake" })).toThrow(/disabled in tests/);
    expect(await nativeConfirmation("isolated test")).toBe(false);
  });

  it("fails closed when the native prompt is cancelled, unavailable or unexpected", async () => {
    const { confirmCliRelaunch: prompt } = await vi.importActual<typeof import("./confirmCliRelaunch")>("./confirmCliRelaunch");
    const run = vi.fn().mockRejectedValueOnce(new Error("cancel")).mockResolvedValueOnce({ stdout: "yes" }).mockResolvedValueOnce({ stdout: "Relaunch\n" });
    for (const result of [false, false, true]) expect(await prompt("details", "darwin", run)).toBe(result);
    expect(run).toHaveBeenCalledWith("/usr/bin/osascript", ["-e", expect.stringContaining('default button "Cancel"'), "details"]);
    expect(await prompt("details", "linux", vi.fn().mockRejectedValue(new Error("missing")))).toBe(false);
    expect(await prompt("details", "win32", run)).toBe(false);
  });

  it("rechecks the approved build before handing over", async () => {
    const t = cli({ verify: async () => {
      expect(confirmCliRelaunch).toHaveBeenCalledOnce();
      throw new Error("changed build");
    } });
    await expect(t.run()).rejects.toThrow(/changed build/);
    expect(t.launches).toEqual([]);
    expect(launchedSlot(t.root)).toBeNull();
  });

  it.each(["assistant", "approve"])("skips confirmation with %s", async policy => {
    const t = cli();
    new Store(t.options.database).setSetting("relaunchPolicy", policy);
    await t.run();
    expect(confirmCliRelaunch).not.toHaveBeenCalled();
    expect(t.launches).toHaveLength(1);
  });

  it("logs an automatic mismatch without force and rechecks approval before handoff", async () => {
    const t = cli({ build: async () => ({ dir: "/slot", branch: "main", commit: "c0ffee1234", subject: "Update", migrations: [] }) });
    const store = new Store(t.options.database);
    store.setSetting("relaunchPolicy", "approve");
    await t.run();
    expect(t.log.join(" ")).toMatch(/older than Nimis/);
    expect(t.launches).toHaveLength(1);
    t.options.verify = async () => { store.setSetting("relaunchPolicy", "ask"); };
    await expect(t.run()).rejects.toThrow(/policy changed/);
    expect(t.launches).toHaveLength(1);
    expect(confirmCliRelaunch).not.toHaveBeenCalled();
  });

  it.each(["ask", "never"])("enforces %s on main even with --force", async policy => {
    const t = cli({ force: true });
    vi.mocked(confirmCliRelaunch).mockResolvedValue(false);
    const store = new Store(t.options.database);
    store.setSetting("relaunchPolicy", policy);
    await expect(t.run()).rejects.toThrow(policy === "never" ? /disabled/ : /confirmed/);
    expect(vi.mocked(confirmCliRelaunch).mock.calls).toEqual(policy === "never" ? [] : [[expect.stringMatching(/c0ffee1234.*main/s)]]);
    expect(t.launches).toEqual([]);
    expect(launchedSlot(t.root)).toBeNull();
  });

  it("mentions the signing identity only for a build it will sign", async () => {
    for (const [macSeal, signs] of [["a".repeat(40) + ":" + "b".repeat(40), true], ["sha256:" + "a".repeat(64), false]] as const) {
      const t = cli();
      const { build } = t.options;
      t.options.build = async (o) => ({ ...(await build(o)), macSeal });
      await t.run();
      expect(vi.mocked(confirmCliRelaunch).mock.calls[0][0].includes("signs the build")).toBe(signs);
      expect(t.launches).toHaveLength(1);
    }
  });

  it("asks on an existing profile with no preference and rechecks it before launch", async () => {
    const t = cli();
    const store = new Store(t.options.database);
    vi.mocked(confirmCliRelaunch).mockImplementation(async () => {
      store.setSetting("relaunchPolicy", "never");
      return true;
    });
    await expect(t.run()).rejects.toThrow(/disabled/);
    expect(t.launches).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("recognizes the recorded app's utility child holding the database", async () => {
    const app = spawn("sh", ["-c", 'node -e "setInterval(() => {}, 1000)" -- --type=utility & echo $!; wait']);
    const child = await new Promise<number>(resolve => app.stdout.once("data", data => resolve(Number(data))));
    try {
      const t = cli({ processesUsing: async () => [child] });
      writePidFile(t.root, { pid: app.pid!, dir: "/running" });
      await t.run();
      expect(t.launches).toEqual([{ dir: "/slot", pid: app.pid }]);
    } finally {
      if (isAlive(child)) process.kill(child, "SIGTERM");
      app.kill();
    }
  });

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
    expect(t.log.at(-1)).toBe("Nimis quit; the new build is starting.");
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
    await expect(t.run()).rejects.toThrow(/Process 4242 has Nimis's database open but can't be asked to quit/);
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
      await expect(t.run()).rejects.toThrow(/Couldn't check whether Nimis is running \(lsof didn't work\), so nothing was built/);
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
    await expect(t.run()).rejects.toThrow(/older than Nimis's database[\s\S]*--force/);
    expect(t.launches).toEqual([]);
    const forced = cli({ build: old, force: true });
    await forced.run();
    expect(forced.launches).toHaveLength(1);
  });
});

describe("finding the code in a checkout", () => {
  /** A clean nimis-like checkout on branch `mine`. */
  function checkout(): string {
    const repo = makeRepo(join(tempDir(), "nimis"));
    commit(repo, "package.json", '{"name":"nimis"}\n', "Add package.json");
    sh(repo, "checkout", "-q", "-b", "mine");
    return repo;
  }

  it("takes the branch checked out and its commit, from anywhere inside", async () => {
    const repo = checkout();
    mkdirSync(join(repo, "src"));
    expect(await describeWorktree(join(repo, "src"))).toEqual({ dir: realPath(repo), branch: "mine", commit: sh(repo, "rev-parse", "HEAD") });
  });

  it("refuses uncommitted changes, no branch, other repositories and missing folders", async () => {
    const repo = checkout();
    writeFileSync(join(repo, "new.txt"), "new\n");
    await expect(describeWorktree(repo)).rejects.toThrow(/has uncommitted changes, which the build wouldn't include. Commit them to mine first/);
    // Whatever the user's git config hides from git status.
    sh(repo, "config", "status.showUntrackedFiles", "no");
    await expect(describeWorktree(repo)).rejects.toThrow(/has uncommitted changes/);
    rmSync(join(repo, "new.txt"));
    sh(repo, "checkout", "-q", "--detach");
    await expect(describeWorktree(repo)).rejects.toThrow(/has no branch checked out/);
    const other = makeRepo(join(tempDir(), "other"));
    await expect(describeWorktree(other)).rejects.toThrow(/isn't a checkout of Nimis/);
    await expect(describeWorktree(tempDir())).rejects.toThrow(/isn't a git checkout/);
    await expect(describeWorktree(join(tempDir(), "gone"))).rejects.toThrow(/There's no folder/);
  });
});

describe("the app's relauncher", () => {
  function relauncher(build: (o: BuildOptions) => Promise<BuiltApp>, database: DatabaseState = { version: 3, applied: HASHES }, overrides: Partial<RelauncherOptions> = {}) {
    // The app runs from a clone, with an origin to build from.
    const origin = makeSource();
    const source = join(tempDir(), "running");
    sh(tempDir(), "clone", "-q", origin, source);
    const root = tempDir();
    const states: RelaunchState[] = [];
    const launched: { dir: string; pid: number | null; fallback?: string | null; relaunchId?: string }[] = [];
    let quits = 0;
    let launch = (_root: string, dir: string, pid: number | null, o: LaunchOptions) =>
      void launched.push({ dir, pid, fallback: o.fallback, ...(o.relaunchId ? { relaunchId: o.relaunchId } : {}) });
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
      ...overrides,
    });
    return { r, root, origin, source, states, launched, quits: () => quits, failLaunch: () => (launch = () => { throw new Error("no Electron"); }) };
  }
  const built = (o: BuildOptions, migrations: string[] | null = HASHES): BuiltApp => ({ dir: "/slot", branch: o.branch, commit: "c0ffee1234", subject: "Do the thing", migrations });
  const ready = (t: { states: RelaunchState[] }) => waitFor(() => t.states.at(-1)?.status === "ready", "the build");

  it("describes what's running", async () => {
    const t = relauncher(async (o) => built(o));
    expect(await t.r.info()).toEqual({ running: { branch: "main", commit: sh(t.source, "rev-parse", "HEAD") }, state: { status: "idle" } });
  });

  it("says when the app is running because an update failed, whoever asked for it", async () => {
    expect(fellBackAt({ NIMIS_LAUNCH_FAILED_UPDATE: "1" }, 5)).toBe(5);
    // Starting the same version again isn't an update.
    for (const env of [{}, { NIMIS_LAUNCH_FELL_BACK: "1" }, { NIMIS_LAUNCH_WATCHED: "1" }]) expect(fellBackAt(env)).toBeNull();
    expect(await relauncher(async (o) => built(o), undefined, { fellBackAt: 5 }).r.info()).toMatchObject({ state: { status: "idle" }, fellBackAt: 5 });
    expect(await relauncher(async (o) => built(o), undefined, { fellBackAt: null }).r.info()).not.toHaveProperty("fellBackAt");
  });

  it("isn't available for an app not run from a git checkout", async () => {
    const r = new Relauncher({ root: tempDir(), running: tempDir(), build: async () => { throw new Error("Unexpected build"); }, database: () => ({ version: 0, applied: [] }), emit: () => {}, quit: () => {} });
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
    expect(t.launched).toEqual([{ dir: "/slot", pid: process.pid, fallback: t.source }]);
    expect(t.quits()).toBe(1);
    expect(t.states.at(-1)).toEqual({ status: "relaunching", branch: "main" });
    expect(launchedSlot(t.root)).toEqual({ dir: "/slot", branch: "main", commit: "c0ffee1234" });
    await expect(t.r.relaunch(null)).rejects.toThrow("There's no build ready to relaunch into.");
    await expect(t.r.build("main")).rejects.toThrow("Nimis is relaunching.");
    expect(t.launched).toHaveLength(1);
  });

  it("waits for the app's process, not the backend's, when told which it is", async () => {
    // The backend runs in a process of its own; the main process holds the single-instance lock.
    const t = relauncher(async (o) => built(o), undefined, { appPid: 4242 });
    await t.r.build("main");
    await ready(t);
    await t.r.relaunch(null);
    expect(t.launched).toMatchObject([{ dir: "/slot", pid: 4242 }]);
  });

  it("won't relaunch into a slot that was built over since", async () => {
    const t = relauncher(async (o) => ({ ...built(o), commit: "changed" }));
    await t.r.build("main");
    await ready(t);
    await expect(t.r.relaunch(null)).rejects.toThrow(/has changed since it finished/);
    expect(t.launched).toEqual([]);
    expect(t.quits()).toBe(0);
  });

  it("still quits into the build when the launch can't be recorded, as its launcher is waiting", async () => {
    const t = relauncher(async (o) => built(o));
    await t.r.build("main");
    await ready(t);
    mkdirSync(join(t.root, "launched.json"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await t.r.relaunch(null);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
    expect(t.launched).toHaveLength(1);
    expect(t.quits()).toBe(1);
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

  it("waits for staging, restores ready on rejection and allows retry", async () => {
    let attempts = 0;
    const t = relauncher(async o => built(o), undefined, {
      launch: async (_root, _dir, _pid, options) => {
        expect(options.commit).toBe("c0ffee1234");
        if (++attempts === 1) throw Error("signature rejected");
      },
    });
    await t.r.build("main");
    await ready(t);
    await expect(t.r.relaunch(null)).rejects.toThrow("signature rejected");
    expect(t.states.at(-1)?.status).toBe("ready");
    expect(t.quits()).toBe(0);
    expect(launchedSlot(t.root)).toBeNull();
    await t.r.relaunch(null);
    expect(t.quits()).toBe(1);
  });

  it("needs confirming to relaunch into code that doesn't match the database", async () => {
    const t = relauncher(async (o) => built(o, HASHES.slice(0, 1)));
    await t.r.build("old");
    await ready(t);
    expect(t.states.at(-1)).toMatchObject({ warning: expect.stringMatching(/older than Nimis's database/) });
    await expect(t.r.relaunch(null)).rejects.toThrow(/older than Nimis's database/);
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
    await expect(t.r.relaunch(null)).rejects.toThrow(/older than Nimis's database/);
    expect(t.states.at(-1)).toMatchObject({ status: "ready", warning: expect.stringMatching(/older than/) });
    expect(t.launched).toEqual([]);
  });

  it("reports a failed build, and has nothing to relaunch into", async () => {
    const t = relauncher(async () => {
      throw new Error("`pnpm run build` failed (exit 2):\nnope");
    });
    await t.r.build("broken");
    await waitFor(() => t.states.at(-1)?.status === "failed", "the build to fail");
    expect(t.states.at(-1)).toEqual({ status: "failed", branch: "broken", error: "`pnpm run build` failed (exit 2):\nnope" });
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
    await expect(t.r.build("main")).rejects.toThrow("Nimis is already building slow.");
    await expect(t.r.relaunch(null)).rejects.toThrow("There's no build ready to relaunch into.");
    await expect(t.r.build("  ")).rejects.toThrow("Enter a branch to build.");
    finish({ dir: "/slow", branch: "slow", commit: "5101", subject: "Slow", migrations: HASHES });
    await ready(t);
    await t.r.relaunch(null);
    expect(t.launched).toEqual([{ dir: "/slow", pid: process.pid, fallback: t.source }]);
  });

  it("prepares the code it runs now without building, and relaunches into it with itself to fall back on", async () => {
    let builds = 0;
    const t = relauncher(async (o) => (builds++, built(o)));
    const prepared = await t.r.prepare({ kind: "current" });
    expect(builds).toBe(0);
    expect(prepared).toEqual({
      label: `the code it runs now (main at ${sh(t.source, "rev-parse", "HEAD").slice(0, 7)})`,
      built: null,
      warning: null,
      migrates: 0,
      log: join(t.root, "launch.log"),
    });
    await t.r.relaunchInto(prepared, "r1");
    // The relaunch's id goes to whichever app starts.
    expect(t.launched).toEqual([{ dir: t.source, pid: process.pid, fallback: t.source, relaunchId: "r1" }]);
    expect(t.quits()).toBe(1);
    // Nothing new was launched from the slots.
    expect(launchedSlot(t.root)).toBeNull();
    await expect(t.r.relaunchInto(prepared, "r1")).rejects.toThrow("Nimis is already relaunching.");
  });

  it("won't restart an app run from a dev server, nor fall back to one", async () => {
    const t = relauncher(async (o) => built(o), undefined, { cannotRestart: "Nimis is running from `pnpm run dev`." });
    await expect(t.r.prepare({ kind: "current" })).rejects.toThrow("Nimis is running from `pnpm run dev`.");
    const prepared = await t.r.prepare({ kind: "branch", branch: "main" });
    await t.r.relaunchInto(prepared, "r1");
    expect(t.launched).toEqual([{ dir: "/slot", pid: process.pid, fallback: null, relaunchId: "r1" }]);
  });

  it("prepares a branch by building it as Settings does, and waits for the build", async () => {
    const t = relauncher(async (o) => built(o));
    const prepared = await t.r.prepare({ kind: "branch", branch: "feature" });
    expect(prepared).toMatchObject({ built: { dir: "/slot" }, label: "feature at c0ffee1 (Do the thing)", warning: null, migrates: 0 });
    // A build that knows changes the database hasn't had yet makes them as it starts.
    const newer = relauncher(async (o) => built(o, [...HASHES, "h4", "h5"]));
    expect((await newer.r.prepare({ kind: "branch", branch: "feature" })).migrates).toBe(2);
    expect(t.states.at(-1)).toMatchObject({ status: "ready", branch: "feature" });
    await t.r.relaunchInto(prepared, "r1");
    expect(launchedSlot(t.root)).toEqual({ dir: "/slot", branch: "feature", commit: "c0ffee1234" });
  });

  it("uses staging mode before approval and requires a complete package seal", async () => {
    const seal = process.platform === "linux" ? "sha256:" + "a".repeat(64) : "a".repeat(40) + ":" + "b".repeat(40);
    const stage = (output: string) => packageForRelaunch("feature", "/slot", async (command, dir, line) => {
      expect(command).toMatch(process.platform === "linux" ? /package-linux\.mjs' --stage 'feature'$/ : /package-mac\.mjs' --stage 'feature'$/);
      expect(dir).toBe("/slot");
      line(output);
    }, () => {});
    await expect(stage("nimis-seal=" + seal)).resolves.toBe(seal);
    for (const output of ["", "nimis-seal=" + seal.slice(1)])
      await expect(stage(output)).rejects.toThrow(process.platform === "darwin" ? "Missing macOS package signature" : "Missing the package's checksum");
  });

  it("requires Settings approval for the exact ready macOS package even for a rebuild of the same commit", async () => {
    let version = 0;
    const t = relauncher(async o => ({ ...built(o), macSeal: String(++version) }));
    await t.r.build("main");
    await ready(t);
    expect((await t.r.info())?.state).toMatchObject({ macSeal: "1" });
    await t.r.prepare({ kind: "branch", branch: "main" });
    await expect(t.r.relaunch(null, "1")).rejects.toThrow("The build changed");
    await expect(t.r.relaunch(null)).rejects.toThrow("The build changed");
    expect(t.quits()).toBe(0);
    await t.r.relaunch(null, "2");
    expect(t.quits()).toBe(1);
  });

  it("hands the approved macOS package seal to the installer and stays running on rejection", async () => {
    const macSeal = "a".repeat(40) + ":" + "b".repeat(40);
    let received: LaunchOptions | undefined;
    const t = relauncher(async o => ({ ...built(o), macSeal }), undefined, {
      launch: (_root, _dir, _pid, options) => {
        received = options;
        throw Error("Signing failed");
      },
    });
    const prepared = await t.r.prepare({ kind: "branch", branch: "main" });
    expect(received).toBeUndefined();
    await expect(t.r.relaunchInto(prepared, "r1")).rejects.toThrow("Signing failed");
    expect(received).toMatchObject({ macSeal, commit: "c0ffee1234" });
    expect(t.quits()).toBe(0);
    expect(launchedSlot(t.root)).toBeNull();
  });

  it("prepares a checkout's branch by building it from that checkout", async () => {
    let options: BuildOptions | undefined;
    let commitThere = "c0ffee1234";
    const t = relauncher(async (o) => ((options = o), built(o)), undefined, { describeWorktree: async (path) => ({ dir: path, branch: "mine", commit: commitThere }) });
    const prepared = await t.r.prepare({ kind: "worktree", path: "/wt" });
    expect(options).toMatchObject({ source: t.origin, branch: "mine", from: "/wt" });
    expect(prepared.label).toBe("mine at c0ffee1 (Do the thing), from /wt");
    // A checkout that moved on while it built isn't what was asked for.
    commitThere = "newer";
    await expect(t.r.prepare({ kind: "worktree", path: "/wt" })).rejects.toThrow("/wt moved on to another commit while it was being built.");
  });

  it("reports a failed build to whoever prepared it, and to Settings", async () => {
    const t = relauncher(async () => {
      throw new Error("`pnpm run build` failed");
    });
    await expect(t.r.prepare({ kind: "branch", branch: "broken" })).rejects.toThrow("`pnpm run build` failed");
    expect(t.states.at(-1)).toEqual({ status: "failed", branch: "broken", error: "`pnpm run build` failed" });
    expect(t.launched).toEqual([]);
  });

  it("won't relaunch into a prepared build while another is being built", async () => {
    let release = () => {};
    const t = relauncher(async (o) => {
      if (o.branch === "other") await new Promise<void>((r) => (release = r));
      return built(o);
    });
    const prepared = await t.r.prepare({ kind: "branch", branch: "main" });
    await t.r.build("other");
    await expect(t.r.relaunchInto(prepared, "r1")).rejects.toThrow("Nimis is building other. Try again once that's done.");
    expect(t.launched).toEqual([]);
    release();
  });

  it("checks authorization after asynchronous verification and before launching", async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const t = relauncher(async options => built(options), undefined, { verify: () => gate });
    const prepared = await t.r.prepare({ kind: "branch", branch: "main" });
    let revoked = false;
    const call = t.r.relaunchInto(prepared, "r1", () => { if (revoked) throw new Error("revoked"); });
    revoked = true;
    finish();
    await expect(call).rejects.toThrow(/revoked/);
    expect(t.launched).toEqual([]);
    expect(t.quits()).toBe(0);
  });

  it("relaunches a prepared build only with the warning the user agreed to", async () => {
    let database: DatabaseState = { version: 2, applied: HASHES.slice(0, 2) };
    const t = relauncher(async (o) => built(o), undefined, { database: () => database });
    const prepared = await t.r.prepare({ kind: "branch", branch: "main" });
    expect(prepared.warning).toBeNull();
    database = { version: 4, applied: [...HASHES, "h4"] };
    await expect(t.r.relaunchInto(prepared, "r1")).rejects.toThrow(/main is older than Nimis's database/);
    expect(t.launched).toEqual([]);
    const again = await t.r.prepare({ kind: "branch", branch: "main" });
    await t.r.relaunchInto(again, "r2");
    expect(t.quits()).toBe(1);
  });
});

it("keeps the applied-migrations record out of the user's settings", () => {
  const store = new Store(join(tempDir(), "nimis.db"));
  expect(store.getValue(APPLIED_MIGRATIONS_KEY)).toHaveLength(MIGRATIONS.length);
  expect(store.getSettings(DEFAULT_SETTINGS)).not.toHaveProperty(APPLIED_MIGRATIONS_KEY);
});
