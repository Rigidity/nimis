// Helpers for tests that need real git repositories and a backend with the fake agent.
// Everything is created under the OS temp folder and never touches the user's own data.

import { type ChildProcess, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { vi } from "vitest";
import { NO_PROJECT, type BackendEvent, type Thread } from "@shared/types";
import { Backend, type BackendOptions } from "../main/backend";
import { migrationHash, MIGRATIONS, Store } from "../main/db";
import { fakeSignIn } from "../sandbox/fakeSignIn";
import { FakeRunner, type FakeRunnerOptions, readFakeTranscript, forkFakeSession } from "../sandbox/fakeRunner";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { fakeAskSide } from "../sandbox/fakeSideChat";
import { FakeTitler } from "../sandbox/fakeTitler";
import type { Titler } from "../main/titler";
import type { AgentRunner, RunnerHooks } from "../main/runner";
import type { MemorySystem } from "../main/machine";

/** The state a question is left in by "Ask back", which older versions had beside the answers. */
export const askBack = (backend: Backend, id: string, note: string, device?: string) =>
  backend.dashboard["record"]({ id, revision: 1 }, { kind: "ask-back", choice: null, note }, device);

/** Keep the backend in its running turn until the test lets the fake agent answer. */
export function holdNextTurn(runner: FakeRunner): () => void {
  const send = runner.send.bind(runner);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(runner, "send").mockImplementationOnce((...args) => {
    void gate.then(() => send(...args));
  });
  return release;
}

const identity = ["-c", "user.name=nimis test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false"];

const created: string[] = [];

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimis-test-"));
  created.push(dir);
  return dir;
}

// Read now: tests can change TMPDIR.
const runRoot = tmpdir();

/**
 * What `make` puts at the path it's given, made once per run and then copied: every test file needs
 * the same few, and a copy takes a fraction of the time. Workers that make one at once each make
 * their own, and the first to finish is the one that's kept.
 */
function template(name: string, make: (path: string) => void): string {
  const path = join(runRoot, "templates-" + name);
  if (existsSync(path)) return path;
  const made = join(tempDir(), name);
  make(made);
  try {
    renameSync(made, path);
  } catch (err) {
    if (!existsSync(path)) throw err;
  }
  return path;
}

/** Whether Nimis's folder guards tell names that differ only in case apart here: on Linux, with a case-sensitive temp folder. */
export const guardsTellCaseApart = process.platform === "linux" && !existsSync(join(tmpdir(), basename(tempDir()).toUpperCase()));

/**
 * Deletes every folder `tempDir()` made; called after each test file (see setup.ts). Work a test left
 * running can still be writing to one, so it's tried again for a moment, letting that work finish. A
 * folder that still can't be deleted is left, with a warning, for the end of the run (see tempRoot.ts).
 */
export async function removeTempDirs(): Promise<void> {
  for (const dir of created.splice(0)) {
    for (let triesLeft = 5; triesLeft; ) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (--triesLeft) await delay(100);
        else console.warn(`Couldn't delete the test folder ${dir}: ${(err as Error).message}`);
      }
    }
  }
}

/** The backends makeBackend made in this file. */
const backends: Backend[] = [];

/**
 * Stops the backends a test file left running, and waits for the git commands they were in the middle
 * of. Those would still be writing to the file's folders while removeTempDirs() deletes them. Called
 * after each test file (see setup.ts).
 */
export async function stopBackends(): Promise<void> {
  await Promise.all(backends.splice(0).map(async (backend) => {
    try {
      if (!backend["quitting"]) await backend.shutdown();
    } catch {
      // The test closed its database.
    }
    await Promise.all([backend.turnsRecorded(), backend.changesCounted()]);
  }));
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository with one commit on `main`. */
export function makeRepo(path: string): string {
  cpSync(template("repo", (repo) => {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const hooks = join(repo, ".git/hooks");
    for (const sample of readdirSync(hooks)) rmSync(join(hooks, sample));
    writeFileSync(join(repo, "README.md"), "hi\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "Initial commit");
  }), path, { recursive: true });
  return path;
}

/** A folder of local repositories that a test backend clones from as if they were on github.com (see CloneOptions.env). */
export function githubRemotes(dir: string) {
  const root = join(dir, "github");
  const path = (repo: string) => join(root, repo + ".git");
  return {
    env: { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" } as Record<string, string>,
    /** Makes "owner/repo" with one commit, and returns its folder. */
    create: (repo: string) => makeRepo(path(repo)),
    remove: (repo: string) => rmSync(path(repo), { recursive: true }),
  };
}

/** Commits a change to `file` in `repo`. */
export function commit(repo: string, file: string, content: string, message = `Change ${file}`): void {
  writeFileSync(join(repo, file), content);
  sh(repo, "add", file);
  sh(repo, "commit", "-qm", message);
}

/**
 * A user's clone of a remote: `origin` is a bare repository, and `clone` tracks it. `advanceOrigin`
 * pushes a new commit to origin from elsewhere, leaving the clone's local `main` behind.
 */
export function makeClone(dir: string) {
  const origin = join(dir, "origin.git");
  const seed = makeRepo(join(dir, "seed"));
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  const clone = join(dir, "clone");
  execFileSync("git", ["clone", "-q", origin, clone]);
  let n = 0;
  return {
    origin,
    clone,
    advanceOrigin() {
      commit(seed, `upstream-${++n}.txt`, `${n}\n`);
      sh(seed, "push", "-q", origin, "main");
    },
  };
}

/**
 * A setup script whose background child ignores SIGTERM. The child installs its trap before writing
 * its pid, so once the pid file has content the child is ready to be signalled.
 */
export function stubbornChildScript(pidFile: string): string {
  return `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' & wait`;
}

/** Waits for a pid file to be written and returns the pid in it. */
export async function waitForPid(pidFile: string): Promise<number> {
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the pid file");
  return Number(readFileSync(pidFile, "utf8"));
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Has nothing a process writes read until just after its exit is heard of, as can happen on a busy computer. */
export function readAfterExit(child: Pick<ChildProcess, "stdout" | "stderr" | "once">): void {
  const streams = [child.stdout!, child.stderr!];
  for (const stream of streams) {
    stream.pause();
    // Node itself reads what's left as soon as the process exits.
    stream.resume = () => stream;
  }
  child.once("exit", () => setImmediate(() => {
    for (const stream of streams) {
      delete (stream as Partial<typeof stream>).resume;
      stream.resume();
    }
  }));
}

/** What each waitFor in progress does to check again. */
const waiting = new Set<() => void>();
let lookingSoon = false;

/** Has every waitFor check again once the backend is done with the change it's in the middle of. */
function lookSoon(): void {
  if (lookingSoon || !waiting.size) return;
  lookingSoon = true;
  queueMicrotask(() => {
    lookingSoon = false;
    for (const look of [...waiting]) look();
  });
}

/**
 * Resolves once `check` is true. It's checked every 20 ms and after every event a test backend emits, so
 * a state that lasts less than that (a turn between two others, say) isn't missed, however busy the
 * machine. The test carries on before any timer fires, with the state still as it was.
 *
 * The time limit counts those 20 ms checks rather than the clock. After a stall longer than the limit
 * (a paused process, a starved CI runner) the first timer to fire would otherwise be the one that gives
 * up, ahead of the work that was due meanwhile.
 */
export async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  if (check()) return;
  await new Promise<void>((resolve, reject) => {
    let left = timeoutMs / 20;
    const settle = (error?: unknown) => {
      clearInterval(timer);
      waiting.delete(look);
      if (error) reject(error);
      else resolve();
    };
    const look = () => {
      try {
        if (check()) settle();
      } catch (err) {
        settle(err);
      }
    };
    const timer = setInterval(() => {
      look();
      if (waiting.has(look) && --left <= 0) settle(new Error(`Timed out waiting for ${what}`));
    }, 20);
    waiting.add(look);
  });
}

/**
 * Where a test's database is, copied from one that's had every migration run unless it's there already
 * (a restart). The copy's name has the migrations in it, since they can be edited during a watch run.
 */
function newDatabase(dir: string): string {
  const file = join(dir, "nimis.db");
  if (!existsSync(file)) copyFileSync(template(`${migrationHash(MIGRATIONS.join())}.db`, (path) => new Store(path)["db"].close()), file);
  return file;
}

/** Runs only the permission upgrade again on an up-to-date database, as if its threads predated it. */
export function rerunPermissionUpgrade(store: Store): void {
  const upgrade = MIGRATIONS.findIndex((m) => m.includes("askNimisTools"));
  store["db"].exec(`PRAGMA user_version=${upgrade}`);
  new Store(store.file, MIGRATIONS.slice(0, upgrade + 1))["db"].close();
  store["db"].exec(`PRAGMA user_version=${MIGRATIONS.length}`);
}

/** So that slots don't wait for this computer's own memory. */
const PLENTY: MemorySystem = { pressure: async () => "normal", available: async () => 1024 ** 4, resident: async () => new Map(), footprint: async () => new Map() };

/** A fresh backend (see makeBackend) with one project: a repository with one commit. */
export async function makeProject(options: BackendTestOptions = {}) {
  const dir = tempDir();
  const repo = makeRepo(join(dir, "repo"));
  const t = await makeBackend(dir, options);
  const project = await t.backend.addProject(repo);
  return { ...t, dir, repo, project };
}

/** How a test backend differs from the default: a scripted title model or GitHub, backend options, fake agent options. */
export interface BackendTestOptions {
  titler?: Titler;
  github?: FakeGitHub;
  backend?: BackendOptions;
  fake?: FakeRunnerOptions;
  /** Runs sessions with another runner than the fake agent (a Codex runner on a fake app server, say). */
  runner?: (thread: Thread, hooks: RunnerHooks) => AgentRunner;
  /** Called with every event the backend emits, after it's recorded in `events`. */
  onEvent?: (event: BackendEvent) => void;
}

/** Stops a backend but leaves the threads it was resuming listed, as a crash would: a clean quit clears them. */
export async function crash(t: { backend: Backend; store: Store }): Promise<void> {
  const resumed = t.store.getValue<string[]>("autoResumed");
  await t.backend.shutdown();
  t.store.setSetting("autoResumed", resumed);
}

/**
 * A backend on a fresh database, driven by the fake agent and the fake title model at 2% of their
 * normal delays. Pass `titler` to script the title model, and `fake` to change how the agent acts.
 * The default title model's calls cost nothing, so they don't move plan usage estimates. GitHub is a
 * fake one too, which isn't polled on a timer: tests call refreshLinks() themselves.
 */
export async function makeBackend(dir: string, options: BackendTestOptions = {}) {
  const titler = options.titler ?? new FakeTitler({ timeScale: 0.02, costUsd: 0 });
  const github = options.github ?? new FakeGitHub();
  const store = new Store(newDatabase(dir));
  const events: BackendEvent[] = [];
  /** The thread each session was started for, as the runner saw it (cwd, session id, mode). */
  const runnerThreads: Thread[] = [];
  /** Every session started, oldest first. */
  const runners: FakeRunner[] = [];
  // Saved unchecked: a test's project can be `dir` itself.
  store.setSetting("clonesDir", join(dir, "clones"));
  const backend = new Backend(store, (e) => {
    events.push(e);
    options.onEvent?.(e);
    lookSoon();
  }, (thread, hooks) => {
    runnerThreads.push(thread);
    if (options.runner) {
      const runner = options.runner(thread, hooks);
      if (runner instanceof FakeRunner) runners.push(runner);
      return runner;
    }
    const runner = new FakeRunner(thread, hooks, { timeScale: 0.02, github, ...options.fake });
    runners.push(runner);
    return runner;
  }, titler, github, { readTranscript: readFakeTranscript, sessionGone: () => false, forkSession: forkFakeSession, askSide: fakeAskSide(0.02), resumeGapMs: 10, githubPollIntervalMs: 0, devServerPollMs: 0, memoryTimer: false, memorySystem: PLENTY, countChangesOnStart: false, changesDelayMs: 20, watchBatchMs: 20, imagesDir: join(dir, "images"), accountsDir: join(dir, "accounts"), checkSignIn: fakeSignIn, clones: { env: githubRemotes(dir).env }, ...options.backend });
  backends.push(backend);
  await backend.updateSettings({ worktreesDir: join(dir, "worktrees"), branchPrefix: "test/" });
  return {
    store,
    backend,
    titler,
    github,
    events,
    runnerThreads,
    runners,
    runnersCreated: () => runnerThreads.length,
    thread: (id: string) => store.getThread(id),
    statusOf: (id: string) => store.getThread(id)?.status,
    /** The turn-ends stored for a thread, oldest first. */
    results: (id: string) => backend.getEvents(id).flatMap((e) => (e.event.kind === "turn-end" ? [e.event] : [])),
    /** Every status a thread changed to, in order (updates that keep its status, like marking it seen, aren't listed again). */
    statuses: (id: string) =>
      events
        .flatMap((e) => (e.type === "thread-updated" && e.thread.id === id ? [e.thread.status] : []))
        .filter((s, i, all) => i === 0 || all[i - 1] !== s),
    eventKinds: (id: string) => backend.getEvents(id).map((e) => e.event.kind),
    /** The thread's queued messages' texts, in order. */
    queued: (id: string) => backend.getQueue(id).items.map((m) => m.text),
    /** Sends a message to a busy thread and steers it into the running turn, as the queue's Steer does. */
    steer: (id: string, text: string) => {
      backend.sendMessage(id, text);
      const item = backend.getQueue(id).items.at(-1);
      if (!item || item.text !== text) throw new Error("The message wasn't queued; is the thread busy?");
      return backend.sendQueuedMessage(item.id, "steer");
    },
  };
}

/**
 * Makes a thread one of the private threads an earlier Nimis left, as the store holds it from the next
 * start on: withheld until the user answers for it. Nimis itself no longer makes them.
 */
export function withhold(store: Store, id: string): Thread {
  const db = store["db"];
  db.prepare("UPDATE threads SET privacy = 'private' WHERE id = ?").run(id);
  // Its messages never joined search, nor its usage and links the shared records, and its turns' changes weren't recorded.
  for (const table of ["message_text", "turn_usage", "thread_links", "turn_snapshots"]) db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(id);
  store["localIds"].add(id);
  const { assistant, projectId } = store.getThread(id)!;
  if (assistant) {
    db.prepare("UPDATE projects SET private_home = 1 WHERE id = ?").run(projectId);
    store["privateHomes"].add(projectId);
  }
  return store.getThread(id)!;
}

/** Inserts a withheld private thread (see withhold). */
export function insertPrivate(store: Store, thread: Parameters<Store["insertThread"]>[0]): Thread {
  store.insertThread({ ...thread, privacy: undefined });
  return withhold(store, thread.id);
}

/**
 * Rows as Nimis's former private window stored them (see privateFold.ts), for tests of the migration
 * and of the hidden-home gates that remain for rows it couldn't move. Nothing else makes them now.
 */
const legacyRow = { titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", worktreePath: null, branch: null,
  sessionId: null, provider: "claude", permissionMode: "auto", effort: "medium", costUsd: 0, error: null } as const;

/** One of the window's text chats, with its exchanges. */
export function legacyPrivateChat(store: Store, title: string, exchanges: [string, string][] = [], model = "claude-haiku-5-5"): Thread {
  const now = Date.now();
  const thread = insertPrivate(store, { ...legacyRow, id: crypto.randomUUID(), projectId: NO_PROJECT, title, cwd: "", model, createdAt: now, updatedAt: now });
  for (const [text, answer] of exchanges) {
    store.appendEvent(thread.id, { kind: "user", text, fromUser: true });
    store.appendEvent(thread.id, { kind: "reply", blocks: [{ type: "text", text: answer }] });
  }
  return thread;
}

/** One of the window's private assistants: a hidden home, its primary and optionally a manual memory. */
export function legacyPrivateAssistant(store: Store, name: string, model = "claude-haiku-5-5", memory?: string): Thread {
  const projectId = crypto.randomUUID();
  const now = Date.now();
  const path = join(dirname(store.file), "private-assistants", projectId);
  store.insertProject({ id: projectId, name, path, setupScript: "", createdAt: now, assistant: true });
  const thread = insertPrivate(store, { ...legacyRow, id: crypto.randomUUID(), projectId, assistant: true, title: name, cwd: path, model, createdAt: now, updatedAt: now });
  if (memory !== undefined) store.setSetting(`privateAssistantMemory:${thread.id}`, { assistantId: projectId, revision: crypto.randomUUID(), text: memory });
  return thread;
}

/** The commit a thread's PR is at, for a mark that says it was reviewed. Any one while GitHub hasn't said. */
export const liveHead = (backend: Backend, id: string, ref: string) =>
  backend.getThread(id)!.links.find((l) => l.ref === ref)?.pr?.head ?? "a".repeat(40);
