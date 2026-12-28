import { hash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { buildManifest } from "../../scripts/buildManifest";
import { commit, makeClone, makeProject, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { workAtRisk } from "./git";
import { removalRisk } from "./hiddenWork";

/** A thread's worktree of a project whose .gitignore covers node_modules, out, .env and .claude/worktrees. */
function worktree() {
  const dir = realpathSync(tempDir());
  const repo = makeRepo(join(dir, "repo"));
  commit(repo, "config.local", "shared\n");
  commit(repo, ".gitignore", "node_modules/\nout/\n.env\n.claude/worktrees/\n");
  const path = join(dir, "wt");
  sh(repo, "worktree", "add", "-q", "-b", "test/thread", path);
  return { dir, repo, path };
}

function write(path: string, text = "x\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function manifest(folder: string, names: string[]) {
  const hashes = Object.fromEntries(names.map((name) => [name, hash("sha256", readFileSync(join(folder, name)))]));
  return write(join(folder, ".nimis-build.json"), JSON.stringify(hashes));
}

/** What only removalRisk sees. */
async function hidden(path: string): Promise<string | null> {
  expect(await workAtRisk(path)).toBeNull();
  return removalRisk(path);
}

describe("removalRisk", () => {
  it("allows installed packages, tool caches and Python environments", async () => {
    const { path } = worktree();
    expect(await hidden(path)).toBeNull();
    // Installed from Git, so a repository of its own.
    makeRepo(join(path, "node_modules/from-git"));
    makeRepo(join(path, "app/node_modules/from-git"));
    // Python writes this .gitignore in an environment, and pytest in its cache.
    write(join(path, "env/pyvenv.cfg"));
    write(join(path, "env/lib/site.py"));
    write(join(path, "env/.gitignore"), "*\n");
    write(join(path, ".pytest_cache/CACHEDIR.TAG"));
    write(join(path, ".pytest_cache/.gitignore"), "*\n");
    // So do these tools, without saying it's a cache.
    for (const folder of ["web/.husky/_", ".hypothesis", "htmlcov", ".pixi", ".ruby-lsp", ".elixir_ls"]) {
      write(join(path, folder, "made/file"));
      write(join(path, folder, ".gitignore"), "*\n");
    }
    expect(await hidden(path)).toBeNull();
  });

  it.each([
    ".env", "out/report.md", "node_modules/notes.txt", "out/data.db", "out/notes/.env.local", "out/config.json",
    "out/report/index.html", "out/bundle.js", "out/local.js", "out/.gradle/signing.jks", "out/.gradle/gradle.properties", "empty/.gitignore",
    "out/app.min.backup.js", "out/renderer/assets/theme-my-theme.css", "out/renderer/assets/local-12-27-26.js", "out/main/chunks/debug-pre-prod.js",
    "out/renderer/assets/theme-original.css", "out/renderer/assets/local-20261227.js", "out/main/chunks/local-20261227.js", "out/notes/main/index.js",
    "out/renderer/assets/shot-20261227.png", "out/renderer/assets/diagram-original.svg", "out/main/local.js",
  ])("keeps %s even alongside generated output", async (file) => {
    const { path } = worktree();
    write(join(path, "app/node_modules/dep/index.js"));
    write(join(path, "out/renderer/index.html"), '<script type="module" src="./assets/index-D7IRt6Pp.js"></script>');
    write(join(path, "out/renderer/assets/icon-BUjx60nz.png"));
    write(join(path, "out/renderer/assets/reviewWorker-C38mhWnh.js"));
    write(join(path, "out/renderer/assets/index-D7IRt6Pp.js"), [
      'import("./code-CLvhMVsD.js");',
      'new URL(`reviewWorker-C38mhWnh.js`,import.meta.url);',
      'new URL("icon-BUjx60nz.png", import.meta.url);',
      'const archive = "./reports/shot-20261227.png.txt"; // See "./shot-20261227.png" and "theme-original.css"',
    ].join("\n"));
    write(join(path, "out/renderer/assets/code-CLvhMVsD.js"), 'import("./html-derivative-CIEIIILR.js")');
    write(join(path, "out/renderer/assets/html-derivative-CIEIIILR.js"));
    write(join(path, "out/preload/index.cjs"));
    write(join(path, "out/main/index.js"), 'import("./chunks/relaunch-BtRH2r9D.js");');
    write(join(path, "out/main/backend.js"));
    write(join(path, "out/main/chunks/relaunch-BtRH2r9D.js"));
    manifest(join(path, "out/renderer"), [
      "index.html", "assets/index-D7IRt6Pp.js", "assets/icon-BUjx60nz.png", "assets/reviewWorker-C38mhWnh.js",
      "assets/code-CLvhMVsD.js", "assets/html-derivative-CIEIIILR.js",
    ]);
    manifest(join(path, "out/main"), ["index.js", "backend.js", "chunks/relaunch-BtRH2r9D.js"]);
    manifest(join(path, "out/preload"), ["index.cjs"]);
    write(join(path, "out/app.min.js"));
    write(join(path, "out/app.js"));
    write(join(path, "out/app.js.map"));
    write(join(path, "out/.gradle/8.11/fileHashes/fileHashes.bin"));
    expect(await hidden(path)).toBeNull();
    write(join(path, file), "*\n");
    expect(await hidden(path)).toContain(JSON.stringify(file));
  });

  it("allows only the unchanged generated Even Hub page in an Electron build", async () => {
    const { path } = worktree();
    write(join(path, "out/main/index.js"));
    write(join(path, "out/preload/index.cjs"));
    write(join(path, "out/renderer/index.html"), '<script type="module" src="./assets/index-D7IRt6Pp.js"></script>');
    write(join(path, "out/renderer/assets/index-D7IRt6Pp.js"));
    manifest(join(path, "out/main"), ["index.js"]);
    manifest(join(path, "out/preload"), ["index.cjs"]);
    manifest(join(path, "out/renderer"), ["index.html", "assets/index-D7IRt6Pp.js"]);
    const file = "out/renderer/even-hub.html";
    const html = "<title>Nimis → Even Hub</title>";
    const generated = html + `<!-- nimis-even ${hash("sha256", html)} -->`;
    write(join(path, file), generated);
    expect(await hidden(path)).toBeNull();
    for (const local of [html, "notes" + generated, generated + "notes"]) {
      write(join(path, file), local);
      expect(await hidden(path)).toContain(file);
    }
  });

  it("accepts a genuine Vite build, protects edits and never certifies pre-existing files", async () => {
    const { path, dir } = worktree();
    const root = join(dir, "source");
    const outDir = join(path, "out");
    write(join(root, "index.html"), '<script type="module" src="./index.js"></script>');
    write(join(root, "index.js"), 'console.log("hello");');
    const local = write(join(outDir, "assets/shot-preview1.png"), "personal");
    await build({ configFile: false, root, plugins: [buildManifest()], logLevel: "silent", build: { outDir, emptyOutDir: false } });
    expect(await hidden(path)).toContain("shot-preview1.png");
    renameSync(local, join(dir, "saved"));
    expect(await hidden(path)).toBeNull();
    const file = join(outDir, "index.html");
    write(file, readFileSync(file, "utf8") + "local edit");
    expect(await hidden(path)).toContain("out/index.html");
  });

  it("keeps modified assets, symlinks and malformed manifests", async () => {
    const { path, dir } = worktree();
    const folder = join(path, "out");
    const name = "assets/icon-BUjx60nz.png";
    const file = write(join(folder, name), "image");
    write(join(folder, "index.html"));
    const record = manifest(folder, ["index.html", name]);
    expect(await hidden(path)).toBeNull();
    write(file, "other");
    expect(await hidden(path)).toContain(name);
    renameSync(file, join(dir, "saved"));
    symlinkSync(write(join(dir, "same"), "image"), file);
    expect(await hidden(path)).toContain(name);
    for (const bad of ["{", "{}", JSON.stringify({ "../index.html": hash("sha256", "image") })]) {
      write(record, bad);
      expect(await hidden(path)).toContain(".nimis-build.json");
    }
  });

  it.each(["local-20261227.js", "report-original.js", "report-Original.js", "report-2026-Dec.js", "chart-2026-dec.js"])("keeps a report with a local script named %s", async (name) => {
    const { path } = worktree();
    write(join(path, "out/assets", name));
    write(join(path, "out/index.html"), `<script type="module" src="./assets/${name}"></script>`);
    expect(await hidden(path)).toContain("out/index.html");
  });

  it.each([
    "<p>Review local-D7IRt6Pp.js.map</p>",
    '<!-- <script type="module" src="./assets/local-D7IRt6Pp.js"></script> -->',
    '<script type="module" src="./archive/local-D7IRt6Pp.js"></script>',
    '<script type="module" src="./assets/local-D7IRt6Pp.js.map"></script>',
  ])("keeps a report mentioning an unrelated asset (%s)", async (html) => {
    const { path } = worktree();
    write(join(path, "out/assets/local-D7IRt6Pp.js"));
    write(join(path, "out/index.html"), html);
    expect(await hidden(path)).toContain("out/index.html");
  });

  it.each(["shot-preview1.png", "shot-2026-W52.png"])("does not trust an unmarked bundle that mentions %s only in comments", async (name) => {
    const { path } = worktree();
    write(join(path, "out/index.html"), '<script type="module" crossorigin src="./assets/index-D7IRt6Pp.js"></script>');
    write(join(path, "out/assets/index-D7IRt6Pp.js"), `// See "./${name}"\n/* new URL("${name}", import.meta.url) */`);
    write(join(path, "out/assets", name), "personal");
    expect(await hidden(path)).toContain("out/index.html");
  });

  it("keeps an HTML report with an empty assets folder", async () => {
    const { path } = worktree();
    mkdirSync(join(path, "out/assets"), { recursive: true });
    write(join(path, "out/index.html"), "<h1>Local report</h1>");
    expect(await hidden(path)).toContain("out/index.html");
  });

  it("keeps scripts in an untracked folder hidden only by a file pattern", async () => {
    const { path } = worktree();
    commit(path, ".gitignore", "*.js\n");
    write(join(path, "build/local.js"));
    expect(await hidden(path)).toMatch(/ignored or untracked files/);
  });

  it("keeps ignored scripts in a tracked build directory", async () => {
    const { path } = worktree();
    mkdirSync(join(path, "build"));
    commit(path, "build/.gitignore", "*.js\n");
    write(join(path, "build/local.js"));
    expect(await hidden(path)).toMatch(/ignored or untracked files/);
  });

  it("keeps a symlink with a build output name", async () => {
    const { path } = worktree();
    mkdirSync(join(path, "out"));
    symlinkSync("missing", join(path, "out/bundle.js"));
    expect(await hidden(path)).toMatch(/ignored or untracked files/);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("sees an edit to a file marked %s", async (mark) => {
    const { path } = worktree();
    sh(path, "update-index", mark, "config.local");
    expect(await hidden(path)).toBeNull();
    const index = readFileSync(sh(path, "rev-parse", "--path-format=absolute", "--git-path", "index"));
    write(join(path, "config.local"), "mine\n");
    expect(await hidden(path)).toMatch(/changes to config\.local, which git was told not to look at/);
    // Looking leaves the marks alone.
    expect(readFileSync(sh(path, "rev-parse", "--path-format=absolute", "--git-path", "index"))).toEqual(index);
  });

  it("sees a folder in place of a file marked --skip-worktree", async () => {
    const { path } = worktree();
    sh(path, "update-index", "--skip-worktree", "config.local");
    rmSync(join(path, "config.local"));
    expect(await hidden(path)).toBeNull();
    write(join(path, "config.local/notes.txt"));
    // Git may show this one itself.
    expect(await removalRisk(path)).not.toBeNull();
  });

  it("doesn't take files a sparse checkout leaves out for deleted ones", async () => {
    const { path } = worktree();
    sh(path, "sparse-checkout", "set", "--no-cone", "/README.md");
    expect(existsSync(join(path, "config.local"))).toBe(false);
    expect(await hidden(path)).toBeNull();
  });

  it.each(["*\n", "plan.md\n.gitignore\n"])("sees files that only an untracked .gitignore hides (%j)", async (rules) => {
    const { path } = worktree();
    write(join(path, "notes/plan.md"));
    write(join(path, "notes/.gitignore"), rules);
    expect(await hidden(path)).toMatch(/hidden only by an untracked notes\/\.gitignore/);
  });

  it("sees them when a personal ignore covers the folder too", async () => {
    const { dir, repo, path } = worktree();
    write(join(path, "notes/plan.md"));
    write(join(path, "notes/.gitignore"), "*\n");
    const exclude = write(join(repo, ".git/info/exclude"), "notes/\n");
    expect(await hidden(path)).toMatch(/untracked notes\/\.gitignore/);
    rmSync(exclude);
    sh(repo, "config", "core.excludesFile", write(join(dir, "personal"), "notes/\n"));
    expect(await hidden(path)).toMatch(/untracked notes\/\.gitignore/);
  });

  it("doesn't take a personal ignore file called .gitignore for one in the project", async () => {
    const { dir, repo, path } = worktree();
    commit(path, ".gitignore", ".vscode/*\n");
    sh(repo, "config", "core.excludesFile", write(join(dir, ".gitignore"), ".vscode/\n"));
    write(join(path, ".vscode/settings.json"));
    expect(await hidden(path)).toMatch(/ignored or untracked files/);
  });

  it("gives git's own explanation when it can't check", async () => {
    const { path } = worktree();
    writeFileSync(join(path, ".git"), "gitdir: /nowhere/at/all\n");
    expect(await removalRisk(path)).toMatch(/^Nimis couldn't check it for work \(fatal: /);
  });

  it.skipIf(process.getuid?.() === 0)("counts an ignored folder it can't read as work", async () => {
    const { path } = worktree();
    const folder = join(path, "out/closed");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0);
    try {
      expect(await hidden(path)).toMatch(/^Nimis couldn't check it for work \(EACCES/);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it("finds what's inside a worktree given by a symlink", async () => {
    const { dir, path } = worktree();
    makeRepo(join(path, "out/lib"));
    symlinkSync(path, join(dir, "link"));
    expect(await hidden(join(dir, "link"))).toMatch(/^there may be work in out\/lib inside it: .*on no branch of a remote/);
  });

  it("gives that rather than git's advice after it", async () => {
    const { path } = worktree();
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
    try {
      expect(await removalRisk(path)).toMatch(/fatal: detected dubious ownership/);
    } finally {
      delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    }
  });

  it("counts ignored folders it has too many of to look through as work, less packages and caches", async () => {
    const { path } = worktree();
    write(join(path, "node_modules/a/b/c"));
    write(join(path, "out/a/b"));
    expect(await removalRisk(path, 2)).toMatch(/ignored or untracked files/);
    write(join(path, "out/c/d"));
    expect(await removalRisk(path, 2)).toMatch(/too many ignored folders/);
  });

  it("protects files even when a nested .gitignore is tracked", async () => {
    const { path } = worktree();
    write(join(path, "notes/plan.md"));
    write(join(path, "notes/.gitignore"), "*\n");
    sh(path, "add", "-f", "notes/.gitignore");
    sh(path, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "Ignore notes");
    expect(await hidden(path)).toMatch(/ignored or untracked files/);
  });

  it.each(["data", "packages"])("sees a repository in %s, where the project has files too", async (folder) => {
    const { path } = worktree();
    write(join(path, ".gitignore"), "data/*\n!data/.gitkeep\n");
    write(join(path, "data/.gitkeep"), "");
    write(join(path, "packages/a/index.js"));
    sh(path, "add", ".");
    sh(path, "commit", "-qm", "Add folders");
    expect(await hidden(path)).toBeNull();
    sh(join(path, folder), "init", "-q");
    sh(join(path, folder), "add", "-f", ".");
    sh(join(path, folder), "commit", "-qm", "Work");
    expect(await hidden(path)).toMatch(new RegExp(`^there may be work in ${folder} inside it: .*on no branch of a remote`));
  });

  describe("another repository in an ignored folder", () => {
    /** A clone in out/lib, with everything pushed. */
    function nested() {
      const { dir, path } = worktree();
      const { clone } = makeClone(join(dir, "library"));
      mkdirSync(join(path, "out"));
      const lib = join(path, "out/lib");
      renameSync(clone, lib);
      return { path, lib };
    }

    it("protects the ignored checkout even when everything in it is pushed", async () => {
      const { path, lib } = nested();
      // One on no branch, which looks the same as a tag that was fetched.
      sh(lib, "checkout", "-q", "--detach");
      commit(lib, "release.txt", "1\n");
      sh(lib, "tag", "v1");
      sh(lib, "switch", "-q", "main");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      // Also on a commit the remote has.
      sh(lib, "checkout", "-q", "--detach");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      // Swift's package manager sets this.
      sh(lib, "config", "core.fsmonitor", "false");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
    });

    it("distinguishes an ignored shallow clone of a tag from one with a commit of its own", async () => {
      const { dir, path } = worktree();
      const { clone, origin } = makeClone(join(dir, "library"));
      sh(clone, "checkout", "-q", "--detach");
      commit(clone, "release.txt", "1\n");
      sh(clone, "tag", "v1");
      sh(clone, "push", "-q", "origin", "v1");
      const lib = join(path, "out/lib");
      sh(dir, "clone", "-q", "--depth", "1", "--branch", "v1", `file://${origin}`, lib);
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      sh(lib, "switch", "-q", "-c", "mine");
      commit(lib, "w.txt", "w\n");
      expect(await hidden(path)).toMatch(/on no branch of a remote/);
    });

    it.each<[string, RegExp, (lib: string) => void]>([
      ["a commit on a branch", /on no branch of a remote/, (lib) => commit(lib, "w.txt", "w\n")],
      ["a commit on a branch that isn't checked out", /on no branch of a remote/, (lib) => {
        sh(lib, "switch", "-q", "-c", "other");
        commit(lib, "w.txt", "w\n");
        sh(lib, "switch", "-q", "main");
      }],
      ["a commit on a detached HEAD", /detached HEAD/, (lib) => {
        sh(lib, "checkout", "-q", "--detach");
        commit(lib, "w.txt", "w\n");
      }],
      ["a changed file", /uncommitted changes/, (lib) => write(join(lib, "README.md"), "mine\n")],
      ["a new file", /untracked files/, (lib) => write(join(lib, "new.txt"))],
      ["a stash", /stashed/, (lib) => {
        write(join(lib, "README.md"), "mine\n");
        sh(lib, "stash");
      }],
      ["a commit only a tag has", /on no branch of a remote/, (lib) => {
        sh(lib, "checkout", "-q", "--detach");
        commit(lib, "w.txt", "w\n");
        sh(lib, "tag", "mine");
      }],
      ["a commit, and a Python environment at its top", /on no branch of a remote/, (lib) => {
        write(join(lib, ".gitignore"), "pyvenv.cfg\n");
        write(join(lib, "pyvenv.cfg"));
        sh(lib, "add", ".gitignore");
        commit(lib, "w.txt", "w\n");
      }],
      ["files its own untracked .gitignore hides", /untracked notes\/\.gitignore/, (lib) => {
        write(join(lib, "notes/plan.md"));
        write(join(lib, "notes/.gitignore"), "*\n");
      }],
      ["a .git that leads to another folder", /leads elsewhere/, (lib) => sh(lib, "config", "core.worktree", dirname(lib))],
      ["a commit, and a HEAD that's a link to a packed branch", /on no branch of a remote/, (lib) => {
        commit(lib, "w.txt", "w\n");
        rmSync(join(lib, ".git/HEAD"));
        symlinkSync("refs/heads/main", join(lib, ".git/HEAD"));
        sh(lib, "pack-refs", "--all");
      }],
      ["no remote", /on no branch of a remote/, (lib) => sh(lib, "remote", "remove", "origin")],
    ])("is work with %s", async (_, why, change) => {
      const { path, lib } = nested();
      change(lib);
      const risk = await hidden(path);
      expect(risk).toMatch(why);
      expect(risk).toMatch(/^there may be work in out\/lib inside it: /);
    });

    it("never runs what it configures, and counts as work instead", async () => {
      const { path, lib } = nested();
      const ran = join(path, "out/ran");
      const script = write(join(path, "out/run.sh"), `#!/bin/sh\ntouch '${ran}'\ncat\n`);
      chmodSync(script, 0o755);
      sh(lib, "config", "filter.x.clean", script);
      write(join(lib, ".git/info/attributes"), "* filter=x\n");
      // As long as before, so git has to read it to see a change.
      write(join(lib, "README.md"), "yo\n");
      expect(await hidden(path)).toMatch(/configuration can run commands/);
      sh(lib, "config", "--remove-section", "filter.x");
      sh(lib, "config", "core.fsmonitor", script);
      expect(await hidden(path)).toMatch(/configuration can run commands/);
      sh(lib, "config", "--unset", "core.fsmonitor");
      // A hook git runs whenever it writes an index, a copy of one too.
      rmSync(join(lib, "README.md"));
      sh(lib, "checkout", "-q", "README.md");
      sh(lib, "update-index", "--assume-unchanged", "README.md");
      renameSync(script, write(join(lib, ".git/hooks/post-index-change")));
      write(join(lib, "README.md"), "mine\n");
      expect(await hidden(path)).toMatch(/told not to look at/);
      expect(existsSync(ran)).toBe(false);
    });

    it.each([false, true])("never runs what a submodule of it configures (another file marked: %s)", async (marked) => {
      const { path, lib } = nested();
      sh(lib, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", makeRepo(join(tempDir(), "sub")), "sub");
      sh(lib, "commit", "-qm", "Add a submodule");
      sh(lib, "push", "-q", "origin", "main");
      if (marked) sh(lib, "update-index", "--assume-unchanged", "README.md");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      const ran = join(path, "out/ran");
      const script = write(join(path, "out/run.sh"), `#!/bin/sh\ntouch '${ran}'\ncat\n`);
      chmodSync(script, 0o755);
      const sub = join(lib, "sub");
      sh(sub, "config", "filter.x.clean", script);
      write(join(lib, ".git/modules/sub/info/attributes"), "* filter=x\n");
      write(join(sub, "README.md"), "yo\n");
      expect(await hidden(path)).toMatch(/^there may be work in out\/lib\/sub inside it: .*configuration can run commands/);
      expect(existsSync(ran)).toBe(false);
    });

    it("sees one in a Python environment's src, where pip puts those to work on", async () => {
      const { path } = worktree();
      write(join(path, "out/env/pyvenv.cfg"));
      makeRepo(join(path, "out/env/lib/made"));
      expect(await hidden(path)).toBeNull();
      makeRepo(join(path, "out/env/src/lib"));
      expect(await hidden(path)).toMatch(/work in out\/env\/src\/lib inside it: .*on no branch of a remote/);
    });

    it("sees commits in a worktree of a bare repository beside it", async () => {
      const { path, lib } = nested();
      const inner = join(path, "out/inner");
      sh(path, "clone", "-q", "--bare", lib, join(path, "out/lib.git"));
      sh(join(path, "out/lib.git"), "worktree", "add", "-q", "-b", "test/inner", inner);
      commit(inner, "w.txt", "w\n");
      expect(await hidden(path)).toMatch(/work in out\/inner inside it: .*on no branch of a remote/);
    });

    it("goes by the settings of a worktree of it too, and names with odd characters", async () => {
      const { path, lib } = nested();
      sh(lib, "config", "lfs.extension.x.clean", "/nowhere/run.sh");
      expect(await hidden(path)).toMatch(/configuration can run commands/);
      sh(lib, "config", "--unset", "lfs.extension.x.clean");
      for (const name of ["remote.a\tb.promisor", "remote.a\u2028b.promisor", "filter.a\u2028b.clean", "hook.x.command"]) {
        sh(lib, "config", name, "true");
        expect(await hidden(path)).toMatch(/configuration can run commands/);
        sh(lib, "config", "--unset", name);
      }
      sh(lib, "config", "extensions.worktreeConfig", "true");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      sh(lib, "config", "--worktree", "core.fsmonitor", "/nowhere/run.sh");
      expect(await hidden(path)).toMatch(/configuration can run commands/);
    });

    it("leaves out the commits of a worktree whose repository is elsewhere, but not its files", async () => {
      const { dir, path } = worktree();
      const other = makeRepo(join(dir, "other"));
      const inner = join(path, "out/inner");
      sh(other, "worktree", "add", "-q", "-b", "test/inner", inner);
      commit(inner, "w.txt", "w\n");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      write(join(inner, "new.txt"));
      expect(await hidden(path)).toMatch(/work in out\/inner inside it: .*untracked files/);
    });

    it.each(["extensions.partialClone", "remote.origin.partialCloneFilter", "remote.origin.promisor"])("never fetches what's missing with %s set, and counts as work instead", async (setting) => {
      const { path, lib } = nested();
      const ran = join(path, "out/ran");
      const script = write(join(path, "out/run.sh"), `#!/bin/sh\ntouch '${ran}'\nexit 1\n`);
      chmodSync(script, 0o755);
      sh(lib, "config", "remote.origin.uploadpack", script);
      sh(lib, "config", setting, setting.startsWith("ext") ? "origin" : setting.endsWith("promisor") ? "true" : "blob:none");
      const tree = sh(lib, "rev-parse", "HEAD^{tree}");
      rmSync(join(lib, ".git/objects", tree.slice(0, 2), tree.slice(2)));
      expect(await hidden(path)).toMatch(/configuration can run commands or fetch/);
      expect(existsSync(ran)).toBe(false);
    });

    it("counts as work when it can't be read", async () => {
      const { path, lib } = nested();
      writeFileSync(join(lib, ".git/HEAD"), "broken\n");
      expect(await hidden(path)).toMatch(/^there may be work in out\/lib inside it: Nimis couldn't check it/);
      rmSync(join(lib, ".git"), { recursive: true });
      writeFileSync(join(lib, ".git"), "gitdir: /nowhere/at/all\n");
      expect(await hidden(path)).toMatch(/^there may be work in out\/lib inside it: Nimis couldn't check it/);
      // Without a HEAD, git doesn't take it for a repository, but there may be commits in it.
      rmSync(join(lib, ".git"));
      mkdirSync(join(lib, ".git/objects"), { recursive: true });
      expect(await hidden(path)).toMatch(/leads elsewhere/);
      // Only something called .git.
      rmSync(join(lib, ".git/objects"), { recursive: true });
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
    });
  });

  describe("another worktree in an ignored folder", () => {
    function nested() {
      const { repo, path } = worktree();
      const inner = join(path, ".claude/worktrees/agent");
      sh(path, "worktree", "add", "-q", "-b", "test/agent", inner);
      return { repo, path, inner };
    }

    it("protects even a clean ignored worktree until its folder is gone", async () => {
      const { path, inner } = nested();
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      commit(inner, "w.txt", "w\n");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      // Its folder is gone, though git still lists it.
      rmSync(inner, { recursive: true });
      expect(await hidden(path)).toBeNull();
    });

    it("isn't taken for one once another repository is in its place", async () => {
      const { path, inner } = nested();
      rmSync(inner, { recursive: true });
      makeRepo(inner);
      expect(await hidden(path)).toMatch(/on no branch of a remote/);
      sh(inner, "config", "core.fsmonitor", "/nowhere/run.sh");
      expect(await hidden(path)).toMatch(/configuration can run commands/);
    });

    it("goes by the project's own settings, whatever they run", async () => {
      const { repo, path } = nested();
      sh(repo, "config", "filter.x.clean", "cat");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
    });

    it("doesn't go by settings for that worktree alone, which something else may have made up", async () => {
      const { repo, path, inner } = nested();
      sh(repo, "config", "extensions.worktreeConfig", "true");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      sh(inner, "config", "--worktree", "core.fsmonitor", "/nowhere/run.sh");
      expect(await hidden(path)).toMatch(/configuration can run commands/);
    });

    it("is work with commits in a submodule, which git deletes with it", async () => {
      const { path, inner } = nested();
      const library = makeRepo(join(tempDir(), "library"));
      sh(inner, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "sub");
      sh(inner, "commit", "-qm", "Add a submodule");
      expect(await hidden(path)).toMatch(/ignored or untracked files/);
      sh(join(inner, "sub"), "switch", "-q", "-c", "other");
      commit(join(inner, "sub"), "w.txt", "w\n");
      sh(join(inner, "sub"), "switch", "-q", "main");
      expect(await hidden(path)).toMatch(/work in \.claude\/worktrees\/agent\/sub inside it: .*on no branch of a remote/);
    });

    it.each<[string, RegExp, (inner: string) => void]>([
      ["a changed file", /uncommitted changes/, (inner) => write(join(inner, "README.md"), "mine\n")],
      ["a new file", /untracked files/, (inner) => write(join(inner, "new.txt"))],
      ["a commit on a detached HEAD", /detached HEAD/, (inner) => {
        sh(inner, "checkout", "-q", "--detach");
        commit(inner, "w.txt", "w\n");
      }],
      ["a repository in an ignored folder of its own", /on no branch of a remote/, (inner) => makeRepo(join(inner, "out/lib"))],
      ["an index git can't read", /couldn't check it/, (inner) => write(sh(inner, "rev-parse", "--path-format=absolute", "--git-path", "index"), "broken")],
      ["no .git left", /couldn't check it/, (inner) => rmSync(join(inner, ".git"))],
      ["a lock", /locked/, (inner) => sh(inner, "worktree", "lock", inner)],
    ])("is work with %s", async (_, why, change) => {
      const { path, inner } = nested();
      change(inner);
      const risk = await hidden(path);
      expect(risk).toMatch(why);
      expect(risk).toMatch(/^there may be work in \.claude\/worktrees\/agent(\/out\/lib)? inside it: /);
    });
  });
});

it.each(["report-Original.js", "report-2026-Dec.js", "shot-preview1.png", "shot-2026-W52.png"])(
  "protects %s through manual and automatic cleanup", async (name) => {
    let now = Date.now();
    const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => now } });
    commit(t.repo, ".gitignore", "out/\n");
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const path = t.thread(id)!.worktreePath!;
    const screenshot = name.endsWith(".png");
    const script = screenshot ? "index-D7IRt6Pp.js" : name;
    const html = `<script type="module" crossorigin src="./assets/${script}"></script>`;
    const index = write(join(path, "out/index.html"), html);
    if (screenshot) {
      write(join(path, "out/assets", script), `// See "./${name}"\n/* new URL("${name}", import.meta.url) */`);
      manifest(join(path, "out"), ["index.html", "assets/" + script]);
      expect(await hidden(path)).toBeNull();
    }
    const file = write(join(path, "out/assets", name), "personal");
    const reason = screenshot ? name : "out/index.html";
    await expect(t.backend.deleteThread(id, true)).rejects.toThrow(reason);
    await t.backend.settleThread(id);
    await expect(t.backend.removeDiskWorktree(path)).rejects.toThrow(reason);
    now += 4 * 24 * 3_600_000;
    await t.backend.sweepSettled();
    expect(t.thread(id)?.cleanupBlocked).toContain(reason);
    expect(readFileSync(index, "utf8")).toBe(html);
    expect(readFileSync(file, "utf8")).toBe("personal");
    if (screenshot) {
      renameSync(file, join(t.dir, "saved"));
      now += 3_600_000;
      await t.backend.sweepSettled();
      expect(t.thread(id)).toBeUndefined();
      expect(existsSync(path)).toBe(false);
    }
  },
);

it.each([true, false])("keeps hidden work through delete, automatic cleanup and disk cleanup (tracked ignore: %s)", async (tracked) => {
  let now = Date.now();
  const t = await makeProject({ backend: { sweepIntervalMs: 0, now: () => now } });
  commit(t.repo, ".gitignore", "node_modules/\ndist/\n" + (tracked ? ".env\n" : ""));
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
  await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  const path = t.thread(thread.id)!.worktreePath!;
  write(join(path, "node_modules/lib/index.js"));
  write(join(path, "dist/bundle.js"));
  write(join(path, "dist/bundle.js.map"));
  const file = write(join(path, tracked ? ".env" : "notes/plan.md"), "local\n");
  if (!tracked) write(join(path, "notes/.gitignore"), "*\n");
  const why = tracked ? /ignored or untracked files.*git status --ignored/ : /untracked notes\/\.gitignore/;

  await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(why);
  await t.backend.settleThread(thread.id);
  expect((await t.backend.listDiskWorktrees()).find((w) => w.thread?.id === thread.id)?.atRisk).toMatch(why);
  await expect(t.backend.removeDiskWorktree(path)).rejects.toThrow(why);
  now += 4 * 24 * 3_600_000;
  await t.backend.sweepSettled();
  expect(t.thread(thread.id)!.cleanupBlocked).toMatch(why);
  expect(readFileSync(file, "utf8")).toBe("local\n");
  expect(sh(path, "branch", "--show-current")).toBe(t.thread(thread.id)!.branch);

  if (tracked) {
    renameSync(file, join(t.dir, "saved"));
    now += 3_600_000;
    await t.backend.sweepSettled();
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  }
});
