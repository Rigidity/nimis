import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Project } from "@shared/types";
import { commit, isAlive, makeProject, makeRepo, sh, tempDir, waitFor, waitForPid } from "../test/helpers";
import { githubRemotes } from "../test/githubRemotes";
import { DEFAULT_SETTINGS } from "./backend";
import { githubRepoArg, ProjectClones, type CloneOptions } from "./projectClone";

function fixture(options: CloneOptions = {}) {
  const dir = tempDir();
  const root = join(dir, "repos");
  const github = githubRemotes(dir);
  const projects: Project[] = [];
  const add = vi.fn(async (path: string) => {
    const project = projects.find((p) => p.path === path) ?? { id: String(projects.length + 1), name: path.split("/").at(-1)!, path } as Project;
    if (!projects.includes(project)) projects.push(project);
    return project;
  });
  const clones = new ProjectClones({ root: () => root, projects: () => projects, add }, { ...options, env: { ...github.env, ...options.env } });
  const partials = () => existsSync(root) ? readdirSync(root).filter((name) => name.startsWith(".nimis-clone-")) : [];
  return { dir, root, github, projects, add, clones, partials };
}

/** Makes the sending side of a clone write its pid and hang. */
function hangingUpload(dir: string) {
  const pid = join(dir, "pid");
  const script = join(dir, "hang.sh");
  writeFileSync(script, `#!/bin/sh\necho $$ > "${pid}"\nexec sleep 60\n`);
  chmodSync(script, 0o755);
  // Git passes only config files on to the sending side.
  const config = join(dir, "hang.gitconfig");
  writeFileSync(config, `[uploadpack]
	packObjectsHook = ${script}
`);
  return { pid, env: { GIT_CONFIG_GLOBAL: config } };
}

it("takes only owner/repo and github.com repository URLs", () => {
  for (const input of ["acme/app", " acme/app ", "https://github.com/acme/app", "https://github.com/acme/app.git", "https://GitHub.com/acme/app/", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app"])
    expect(githubRepoArg(input), input).toBe("acme/app");
  expect(githubRepoArg("acme/.github")).toBe("acme/.github");
  expect(githubRepoArg("acme_corp/a.b-c_d")).toBe("acme_corp/a.b-c_d");
  for (const input of ["", "app", "acme/", "/app", "acme/..", "acme/.", "acme/...", "../app", "acme/.git", "acme/..git", "acme/../../x", "acme/app/tree/main", "-u/app", "--upload-pack=x/app",
    "acme/app x", "acme/app\nx", "acme/a\0b", "acme\\app", "~/app", "/tmp/app", "file:///tmp/app", "ext::sh -c x/y", "http://github.com/acme/app", "https://user:pw@github.com/acme/app",
    "https://github.com.evil.test/acme/app", "https://evil.test/acme/app", "https://github.com:444/acme/app", "https://github.com/acme/app?x=1", "https://github.com/acme/app#x", "https://github.com/acme/%2e%2e", "git@evil.test:acme/app", "a".repeat(40) + "/app", "acme/" + "a".repeat(101)])
    expect(() => githubRepoArg(input), input).toThrow(/owner\/repo/);
});

it("clones once into owner/repo, with the GitHub URL as origin, and returns that project from then on", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const [one, two] = await Promise.all([t.clones.request("acme/app", "a"), t.clones.request("Acme/App", "b")]);
  expect(one).toMatchObject({ name: "app", path: join(t.root, "acme/app") });
  expect(two).toBe(one);
  expect(t.add).toHaveBeenCalledOnce();
  expect(sh(one!.path, "remote", "get-url", "origin")).toBe("https://github.com/acme/app.git");
  expect(readFileSync(join(one!.path, ".git/config"), "utf8")).not.toMatch(/credential|hooksPath/);
  expect(t.partials()).toEqual([]);
  // Even once GitHub can't be reached.
  t.github.remove("acme/app");
  expect(await t.clones.request("ACME/app", "a")).toBe(one);
  expect(t.add).toHaveBeenCalledOnce();
});

it("finds a registered project by its repository or its origin, wherever it is", async () => {
  const t = fixture();
  const fork = makeRepo(join(t.dir, "elsewhere"));
  sh(fork, "remote", "add", "origin", "git@github.com:me/app.git");
  sh(fork, "remote", "add", "upstream", "https://github.com/acme/app");
  const project = await t.add(fork);
  expect(await t.clones.request("me/app", "a")).toBe(project);
  expect(await t.clones.request("acme/app", "a")).toBe(project);
  expect(existsSync(t.root)).toBe(false);
});

it("adopts an earlier clone of the repository, and never touches anything else in the way", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const folder = join(t.root, "acme/app");
  // Files, another repository, a folder inside one, and a file.
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "notes.txt"), "mine");
  await expect(t.clones.request("acme/app", "a")).rejects.toThrow(/already exists and isn't a clone of acme\/app/);
  sh(t.root, "init", "-q");
  sh(t.root, "remote", "add", "origin", "https://github.com/acme/app.git");
  await expect(t.clones.request("acme/app", "a")).rejects.toThrow(/isn't a clone of/);
  sh(folder, "init", "-q");
  sh(folder, "remote", "add", "origin", "https://github.com/acme/other.git");
  await expect(t.clones.request("acme/app", "a")).rejects.toThrow(/isn't a clone of/);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("mine");
  mkdirSync(join(t.root, "acme"), { recursive: true });
  writeFileSync(join(t.root, "acme/file"), "mine");
  await expect(t.clones.request("acme/file", "a")).rejects.toThrow(/can't be used/);
  expect(t.add).not.toHaveBeenCalled();
  // The same folder once it's the repository's: adopted as it is.
  sh(folder, "remote", "set-url", "origin", "https://github.com/Acme/App");
  expect(await t.clones.request("acme/app", "a")).toMatchObject({ path: folder });
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("mine");
  // An empty folder is replaced.
  t.github.create("acme/empty");
  mkdirSync(join(t.root, "acme/empty"));
  expect(existsSync(join((await t.clones.request("acme/empty", "a"))!.path, "README.md"))).toBe(true);
});

it("never overwrites what appears in the folder while cloning, or a link there", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const folder = join(t.root, "acme/app");
  const outside = join(t.dir, "outside");
  mkdirSync(outside);
  mkdirSync(join(t.root, "acme"), { recursive: true });
  symlinkSync(outside, folder);
  await expect(t.clones.request("acme/app", "a")).rejects.toThrow();
  expect(readdirSync(outside)).toEqual([]);
  expect(t.partials()).toEqual([]);
  expect(t.add).not.toHaveBeenCalled();
});

it("runs nothing from the repository: no hooks, submodules or setup", async () => {
  const t = fixture();
  const source = t.github.create("acme/app");
  t.github.create("acme/sub");
  const ran = join(t.dir, "ran");
  mkdirSync(join(source, ".githooks"));
  commit(source, ".githooks/post-checkout", `#!/bin/sh\ntouch "${ran}"\n`);
  chmodSync(join(source, ".githooks/post-checkout"), 0o755);
  commit(source, ".gitmodules", `[submodule "sub"]\n\tpath = sub\n\turl = https://github.com/acme/sub.git\n`);
  sh(source, "add", "-A");
  sh(source, "update-index", "--add", "--cacheinfo", "160000", sh(join(t.dir, "github/acme/sub.git"), "rev-parse", "HEAD"), "sub");
  sh(source, "commit", "-qm", "Submodule");
  // A user whose own settings would run the repository's hooks and fetch submodules.
  const config = join(t.dir, "gitconfig");
  writeFileSync(config, "[core]\n\thooksPath = .githooks\n[submodule]\n\trecurse = true\n");
  const clones = new ProjectClones({ root: () => t.root, projects: () => [], add: t.add }, { env: { ...t.github.env, GIT_CONFIG_GLOBAL: config } });
  const project = await clones.request("acme/app", "a");
  expect(existsSync(join(project!.path, ".githooks/post-checkout"))).toBe(true);
  expect(existsSync(ran)).toBe(false);
  expect(readdirSync(join(project!.path, "sub"))).toEqual([]);
  expect(existsSync(join(project!.path, ".git/modules"))).toBe(false);
  // The same settings run the hook without the clone's own options, so this checks something.
  sh(t.dir, "-c", "core.hooksPath=.githooks", "clone", "-q", source, join(t.dir, "plain"));
  expect(existsSync(ran)).toBe(true);
});

it("uses only https and ssh, whatever the user's git rewrites github.com to", async () => {
  const t = fixture({ env: { GIT_ALLOW_PROTOCOL: "https:ssh" } });
  t.github.create("acme/app");
  await expect(t.clones.request("acme/app", "a")).rejects.toThrow(/transport 'file' not allowed/);
  expect(t.partials()).toEqual([]);
});

it("reports a repository it can't read without waiting for a sign-in, and keeps credentials out of errors", async () => {
  const t = fixture();
  // The local stand-in for GitHub says a missing repository isn't there, as GitHub does.
  const missing = t.clones.request("acme/missing", "a");
  await expect(missing).rejects.toThrow(/Couldn't (access|clone) acme\/missing/);
  expect(t.partials()).toEqual([]);
  expect(existsSync(join(t.root, "acme"))).toBe(false);

  // Fake gits: one that needs a sign-in on https and works on ssh, one that fails with a token in the URL.
  const bin = join(t.dir, "bin");
  mkdirSync(bin);
  const log = join(t.dir, "log");
  const run = async (script: string) => {
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "git"), 0o755);
    vi.resetModules();
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const fresh = await import("./projectClone");
    vi.unstubAllEnvs();
    return new fresh.ProjectClones({ root: () => t.root, projects: () => [], add: t.add }, { env: { REAL_PATH: process.env.PATH! } });
  };
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    const signIn = await run(`echo "$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$*" >> "${log}"
      case "$*" in *https://github.com/*) echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128;; esac
      echo "git@github.com: Permission denied (publickey)." >&2; exit 128`);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    await expect(signIn.request("acme/private", "a")).rejects.toThrow(/^Couldn't access acme\/private on GitHub\..*gh auth login/);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls.map((line) => /-- (\S+) /.exec(line)![1])).toEqual(["https://github.com/acme/private.git", "git@github.com:acme/private.git"]);
    expect(calls.every((line) => line.startsWith("0||"))).toBe(true);
    const token = await run(`echo "fatal: unable to access 'https://x:SECRET@github.com/acme/app.git/': Could not resolve host" >&2; exit 128`);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const error = await token.request("acme/app", "a").catch((e: Error) => e.message);
    expect(error).toContain("Could not resolve host");
    expect(error).not.toContain("SECRET");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("waits only so long at a time, and goes on while someone asks again", async () => {
  const t = fixture({ leaseMs: 60_000 });
  t.github.create("acme/app");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.add.mockImplementationOnce(async (path) => { await gate; return { id: "1", name: "app", path } as Project; });
  expect(await t.clones.request("acme/app", "a", undefined, 20)).toBeNull();
  expect(await t.clones.request("acme/app", "a", undefined, 20)).toBeNull();
  release();
  expect(await t.clones.request("acme/app", "a")).toMatchObject({ id: "1" });
  expect(t.add).toHaveBeenCalledOnce();
});

it("stops git and removes the partial clone once everyone who asked is gone, and clones afresh after", async () => {
  const t = fixture({ leaseMs: 100 });
  t.github.create("acme/app");
  const upload = hangingUpload(t.dir);
  const env = { ...t.github.env, ...upload.env };
  const clones = new ProjectClones({ root: () => t.root, projects: () => [], add: t.add }, { env, leaseMs: 300 });
  // One caller cancels; another still waits, so it goes on.
  const stop = new AbortController();
  const first = clones.request("acme/app", "a", stop.signal);
  const second = clones.request("acme/app", "b", undefined, 200);
  first.catch(() => {});
  const pid = await waitForPid(upload.pid);
  expect(t.partials()).toHaveLength(1);
  stop.abort();
  expect(isAlive(pid)).toBe(true);
  // Then the other stops asking, as after a disconnect.
  expect(await second).toBeNull();
  await expect(first).rejects.toThrow(/cancelled/);
  await waitFor(() => !isAlive(pid), "git's own processes to stop");
  expect(t.partials()).toEqual([]);
  expect(t.add).not.toHaveBeenCalled();
  expect(await t.clones.request("acme/app", "a")).toMatchObject({ name: "app" });
});

it("stops at once when its only caller cancels, when git makes no progress, and when Nimis quits", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const upload = hangingUpload(t.dir);
  const make = (stallMs?: number) => new ProjectClones({ root: () => t.root, projects: () => [], add: t.add }, { env: { ...t.github.env, ...upload.env }, stallMs });
  const cancel = new AbortController();
  const cancelled = make().request("acme/app", "a", cancel.signal);
  cancelled.catch(() => {});
  const pid = await waitForPid(upload.pid);
  cancel.abort();
  await expect(cancelled).rejects.toThrow(/cancelled/);
  expect(isAlive(pid)).toBe(false);
  await expect(make(300).request("acme/app", "a")).rejects.toThrow(/no progress/);
  const quitting = make();
  const running = quitting.request("acme/app", "a");
  running.catch(() => {});
  await waitFor(() => t.partials().length === 1, "clone started");
  quitting.stop();
  await expect(running).rejects.toThrow(/quitting/);
  expect(t.partials()).toEqual([]);
});

it("clears partial clones a crash left long ago, and nothing else", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  for (const name of [".nimis-clone-old", ".nimis-clone-new", "acme", "notes"]) {
    mkdirSync(join(t.root, name), { recursive: true });
    if (name !== ".nimis-clone-new") utimesSync(join(t.root, name), old, old);
  }
  await t.clones.request("acme/app", "a");
  expect(readdirSync(t.root).sort()).toEqual([".nimis-clone-new", "acme", "notes"]);
});

it("saves only a clones folder Nimis can use, without making it", async () => {
  expect(DEFAULT_SETTINGS.clonesDir).toBe(join(homedir(), "Projects"));
  const t = await makeProject();
  const save = async (clonesDir: string) => (await t.backend.updateSettings({ clonesDir })).clonesDir;
  const folder = join(t.dir, "new/clones");
  expect(await save(`  ${folder}/ `)).toBe(folder);
  expect(existsSync(join(t.dir, "new"))).toBe(false);
  expect(await save("~")).toBe(homedir());
  await save(folder);

  writeFileSync(join(t.dir, "file"), "mine");
  const locked = join(t.dir, "locked");
  mkdirSync(locked, { mode: 0o500 });
  symlinkSync(join(t.dir, "gone"), join(t.dir, "dangling"));
  symlinkSync(t.repo, join(t.dir, "alias"));
  for (const [input, error] of [
    ["", /full path/], ["clones", /full path/], ["./clones", /full path/],
    [join(t.dir, "file"), /can't make folders/], [join(t.dir, "file/below"), /can't make folders/], [join(locked, "below"), /can't make folders/], [join(t.dir, "dangling"), /can't make folders/],
    [t.repo, /in the project/], [join(t.repo, "below"), /in the project/], [join(t.dir, "alias/below"), /in the project/],
    [join(t.dir, "worktrees"), /worktrees folder/], [join(t.dir, "worktrees/below"), /worktrees folder/],
  ] as const) await expect(save(input), input).rejects.toThrow(error);
  await expect(t.backend.updateSettings({ clonesDir: 5 as unknown as string })).rejects.toThrow(/full path/);
  expect(t.backend.getSettings().clonesDir).toBe(folder);
});
