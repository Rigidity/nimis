import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { Project } from "@shared/types";
import { commit, githubRemotes, isAlive, makeProject, legacyPrivateAssistant, makeBackend, makeRepo, sh, tempDir, waitFor, waitForPid } from "../test/helpers";
import { DEFAULT_SETTINGS } from "./backend";
import { githubRepoArg, ProjectClones, type CloneOptions } from "./projectClone";

function fixture(options: CloneOptions = {}) {
  const dir = tempDir();
  const root = join(dir, "repos");
  const folder = (repo: string, cloneTo = repo.split("/")[1]) => ({ folder: resolve(root, cloneTo), target: resolve(root, cloneTo) });
  const github = githubRemotes(dir);
  const projects: Project[] = [];
  const add = vi.fn(async (path: string) => {
    const project = projects.find((p) => p.path === path) ?? { id: String(projects.length + 1), name: path.split("/").at(-1)!, path } as Project;
    if (!projects.includes(project)) projects.push(project);
    return project;
  });
  const clones = new ProjectClones({ folder, projects: () => projects, add }, { ...options, env: { ...github.env, ...options.env } });
  const partials = () => existsSync(root) ? readdirSync(root).filter((name) => name.startsWith(".nimis-clone-")) : [];
  return { dir, root, folder, github, projects, add, clones, partials };
}

/** Asks until it's cloned or fails, as add_project does: a busy machine can take longer than one wait. */
async function clone(clones: ProjectClones, repo: string, holder = "a") {
  for (;;) {
    const project = await clones.request(repo, holder);
    if (project) return project;
  }
}

/** Makes the sending side of a clone write its pid, and wait until `go` is called. */
function heldUpload(dir: string) {
  const [pid, go, script, config] = ["pid", "go", "held.sh", "held.gitconfig"].map((name) => join(dir, name));
  writeFileSync(script, `#!/bin/sh\necho $$ > "${pid}"\nwhile [ ! -e "${go}" ]; do sleep 0.05; done\nexec "$@"\n`);
  chmodSync(script, 0o755);
  // Git passes only config files on to the sending side.
  writeFileSync(config, `[uploadpack]\n\tpackObjectsHook = ${script}\n`);
  return { pid, go: () => writeFileSync(go, ""), env: { GIT_CONFIG_GLOBAL: config } };
}

/** Clones with a script for git, given the folder to make as $folder, without the test setup's own git environment. */
async function withFakeGit(t: ReturnType<typeof fixture>, script: string, run: (clones: ProjectClones) => Promise<void>, options: CloneOptions = {}) {
  const bin = join(t.dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of [["git", `for folder; do :; done\n${script}`], ["gh", "exit 1"]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  vi.resetModules();
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  for (const name of ["GIT_ALLOW_PROTOCOL", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS"]) vi.stubEnv(name, undefined);
  try {
    const fresh = await import("./projectClone");
    await run(new fresh.ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, options));
  } finally {
    vi.unstubAllEnvs();
  }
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

it("clones once into a folder named after it, with the GitHub URL as origin, and returns that project from then on", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const [one, two] = await Promise.all([clone(t.clones, "acme/app"), clone(t.clones, "Acme/App", "b")]);
  expect(one).toMatchObject({ name: "app", path: join(t.root, "app") });
  expect(two).toBe(one);
  expect(t.add).toHaveBeenCalledOnce();
  expect(sh(one.path, "remote", "get-url", "origin")).toBe("https://github.com/acme/app.git");
  expect(readFileSync(join(one.path, ".git/config"), "utf8")).not.toMatch(/credential|hooksPath/);
  expect(t.partials()).toEqual([]);
  // Even once GitHub can't be reached.
  t.github.remove("acme/app");
  expect(await clone(t.clones, "ACME/app")).toBe(one);
  expect(t.add).toHaveBeenCalledOnce();
});

it("finds a registered project by its repository or its origin, wherever it is", async () => {
  const t = fixture();
  const fork = makeRepo(join(t.dir, "elsewhere"));
  sh(fork, "remote", "add", "origin", "git@github.com:me/app.git");
  sh(fork, "remote", "add", "upstream", "https://github.com/acme/app");
  const project = await t.add(fork);
  expect(await clone(t.clones, "me/app")).toBe(project);
  expect(await clone(t.clones, "acme/app")).toBe(project);
  // The repository itself comes before a fork of it.
  const own = makeRepo(join(t.dir, "own"));
  sh(own, "remote", "add", "origin", "https://github.com/acme/app");
  const main = await t.add(own);
  expect(await clone(t.clones, "acme/app")).toBe(main);
  expect(existsSync(t.root)).toBe(false);
});

it("adopts an earlier clone of the repository, and never touches anything else in the way", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const folder = join(t.root, "app");
  // Files, another repository, a folder inside one, and a file.
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "notes.txt"), "mine");
  await expect(clone(t.clones, "acme/app")).rejects.toThrow(/already exists and isn't a clone of acme\/app/);
  sh(t.root, "init", "-q");
  sh(t.root, "remote", "add", "origin", "https://github.com/acme/app.git");
  await expect(clone(t.clones, "acme/app")).rejects.toThrow(/isn't a clone of/);
  sh(folder, "init", "-q");
  sh(folder, "remote", "add", "origin", "https://github.com/acme/other.git");
  await expect(clone(t.clones, "acme/app")).rejects.toThrow(/isn't a clone of/);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("mine");
  writeFileSync(join(t.root, "file"), "mine");
  await expect(clone(t.clones, "acme/file")).rejects.toThrow(/can't be used/);
  expect(t.add).not.toHaveBeenCalled();
  // The same folder once it's the repository's: adopted as it is.
  sh(folder, "remote", "set-url", "origin", "https://github.com/Acme/App");
  expect(await clone(t.clones, "acme/app")).toMatchObject({ path: folder });
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("mine");
  // An empty folder is replaced.
  t.github.create("acme/empty");
  mkdirSync(join(t.root, "empty"));
  expect(existsSync(join((await clone(t.clones, "acme/empty")).path, "README.md"))).toBe(true);
});

it("never overwrites what appears in the folder while cloning, or writes through a link there", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const folder = join(t.root, "app");
  const upload = heldUpload(t.dir);
  const clones = new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env: { ...t.github.env, ...upload.env } });
  const raced = clone(clones, "acme/app");
  raced.catch(() => {});
  await waitForPid(upload.pid);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "notes.txt"), "mine");
  upload.go();
  await expect(raced).rejects.toThrow(/already exists and isn't a clone of acme\/app\. .*cloneTo/);
  expect(readdirSync(folder)).toEqual(["notes.txt"]);
  expect(t.partials()).toEqual([]);

  // Unless it's the same repository.
  const again = heldUpload(tempDir());
  t.github.create("acme/twice");
  const twice = clone(new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env: { ...t.github.env, ...again.env } }), "acme/twice");
  await waitForPid(again.pid);
  const theirs = makeRepo(join(t.root, "twice"));
  sh(theirs, "remote", "add", "origin", "https://github.com/acme/twice");
  const head = sh(theirs, "rev-parse", "HEAD");
  again.go();
  expect((await twice).path).toBe(theirs);
  expect(sh(theirs, "rev-parse", "HEAD")).toBe(head);
  t.add.mockClear();

  t.github.create("acme/link");
  const outside = join(t.dir, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(t.root, "link"));
  await expect(clone(t.clones, "acme/link")).rejects.toThrow(/already exists and isn't a clone of acme\/link\. .*cloneTo/);
  expect(readdirSync(outside)).toEqual([]);
  expect(t.partials()).toEqual([]);
  expect(t.add).not.toHaveBeenCalled();
});

it("recognises its clone when the user's git rewrites GitHub's address to an SSH alias", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const project = await clone(t.clones, "acme/app");
  const config = join(t.dir, "alias.gitconfig");
  writeFileSync(config, '[url "git@github-work:acme/"]\n\tinsteadOf = https://github.com/acme/\n');
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  try {
    expect(sh(project.path, "remote", "get-url", "origin")).toBe("git@github-work:acme/app.git");
    expect(await clone(t.clones, "acme/app")).toBe(project);
    // And as an earlier clone nobody registered.
    t.projects.length = 0;
    expect((await clone(t.clones, "acme/app")).path).toBe(project.path);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("runs nothing from the repository: no hooks or submodules", async () => {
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
  const clones = new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env: { ...t.github.env, GIT_CONFIG_GLOBAL: config } });
  const project = await clone(clones, "acme/app");
  expect(existsSync(join(project.path, ".githooks/post-checkout"))).toBe(true);
  expect(existsSync(ran)).toBe(false);
  expect(readdirSync(join(project.path, "sub"))).toEqual([]);
  expect(existsSync(join(project.path, ".git/modules"))).toBe(false);
  // The same settings run the hook without the clone's own options, so this checks something.
  sh(t.dir, "-c", "core.hooksPath=.githooks", "clone", "-q", source, join(t.dir, "plain"));
  expect(existsSync(ran)).toBe(true);
});

it("uses only https and ssh, whatever the user's git rewrites github.com to", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const { GIT_ALLOW_PROTOCOL: _, ...env } = t.github.env;
  const clones = new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env });
  await expect(clone(clones, "acme/app")).rejects.toThrow(/transport 'file' not allowed/);
  expect(t.partials()).toEqual([]);
});

it("tries the user's git sign-in, then gh's alone, then SSH, and never waits for an answer", async () => {
  const t = fixture();
  const log = join(t.dir, "log");
  const refuse = `echo "$GIT_ALLOW_PROTOCOL|$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$SSH_ASKPASS_REQUIRE|$GCM_INTERACTIVE|$*" >> "${log}"
case "$*" in
  *https://github.com/*credential.helper=*|*credential.helper=*https://github.com/*) echo "remote: Repository not found." >&2; exit 128;;
  *https://github.com/*) echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128;;
esac
`;
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  await withFakeGit(t, refuse + `echo "git@github.com: Permission denied (publickey)." >&2; exit 128`, async (clones) => {
    await expect(clone(clones, "acme/private")).rejects.toThrow(/^Couldn't access acme\/private on GitHub\..*gh auth login/);
    expect(calls().map((line) => /-- (\S+) /.exec(line)![1])).toEqual(["https://github.com/acme/private.git", "https://github.com/acme/private.git", "git@github.com:acme/private.git"]);
    expect(calls().map((line) => line.split("|").slice(0, 5).join("|"))).toEqual(Array(3).fill("https:ssh|0||never|never"));
    // gh answers with the user's own helpers cleared, so none of them can be given its token to save.
    const helpers = calls().map((line) => [...line.matchAll(/-c (credential\S*?=)/g)].map(([, key]) => key));
    expect(helpers).toEqual([[], ["credential.helper=", "credential.https://github.com.helper="], []]);
    expect(calls()[1]).toContain(`helper=!'${join(t.dir, "bin/gh")}' auth git-credential`);
    expect(existsSync(t.root)).toBe(false);
  });
  await withFakeGit(t, refuse + `mkdir -p "$folder"; echo ok > "$folder/README.md"`, async (clones) => {
    expect((await clone(clones, "acme/keyed")).path).toBe(join(t.root, "keyed"));
  });
  // However SSH fails after that, it's still about access.
  await withFakeGit(t, refuse + `echo "ssh: connect to host github.com port 22: Operation timed out" >&2; echo "fatal: Could not read from remote repository." >&2; exit 128`, async (clones) => {
    await expect(clone(clones, "acme/blocked")).rejects.toThrow(/^Couldn't access acme\/blocked on GitHub\./);
  });
});

it("doesn't try other sign-ins for other failures, and keeps credentials out of the error", async () => {
  const t = fixture();
  const log = join(t.dir, "log");
  await withFakeGit(t, `echo run >> "${log}"; echo "fatal: unable to access 'https://x:SECRET@github.com/acme/app.git/': Could not resolve host" >&2; exit 128`, async (clones) => {
    const error = await clone(clones, "acme/app").catch((e: Error) => e.message);
    expect(error).toMatch(/^Couldn't clone acme\/app: .*Could not resolve host/);
    expect(error).not.toContain("SECRET");
    expect(readFileSync(log, "utf8")).toBe("run\n");
  });
});

it("doesn't take a slow clone for a stuck one, before or after the repository arrives", async () => {
  const t = fixture();
  await withFakeGit(t, `for i in 1 2 3 4 5 6 7 8 9 10; do echo "remote: Counting objects: $i" >&2; sleep 0.6; done
echo "Receiving objects: 100%" >&2; sleep 6; mkdir -p "$folder"; echo ok > "$folder/README.md"`, async (clones) => {
    expect((await clone(clones, "acme/app")).name).toBe("app");
  }, { stallMs: 5_000 });
}, 30_000);

it("waits only so long at a time, and goes on while someone asks again", async () => {
  const t = fixture({ leaseMs: 2_000 });
  t.github.create("acme/app");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.add.mockImplementationOnce(async (path) => { await gate; return { id: "1", name: "app", path } as Project; });
  // Well past one lease.
  const until = Date.now() + 5_000;
  while (Date.now() < until) expect(await t.clones.request("acme/app", "a", { waitMs: 200 })).toBeNull();
  release();
  expect(await clone(t.clones, "acme/app")).toMatchObject({ id: "1" });
  expect(t.add).toHaveBeenCalledOnce();
});

it("goes on when one of its callers cancels, and stops once nobody asks any more", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const upload = heldUpload(t.dir);
  const make = (leaseMs?: number) => new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env: { ...t.github.env, ...upload.env }, leaseMs });
  const shared = make();
  const cancel = new AbortController();
  const first = shared.request("acme/app", "a", { signal: cancel.signal });
  first.catch(() => {});
  expect(await shared.request("acme/app", "b", { waitMs: 50 })).toBeNull();
  const pid = await waitForPid(upload.pid);
  expect(t.partials()).toHaveLength(1);
  cancel.abort();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(isAlive(pid)).toBe(true);
  upload.go();
  expect(await clone(shared, "acme/app", "b")).toMatchObject({ name: "app" });
  expect(t.add).toHaveBeenCalledOnce();

  // As after a disconnect: the lease lapses.
  const other = fixture();
  other.github.create("acme/app");
  const held = heldUpload(other.dir);
  const left = new ProjectClones({ folder: other.folder, projects: () => [], add: other.add }, { env: { ...other.github.env, ...held.env }, leaseMs: 1_000 });
  expect(await left.request("acme/app", "a", { waitMs: 50 })).toBeNull();
  await waitFor(() => (left as unknown as { running: Map<string, unknown> }).running.size === 0, "the clone to stop", 15_000);
  if (existsSync(held.pid)) await waitFor(() => !isAlive(Number(readFileSync(held.pid, "utf8"))), "git's own processes to stop");
  expect(other.partials()).toEqual([]);
  expect(other.add).not.toHaveBeenCalled();
  // Asking again starts afresh.
  expect(await clone(other.clones, "acme/app")).toMatchObject({ name: "app" });
});

it("stops at once when its only caller cancels, when git makes no progress, and when Nimis quits", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const upload = heldUpload(t.dir);
  const make = (stallMs?: number) => new ProjectClones({ folder: t.folder, projects: () => [], add: t.add }, { env: { ...t.github.env, ...upload.env }, stallMs });
  const cancel = new AbortController();
  const clones = make();
  const cancelled = clones.request("acme/app", "a", { signal: cancel.signal, waitMs: 30_000 });
  cancelled.catch(() => {});
  const pid = await waitForPid(upload.pid);
  cancel.abort();
  // Asking again meanwhile starts another, not one that's being cancelled.
  const again = clones.request("acme/app", "a", { waitMs: 50 });
  await expect(cancelled).rejects.toThrow(/cancelled/);
  expect(await again).toBeNull();
  clones.stop();
  await waitFor(() => t.partials().length === 0, "the second clone to stop");
  await waitFor(() => !isAlive(pid), "git's own processes to stop");
  await expect(clone(make(300), "acme/app")).rejects.toThrow(/no progress/);
  const quitting = make();
  const running = clone(quitting, "acme/app");
  running.catch(() => {});
  await waitFor(() => t.partials().length === 1, "clone started");
  quitting.stop();
  await expect(running).rejects.toThrow(/quitting/);
  expect(t.partials()).toEqual([]);
  expect(t.add).not.toHaveBeenCalled();
});

it("keeps the clones folder for a clone that starts as the one that made it is cancelled", async () => {
  const t = fixture();
  const [started, go] = ["started", "go"].map((name) => join(t.dir, name));
  // Git is slow to start: the second clone's hasn't made anything when the first one's folders are removed.
  await withFakeGit(t, `case "$*" in *acme/first*) exec sleep 60;; esac
echo > "${started}"
while [ ! -e "${go}" ]; do sleep 0.05; done
[ -d "$(dirname "$folder")" ] || { echo "fatal: the clones folder is gone" >&2; exit 128; }
mkdir -p "$folder"; echo ok > "$folder/README.md"`, async (clones) => {
    const cancel = new AbortController();
    const first = clones.request("acme/first", "a", { signal: cancel.signal, waitMs: 30_000 });
    first.catch(() => {});
    await waitFor(() => existsSync(t.root), "the first clone to start");
    const second = clone(clones, "acme/second");
    second.catch(() => {});
    await waitFor(() => existsSync(started), "the second clone to start");
    cancel.abort();
    await expect(first).rejects.toThrow(/cancelled/);
    writeFileSync(go, "");
    expect((await second).path).toBe(join(t.root, "second"));
    expect(readdirSync(t.root)).toEqual(["second"]);
  });
});

it("clears partial clones a crash left long ago, and nothing else", async () => {
  const t = fixture();
  t.github.create("acme/app");
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  for (const name of [".nimis-clone-old", ".nimis-clone-new", "acme", "notes"]) {
    mkdirSync(join(t.root, name), { recursive: true });
    if (name !== ".nimis-clone-new") utimesSync(join(t.root, name), old, old);
  }
  await clone(t.clones, "acme/app");
  expect(readdirSync(t.root).sort()).toEqual([".nimis-clone-new", "acme", "app", "notes"]);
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
  const hidden = legacyPrivateAssistant(t.store, "Private").cwd!;
  for (const [input, error] of [
    ["", /clones folder's full path/], ["clones", /clones folder's full path/], ["./clones", /full path/],
    [join(t.dir, "file"), /can't make folders/], [join(t.dir, "file/below"), /can't make folders/], [join(locked, "below"), /can't make folders/], [join(t.dir, "dangling"), /can't make folders/], [join(t.dir, ".git/clones"), /can't make folders/],
    [t.repo, /the folder of the project/], [join(t.repo, "below"), /in the project/], [join(t.dir, "alias/below"), /in the project/],
    [hidden, /^Folder unavailable\.$/], [join(hidden, "below"), /^Folder unavailable\.$/],
    [join(t.dir, "worktrees"), /worktrees folder/], [join(t.dir, "worktrees/below"), /worktrees folder/],
  ] as const) await expect(save(input), input).rejects.toThrow(error);
  await expect(t.backend.updateSettings({ clonesDir: 5 as unknown as string })).rejects.toThrow(/full path/);
  expect(t.backend.getSettings().clonesDir).toBe(folder);
});

/** A backend whose clones folder already holds projects, as ~/Desktop can, with GitHub repositories to clone. */
async function busyClonesFolder(...repos: string[]) {
  const t = await makeProject();
  const desktop = join(t.dir, "desktop");
  const own = await t.backend.addProject(makeRepo(join(desktop, "app")));
  await t.backend.updateSettings({ clonesDir: desktop });
  const github = githubRemotes(t.dir);
  for (const repo of repos) github.create(repo);
  const add = async (repo: string, cloneTo?: string) => {
    for (;;) {
      const project = await t.backend.cloneProject(repo, "a", { cloneTo });
      if (project) return project;
    }
  };
  return { ...t, desktop, own, add };
}

it("clones beside the projects in the clones folder, and to another name or full path when one has that name", async () => {
  const { dir, repo, desktop, own, add, backend, store } = await busyClonesFolder("acme/tool", "acme/app", "other/app", "third/app", "acme/new");
  expect((await add("acme/tool")).path).toBe(join(desktop, "tool"));
  const taken = /desktop\/app is the folder of the project app\. Nothing was changed\. To clone it elsewhere, pass cloneTo: another folder name, or a full path\./;
  await expect(add("acme/app")).rejects.toThrow(taken);
  expect(readdirSync(own.path).sort()).toEqual([".git", "README.md"]);
  // Not registered either, or not a repository at all.
  makeRepo(join(desktop, "loose"));
  mkdirSync(join(desktop, "notes"));
  writeFileSync(join(desktop, "notes/a.txt"), "mine");
  for (const cloneTo of ["loose", "notes", join(desktop, "notes")]) await expect(add("acme/app", cloneTo), cloneTo).rejects.toThrow(/already exists and isn't a clone of acme\/app\. Nothing was changed\. .*cloneTo/);
  expect(readdirSync(join(desktop, "notes"))).toEqual(["a.txt"]);

  const named = await add("acme/app", " acme-app ");
  expect(named).toMatchObject({ name: "acme-app", path: join(desktop, "acme-app") });
  const elsewhere = await add("other/app", join(dir, "deep/er/other"));
  expect(elsewhere.path).toBe(join(dir, "deep/er/other"));
  expect(readdirSync(join(dir, "deep/er"))).toEqual(["other"]);
  // One that's registered stays where it is, whatever it's asked for.
  expect((await add("acme/app", "again")).id).toBe(named.id);
  expect(existsSync(join(desktop, "again"))).toBe(false);
  // An earlier clone there is registered as it is.
  await backend.removeProject(named.id);
  expect((await add("acme/app", "acme-app")).path).toBe(named.path);

  // The same checks as the clones folder's.
  symlinkSync(repo, join(desktop, "linked"));
  await expect(add("third/app", dir)).rejects.toThrow(/holds the clones folder/);
  const hidden = legacyPrivateAssistant(store, "Private").cwd!;
  const locked = join(dir, "locked");
  mkdirSync(locked, { mode: 0o500 });
  for (const [cloneTo, error] of [
    ["", /folder name, or a full path/], [".", /full path/], ["..", /full path/], ["../up", /full path/], ["a/b", /full path/], ["a\nb", /full path/], ["a\0b", /full path/],
    [".git", /can't be used/], [join(dir, "x/.GIT/hooks"), /can't be used/], [".nimis-clone-x", /can't be used/], [join(dir, ".nimis-clone-x/"), /can't be used/],
    [join(repo, "below"), /in the project/], [join(desktop, "linked/below"), /in the project/], ["linked", /the folder of the project/],
    [hidden, /^Folder unavailable\.$/], [join(hidden, "below"), /^Folder unavailable\.$/],
    [join(dir, "worktrees/x"), /worktrees folder/], [join(locked, "x"), /can't make folders/], [desktop, /holds the clones folder/],
  ] as const) await expect(add("third/app", cloneTo), cloneTo).rejects.toThrow(error);
  expect(existsSync(join(repo, "below"))).toBe(false);

  // Nor through a link into .git or below many missing folders, or by a Mac's second name for a folder.
  mkdirSync(join(dir, "x/.git"), { recursive: true });
  symlinkSync(join(dir, "x/.git"), join(desktop, "git"));
  writeFileSync(join(dir, "plain"), "mine");
  const deep = Array.from({ length: 45 }, (_, i) => `d${i}`).join("/");
  for (const [cloneTo, error] of [
    [join(desktop, "git/hooks"), /can't be used/], [join(desktop, "linked", deep), /in the project/], [join(dir, "plain/below"), /can't be used/], ["n".repeat(300), /can't be used/],
  ] as const) await expect(add("third/app", cloneTo), cloneTo).rejects.toThrow(error);

  if (process.platform === "darwin") {
    const real = realpathSync(repo);
    const wt = join(realpathSync(dir), "worktrees");
    mkdirSync(wt, { recursive: true });
    for (const at of ["/System/Volumes/Data", "/Sy\u017ftem/Volumes/Data", "/.nofollow"]) {
      await expect(add("third/app", at + join(real, "below")), at).rejects.toThrow(/in the project/);
      await expect(add("third/app", at + join(wt, "x")), at).rejects.toThrow(/worktrees folder/);
    }
    await expect(add("third/app", join(dir, "worktree\u017f/x"))).rejects.toThrow(/worktrees folder/);
    mkdirSync(hidden, { recursive: true });
    await expect(add("third/app", join(hidden.replace("assistants", "a\u017fsistants"), "x"))).rejects.toThrow(/^Folder unavailable\.$/);
  }

  // Folders that are gone or not made yet inside it, but not in the clones folder.
  const inner = await backend.addProject(makeRepo(join(desktop, "mono/pkg")));
  rmSync(join(desktop, "mono"), { recursive: true });
  await expect(add("third/app", "mono")).rejects.toThrow(/mono is where Nimis keeps .*mono\/pkg\. .*cloneTo/);
  // An existing clone there is still registered.
  sh(makeRepo(join(desktop, "mono")), "remote", "add", "origin", "https://github.com/third/app");
  const mono = await add("third/app", "mono");
  expect(mono.path).toBe(join(desktop, "mono"));
  await backend.removeProject(mono.id);
  await backend.updateSettings({ worktreesDir: join(dir, "later/worktrees"), clonesDir: desktop });
  await expect(add("third/app", join(dir, "later"))).rejects.toThrow(/later is where Nimis keeps .*later\/worktrees/);
  await backend.removeProject(inner.id);

  // A failed clone leaves none of the folders it made.
  await expect(add("third/missing", join(dir, "typo/x/y"))).rejects.toThrow(/Couldn't/);
  expect(existsSync(join(dir, "typo"))).toBe(false);

  // A project whose folder is gone keeps its place: it may have been another repository's.
  rmSync(own.path, { recursive: true });
  await expect(add("third/app")).rejects.toThrow(taken);
  expect(existsSync(own.path)).toBe(false);
});

it("clones a repository once when asked for in two places, and never two repositories into one folder", async () => {
  const t = fixture();
  for (const repo of ["acme/app", "other/app", "third/app"]) t.github.create(repo);
  const upload = heldUpload(t.dir);
  const clones = new ProjectClones({ folder: t.folder, projects: () => t.projects, add: t.add }, { env: { ...t.github.env, ...upload.env } });
  expect(await clones.request("acme/app", "a", { waitMs: 50 })).toBeNull();
  await waitForPid(upload.pid);
  // The first one's place counts.
  expect(await clones.request("acme/app", "b", { cloneTo: "mine", waitMs: 50 })).toBeNull();
  // In the same folder, in it, or around it.
  for (const cloneTo of [undefined, "APP", "app/inside", t.root])
    await expect(clones.request("other/app", "b", { cloneTo }), cloneTo).rejects.toThrow(/^acme\/app is being cloned to .*\/app\. Nothing was changed\. .*cloneTo/);
  expect(await clones.request("third/app", "c", { cloneTo: "third", waitMs: 50 })).toBeNull();
  upload.go();
  const app = await clone(clones, "acme/app", "b");
  expect(app.path).toBe(join(t.root, "app"));
  expect((await clone(clones, "third/app", "c")).path).toBe(join(t.root, "third"));
  expect(t.add).toHaveBeenCalledTimes(2);
  expect(readdirSync(t.root).sort()).toEqual(["app", "third"]);
  // Its place is free again once a clone is over, unless it's there.
  await expect(clone(clones, "other/app", "b")).rejects.toThrow(/already exists and isn't a clone of other\/app/);
});

it("starts and works with a project that holds the clones folder, and refuses only to clone there", async () => {
  const dir = makeRepo(join(tempDir(), "home"));
  const first = await makeBackend(dir);
  const project = await first.backend.addProject(dir);
  githubRemotes(dir).create("acme/app");
  await first.backend.shutdown();
  // Started again with that project and folder saved.
  const { backend, statusOf } = await makeBackend(dir);
  await backend.updateSettings({ snoozeMinutes: [30] });
  const thread = await backend.createThread({ projectId: project.id, workspace: "worktree", prompt: "hello" });
  await waitFor(() => statusOf(thread.id) === "idle", "the thread");
  await expect(backend.cloneProject("acme/app", "a")).rejects.toThrow(/is in the project home\. .*cloneTo/);
  expect(existsSync(join(dir, "clones"))).toBe(false);
  // Choosing another folder is all it takes.
  await backend.updateSettings({ clonesDir: join(dir, "../clones") });
  let cloned: Project | null = null;
  while (!cloned) cloned = await backend.cloneProject("acme/app", "a");
  expect(cloned.path).toBe(join(dir, "../clones/app"));
});

it("stops a clone as Nimis quits", async () => {
  const upload = heldUpload(tempDir());
  const t = await makeProject();
  const github = githubRemotes(t.dir);
  github.create("acme/app");
  (t.backend as unknown as { clones: { options: CloneOptions } }).clones.options = { env: { ...github.env, ...upload.env } };
  const running = t.backend.cloneProject("acme/app", "a");
  running.catch(() => {});
  const pid = await waitForPid(upload.pid);
  await t.backend.shutdown();
  await expect(running).rejects.toThrow(/quitting/);
  await waitFor(() => !isAlive(pid), "git's own processes to stop");
});
