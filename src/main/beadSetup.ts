import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { BeadInit, BeadSetup, BeadSync, Project } from "@shared/types";
import { git as runGit, originUrls } from "./git";
import { findOnPath } from "./commands";

const execute = promisify(execFile);
const initializing = new Set<string>();

function file(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

// Symlink and case aliases of a checkout share both the lock and protected IDs.
export function beadStoreKey(path: string) {
  const stat = file(join(path, ".beads"));
  return stat ? stat.dev + ":" + stat.ino : path;
}

function inspectStore(dir: string): string | { prefix: string } | undefined {
  if (!file(dir)?.isDirectory()) return "Beads isn't initialized here. Use Project settings in the main checkout.";
  if (["redirect", "routes.jsonl", ".env", "http_target.json", "proxied_server_client_info.json"].some(name => file(join(dir, name))))
    return "Beads redirects, proxies, routes and .beads/.env overrides aren't supported. Use a standalone project.";
  // A clone can contain tracked metadata without the actual local database.
  const metadata = join(dir, "metadata.json");
  const entry = file(metadata);
  const incomplete = "Incomplete Beads setup. Inspect .beads and run bd doctor before continuing.";
  if (!entry?.isFile() || entry.size > 65536n) return incomplete;
  try {
    const info = JSON.parse(readFileSync(metadata, "utf8"));
    // Per-checkout locks require a standalone store.
    if (info.dolt_mode !== "embedded" || info.dolt_data_dir || info.dolt_team_server)
      return "Use a standalone local Beads database. Shared servers and custom data directories are unsupported.";
    const db = info.dolt_database;
    const data = join(dir, "embeddeddolt");
    if (typeof db !== "string" || !/^[a-zA-Z0-9_-]+$/.test(db)) return incomplete;
    if (!file(data) && info.backend === "dolt" && file(join(dir, "config.yaml"))?.isFile() && !file(join(dir, "dolt")))
      return { prefix: db };
    if (!file(data)?.isDirectory() ||
        !file(join(data, db))?.isDirectory() || !file(join(data, db, ".dolt"))?.isDirectory()) return incomplete;
  } catch {
    return incomplete;
  }
}

export function setupProblem(dir: string) {
  const result = inspectStore(dir);
  return typeof result === "object" ? "Incomplete Beads clone. Restore from origin in Project settings." : result;
}

// Opening settings only inspects the filesystem, even when access is off.
function inspectCheckout(project: Project): BeadSetup {
  const cli = findOnPath("bd");
  const root = project.path;
  const git = file(join(root, ".git"));
  if (!git?.isDirectory() || !file(root)?.isDirectory())
    return { cli, state: "unsupported", reason: "Use the main checkout with its own .git directory." };
  const checkout = git.dev + ":" + git.ino;
  if (initializing.has(checkout)) return { cli, state: "initializing" };
  const dir = join(root, ".beads");
  if (file(dir)) {
    const reason = inspectStore(dir);
    if (typeof reason === "object") return { cli, state: "clone", checkout, prefix: reason.prefix };
    return reason ? { cli, state: "unsupported", reason } : { cli, state: "initialized" };
  }
  const prefix = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32).replace(/-$/, "") || "task";
  return { cli, state: "available", checkout, prefix: /^\d/.test(prefix) ? "bd_" + prefix : prefix };
}

export function checkStore(project: Project) {
  const problem = setupProblem(join(project.path, ".beads"));
  if (problem) throw new Error(problem);
  if (initializing.size && inspectCheckout(project).state === "initializing") throw new Error("Beads setup is still running.");
}

export function beadEnv(root: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BEADS_|BD_|GIT_|DOLT_)/.test(key)));
  return { ...env, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    BD_NO_PUSH: process.env.BD_NO_PUSH, BD_DISABLE_METRICS: "1", BD_NO_REMOTE_ADOPT: "1", BD_DOLT_AUTO_PUSH: "false",
    BEADS_DIR: join(root, ".beads"), BD_ROUTING_MODE: "explicit", BD_ROUTING_DEFAULT: ".", GIT_TERMINAL_PROMPT: "0" };
}

// In 1.4.0 the identity check can consult config.local.yaml even when an
// environment override tells the main command to use embedded storage.
// Ask bd for the effective setting without masking it. Never start a server.
export async function checkStandalone(cli: string, root: string, signal?: AbortSignal) {
  let setting;
  try {
    const { stdout } = await execute(cli, ["config", "get", "dolt.shared-server", "--json", "--readonly", "--sandbox"],
      { cwd: root, env: beadEnv(root), timeout: 10000, signal });
    setting = JSON.parse(stdout);
  } catch {
    signal?.throwIfAborted();
    throw new Error("Could not confirm local Beads storage. Check bd 1.4.0 and your configuration.");
  }
  if (setting?.key !== "dolt.shared-server" || !["", "false"].includes(setting.value))
    throw new Error("Use a standalone local Beads database. Check the dolt.shared-server setting.");
}

function gitOptions(root: string) {
  return { env: beadEnv(root), timeout: 30000, maxBuffer: 1024 * 1024 };
}

function git(root: string, ...args: string[]) {
  return runGit(root, gitOptions(root), ...args);
}

// bd init without --stealth commits the user's index. Even stealth can
// remove a previously managed section from an existing .gitignore.
async function checkCheckout(root: string) {
  if (file(join(root, ".git/config.lock"))) throw new Error("Git configuration is locked. Check for a running Git operation before setup.");
  for (const path of [".git/config", ".git/info", ".git/info/exclude", ".gitignore", ".beads.gate.lock"]) {
    const entry = file(join(root, path));
    if (entry && !(path === ".git/info" ? entry.isDirectory() : entry.isFile() && entry.nlink === 1n))
      throw new Error("Check " + path + " before setup. Expected an ordinary file or directory.");
  }
  const ignore = join(root, ".gitignore");
  if (file(ignore) && (await readFile(ignore, "utf8")).includes("# Beads / Dolt files (added by bd init)"))
    throw new Error("Found previous Beads rules in .gitignore. Inspect the existing setup first.");
  if (await git(root, "rev-parse", "--is-inside-work-tree") !== "true" ||
      await git(root, "rev-parse", "--show-prefix") || await git(root, "ls-files", "--", ".beads"))
    throw new Error("Use a main checkout without tracked Beads files.");
}

export async function beadSetup(project: Project) {
  const status = inspectCheckout(project);
  if (status.state !== "clone") return status;
  try {
    return { ...status, destination: await origin(project.path) };
  } catch {
    return { cli: status.cli, state: "unsupported" as const, reason: "Check the Git origin before restoring this Beads clone." };
  }
}

function remoteHistory(root: string, target: string) {
  return git(root, "ls-remote", "--refs", "--", target, "refs/dolt/data").catch(() => {
    throw new Error("Cannot reach the project remote. Check your connection and Git access.");
  });
}

const sharedFiles = [".gitignore", "README.md", "config.yaml", "metadata.json", "issues.jsonl", "hooks"];

function ignoredPaths(root: string, ...paths: string[]) {
  return git(root, "check-ignore", "--", ...paths).catch(error => {
    if (error.code === 1) return "";
    throw error;
  });
}

async function checkSharedFiles(root: string, hooks: string[] = []) {
  const ignored = await ignoredPaths(root, ...sharedFiles.map(name => ".beads/" + name), ".beads/hooks/", ...hooks.map(name => ".beads/hooks/" + name));
  if (ignored) throw new Error("Git ignores team files. Review .gitignore and .git/info/exclude before setup: " + ignored);
}

async function excludeGateLock(root: string) {
  const lock = ".beads.gate.lock";
  if (await ignoredPaths(root, lock)) return;
  const info = join(root, ".git/info");
  const exclude = join(info, "exclude");
  const entry = file(exclude);
  if ((file(info) && !file(info)?.isDirectory()) || (entry && (!entry.isFile() || entry.nlink !== 1n)))
    throw new Error("Check .git/info/exclude before setup.");
  await mkdir(info, { recursive: true });
  await appendFile(exclude, "\n/.beads.gate.lock\n");
  if (!await ignoredPaths(root, lock)) throw new Error("Check conflicting Git rules for .beads.gate.lock.");
}

// Run non-stealth init (which commits) or bootstrap (which otherwise trusts
// repository routing and can silently import JSONL) in an isolated Git repo.
async function sharedSetup(root: string, home: string, cli: string, prefix: string, target: string | undefined, check: () => void) {
  const stage = join(home, "stage");
  await mkdir(stage);
  const env = { ...beadEnv(stage), BD_NO_PUSH: "1", BD_BACKUP_ENABLED: "false",
    GIT_AUTHOR_NAME: "Setup", GIT_AUTHOR_EMAIL: "setup@example.invalid",
    GIT_COMMITTER_NAME: "Setup", GIT_COMMITTER_EMAIL: "setup@example.invalid",
    ...target ? {} : { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } };
  const options = { cwd: stage, env, timeout: 90000 };
  await execute("git", ["init", "--template="], options);
  const source = join(stage, ".beads");
  const dest = join(root, ".beads");
  if (target) {
    const tracked = await git(root, "ls-files", "--", ".beads/metadata.json", ".beads/config.yaml");
    if (tracked !== ".beads/config.yaml\n.beads/metadata.json" || await origin(root) !== target)
      throw new Error("Expected tracked Beads configuration and the reviewed Git origin.");
    const history = await remoteHistory(root, target);
    if (!history) throw new Error("Cannot find Beads history at origin. Check access or run bd doctor. JSONL exports may be stale.");
    await mkdir(source, { mode: 0o700 });
    await writeFile(join(source, "metadata.json"), JSON.stringify({ backend: "dolt", database: "dolt", dolt_mode: "embedded", dolt_database: prefix }));
    await writeFile(join(source, "config.yaml"), "sync:\n    remote: " + JSON.stringify("git+" + target) + "\n");
    await execute(cli, ["bootstrap", "--yes", "--sandbox"], options).catch(() => {
      throw new Error("Could not restore Beads. Check bd and Git access to origin.");
    });
    checkDataRef(stage, "origin", "git+" + target);
  } else {
    await execute(cli, ["init", "--non-interactive", "--role=maintainer", "--sandbox", "--prefix=" + prefix], options).catch(() => {
      throw new Error("Could not generate shared Beads files. Check bd 1.4.0.");
    });
    await writeFile(join(source, "config.yaml"), "\nexport:\n    auto: true\n", { flag: "a" });
    await writeFile(join(source, "issues.jsonl"), "");
  }
  const problem = setupProblem(source);
  if (problem) throw new Error(problem);
  check();
  const copy = (name: string) => cp(join(source, name), join(dest, name), { recursive: true, force: false, errorOnExist: true });
  if (!target) {
    await checkCheckout(root);
    const hooks = await readdir(join(source, "hooks"));
    await checkSharedFiles(root, hooks);
    check();
    for (const hook of hooks) await chmod(join(source, "hooks", hook), 0o644);
    await excludeGateLock(root);
    await mkdir(dest, { mode: 0o700 });
    for (const name of sharedFiles) await copy(name);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      if (!file(join(root, name)) && !await git(root, "ls-files", "--", name))
        await writeFile(join(root, name), await readFile(join(stage, name)), { flag: "wx" });
    }
  }
  const ignored = await ignoredPaths(root, ".beads/embeddeddolt/");
  if (!ignored) throw new Error("Check .beads/.gitignore before installing the local database.");
  if (target) check();
  // Keep interrupted copies outside the worktree. The store only becomes
  // visible to bd when the entire directory is in place.
  const incoming = await mkdtemp(join(root, ".git/nimis-beads-"));
  try {
    const data = join(incoming, "embeddeddolt");
    await cp(join(source, "embeddeddolt"), data, { recursive: true });
    // bd normalizes hyphens in the database name but preserves them in issue IDs.
    const pending = inspectStore(dest);
    const metadata = JSON.parse(await readFile(join(source, "metadata.json"), "utf8"));
    if (typeof pending !== "object" || pending.prefix !== metadata.dolt_database) throw new Error("Beads setup changed during installation.");
    if (target) {
      await excludeGateLock(root);
      check();
    }
    await rename(data, join(dest, "embeddeddolt"));
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
}

export async function initializeBeads(project: () => Project, confirmation: BeadInit) {
  const current = inspectCheckout(project());
  const restore = confirmation?.mode === "restore";
  if (current.state !== "available" && current.state !== "clone" || restore !== (current.state === "clone")) throw new Error("Beads setup is unavailable or already started. Check setup again.");
  const { checkout, prefix, cli } = current;
  if (!cli) throw new Error("Cannot find bd. Install Beads first.");
  if (confirmation?.confirmed !== true || confirmation.checkout !== checkout || confirmation.prefix !== prefix)
    throw new Error("Checkout changed. Review setup again.");
  // bd compares BEADS_DIR with its physical working directory to decide
  // whether to add local excludes. These differ under /var on macOS.
  const root = realpathSync(project().path);
  initializing.add(checkout);
  try {
    if (!restore) await checkCheckout(root);
    else if (!confirmation.destination || confirmation.destination !== await origin(root)) throw new Error("Review the Git origin again.");
    if (confirmation.mode === "shared") await checkSharedFiles(root);
    // Ignore user-level bd defaults, in particular sync.remote, during local setup.
    const home = await mkdtemp(join(tmpdir(), "nimis-beads-"));
    try {
      const env = { ...beadEnv(root), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const { stdout } = await execute(cli, ["--version"], { cwd: home, env, timeout: 5000 });
      if (!/^bd version 1\.4\.0(?:\s|$)/.test(stdout)) throw new Error("In-app setup requires bd 1.4.0. Check your Beads installation.");
      const check = () => {
        const repo = file(join(project().path, ".git"));
        const dir = join(root, ".beads");
        const existing = restore && inspectStore(dir);
        if (realpathSync(project().path) !== root || !repo?.isDirectory() || repo.dev + ":" + repo.ino !== checkout ||
            (restore ? typeof existing !== "object" || existing.prefix !== prefix : file(dir)))
          throw new Error("Checkout or Beads setup changed. Check setup again.");
      };
      check();
      if (restore || confirmation.mode === "shared")
        return await sharedSetup(root, home, cli, prefix, restore ? confirmation.destination : undefined, check);
      try {
        await execute(cli, ["init", "--non-interactive", "--stealth", "--role=maintainer", "--skip-hooks", "--skip-agents", "--sandbox", "--prefix=" + prefix],
          { cwd: root, env, timeout: 60000 });
      } catch {
        throw new Error("Beads setup failed. Check write access and inspect .beads and local Git settings for partial changes before retrying.");
      }
      // bd warns but can still exit successfully if the local role write fails.
      if (await git(root, "config", "--local", "--get", "beads.role").catch(() => "") !== "maintainer")
        throw new Error("Partial setup. Could not confirm the maintainer role. Check local Git configuration.");
      // A higher-priority .gitignore negation can override info/exclude.
      const local = [".beads", ".beads/config.yaml", ".beads/metadata.json"];
      const ignored = await ignoredPaths(root, ...local);
      if (ignored !== local.join("\n"))
        throw new Error("Partial setup. Check Git ignore rules before staging changes. Beads files may be visible to Git.");
      const problem = setupProblem(join(root, ".beads"));
      if (problem) throw new Error(problem);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  } finally {
    initializing.delete(checkout);
  }
}

// Show exactly one credential-free destination. Never send a remote URL
// supplied by the renderer to Git or bd.
function destination(url: string) {
  // On a generic SSH server an SCP path is home-relative, while an SSH
  // URL is absolute. Only translate the hosted GitHub owner/repo form.
  if (/^git@github\.com:[\w-]+\/[\w.-]+$/.test(url)) return "ssh://" + url.replace(":", "/");
  if (/^https:\/\/[\w.-]+(:\d+)?\/[\w./-]+$/.test(url) ||
      /^ssh:\/\/git@[\w.-]+(:\d+)?\/[\w./-]+$/.test(url)) return url;
  if (/^(file:\/\/)?\/[\w./-]+$/.test(url)) return url.startsWith("/") ? "file://" + url : url;
  throw new Error("Use HTTPS, an explicit ssh://git@host/path origin, GitHub SSH or a local Git path.");
}

async function origin(root: string) {
  const urls = await originUrls(root, gitOptions(root)).catch(() => {
    throw new Error("Add a Git origin to this checkout to use sync.");
  });
  const target = destination(urls[0]);
  // The Git-backed database uses its own clone. A pushInsteadOf rule
  // can match the normalized ssh:// URL without matching the SCP origin.
  const rules = await git(root, "config", "--null", "--get-regexp", "^url\\..*\\.(push)?insteadof$").catch(error => {
    if (error.code === 1) return ""; // No matching configuration.
    throw new Error("Could not check Git URL rewrites.");
  });
  const rewritten = rules.split("\0").some(rule => rule && target.startsWith(rule.slice(rule.indexOf("\n") + 1)));
  if (urls.length !== 2 || urls[0] !== urls[1] || rewritten || await git(root, "ls-remote", "--get-url", "--", target) !== target)
    throw new Error("Sync requires a single matching fetch and push destination without URL rewrites.");
  return target;
}

const remotes = z.array(z.object({ name: z.string(), url: z.string(), sql_url: z.string().optional(), status: z.string().optional() }));

// bd 1.4.0 remote list omits git_ref. Check the stored destination too,
// otherwise a matching URL could still publish onto a code branch.
function checkDataRef(root: string, name: string, url: string) {
  try {
    const dir = join(root, ".beads");
    const { dolt_database } = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8"));
    if (typeof dolt_database === "string" && /^[a-zA-Z0-9_-]+$/.test(dolt_database)) {
      const path = join(dir, "embeddeddolt", dolt_database, ".dolt", "repo_state.json");
      const entry = file(path);
      if (entry?.isFile() && entry.size < 1048576n) {
        const remote = JSON.parse(readFileSync(path, "utf8")).remotes[name];
        if (remote?.url === url && remote.name === name && remote.params &&
            [undefined, "refs/dolt/data"].includes(remote.params.git_ref)) return;
      }
    }
  } catch { /* Missing or unreadable remote state is unsafe to sync. */ }
  throw new Error("Cannot confirm the default Beads data ref. Check the remote in bd. Custom branches are unsupported.");
}

export async function syncProject(project: () => Project, confirmation?: BeadSync & { confirmed: true }): Promise<BeadSync> {
  const first = project();
  const root = first.path;
  const cli = findOnPath("bd");
  if (!cli) throw new Error("Install bd before syncing.");
  const store = beadStoreKey(root);
  const check = () => {
    const current = project();
    checkStore(current);
    if (current.path !== root || beadStoreKey(current.path) !== store)
      throw new Error("Beads database changed. Review setup again.");
  };
  const command = async (args: string[], message: string) => {
    check();
    await checkStandalone(cli, root);
    check();
    try {
      const { stdout } = await execute(cli, [...args, "--json", "--sandbox"], { cwd: root, env: beadEnv(root), timeout: 60000 });
      return stdout;
    } catch (err) {
      if (args[0] === "sync" && (err as { code?: number }).code === 2)
        throw new Error("Beads found conflicting changes. Resolve them in bd before syncing again.");
      throw new Error(message);
    }
  };
  check();
  const target = await origin(root);
  const url = "git+" + target;
  const remoteName = async () => {
    const output = await command(["dolt", "remote", "list", "--readonly"], "Unable to check Beads remotes. Check bd and the local database.");
    const rows = remotes.parse(JSON.parse(output));
    if (!rows.length) return undefined;
    const [row] = rows;
    if (rows.length !== 1 || !(row.name === "origin" || row.name === "nimis") || row.url !== url || (row.sql_url && row.sql_url !== url) || (row.status && row.status !== "ok"))
      throw new Error("Existing Beads remotes differ from this project’s origin. Review them with bd dolt remote list.");
    checkDataRef(root, row.name, url);
    return row.name;
  };
  const remote = await remoteName();
  const status = { destination: target, connected: !!remote, store };
  if (!confirmation) return status;
  if (confirmation.confirmed !== true || confirmation.destination !== target || confirmation.store !== store || confirmation.connected !== status.connected)
    throw new Error("Sync settings changed. Review the destination again.");
  check();
  const history = await remoteHistory(root, target);
  if (!status.connected) {
    if (history) throw new Error("This remote already has Beads data. Reconcile the two databases with bd before connecting.");
    // bd 1.4.0 writes and commits config.yaml (including unrelated staged
    // files) for a remote named origin. A named remote stays in the database.
    await command(["dolt", "remote", "add", "nimis", url, "--allow-git-origin"], "Could not connect Beads. Check Git access and refresh setup.");
  }
  const name = remote ?? "nimis";
  if (await remoteName() !== name || await origin(root) !== target) throw new Error("Sync destination changed. Check Beads remotes.");
  const failure = "Sync failed. Check Git access and bd status. Changes may have been applied. Refresh before retrying.";
  if (history) {
    const result = await command(["sync", "--remote", name], failure);
    const outcome = JSON.parse(result);
    if (outcome?.push_skipped) throw new Error("Pulled tasks, but Beads disabled publishing (no-push). Local changes were not shared.");
    if (outcome?.status !== "ok" || outcome.pushed !== true || outcome.pulled !== true) throw new Error(failure);
  } else {
    const result = await command(["dolt", "push", "--remote", name, "--no-adopt"], failure);
    if (result.includes("skipping push")) throw new Error("Beads disabled publishing (no-push). Local changes were not shared.");
    if (!result.includes("Push complete.")) throw new Error(failure);
  }
  return { ...status, connected: true };
}
