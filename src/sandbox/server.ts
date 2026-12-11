// Browser sandbox: runs the real nimis backend in plain Node and serves the renderer to an
// ordinary browser, so the UI can be driven by agent browsers without opening the Electron app.
//
//   npm run sandbox                 real Claude Code sessions (new threads default to Haiku)
//   npm run sandbox -- --fake       scripted fake agent (no tokens; see fakeRunner.ts)
//   npm run sandbox -- --fake --api-key   the fake acts like an API key login: no plan usage
//   npm run sandbox -- --port 4800 --dir .sandbox-other
//
// All state (database, demo repo, worktrees) lives in the --dir folder, .sandbox by default.
// Delete that folder to start over.
//
// Several sandboxes can run at once (agents in parallel worktrees each start one). Without --port
// the sandbox takes the first free port from 4791 up and prints its URL; with --port it insists on
// that one. Each data folder is locked to one sandbox, since two backends on one database and one
// set of worktrees would trample each other: a second sandbox needs its own --dir.

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createServer as createViteServer } from "vite";
import { rendererConfig, rendererRoot } from "../../renderer.vite";
import type { BackendEvent } from "@shared/types";
import { createHandlers } from "../main/api";
import { Backend, DEFAULT_SETTINGS } from "../main/backend";
import { Store } from "../main/db";
import { git } from "../main/git";
import { fakeRelauncher } from "./fakeRelaunch";
import { FakeRunner, readFakeTranscript, useFakeTranscriptFile } from "./fakeRunner";
import { FakeTitler } from "./fakeTitler";

const root = resolve(import.meta.dirname, "../..");
const DEFAULT_PORT = 4791;
const { values: args } = parseArgs({
  options: {
    fake: { type: "boolean", default: process.env.NIMIS_FAKE_AGENT === "1" },
    "api-key": { type: "boolean", default: false },
    port: { type: "string", default: process.env.NIMIS_SANDBOX_PORT },
    dir: { type: "string", default: process.env.NIMIS_SANDBOX_DIR ?? join(root, ".sandbox") },
  },
});
const dir = resolve(args.dir);
// A port that was asked for is used or the sandbox fails; otherwise it looks for a free one.
const fixedPort = args.port === undefined ? null : Number(args.port);
if (fixedPort !== null && !(Number.isInteger(fixedPort) && fixedPort > 0 && fixedPort < 65536)) {
  console.error(`Invalid port ${args.port}.`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });

// One sandbox per data folder. The lock holds the owner's pid and URL; a lock whose process is gone
// is stale (a crash or kill -9) and gets taken over. Creating it with "wx" makes two sandboxes
// starting together race on the file system rather than both winning.
const lockFile = join(dir, "sandbox.lock");
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
function lockDir(): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), { flag: "wx" });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let owner: { pid?: number; url?: string } = {};
    try {
      owner = JSON.parse(readFileSync(lockFile, "utf8"));
    } catch {
      // Unreadable or half written: the owner may still be writing it, so treat it as held.
    }
    if (typeof owner.pid === "number" && !alive(owner.pid)) {
      unlinkSync(lockFile);
      continue;
    }
    const where = owner.url ? ` at ${owner.url}` : "";
    console.error(`Another sandbox (pid ${owner.pid ?? "unknown"}) is already using ${dir}${where}.`);
    console.error("Use that one, or start this one with its own data folder: --dir .sandbox-<name>");
    if (owner.pid === undefined) console.error(`If no sandbox is running there, delete ${lockFile}.`);
    process.exit(1);
  }
  console.error(`Could not lock ${dir}; delete ${lockFile} if no sandbox is using it.`);
  process.exit(1);
}
lockDir();
process.on("exit", () => {
  try {
    if (JSON.parse(readFileSync(lockFile, "utf8")).pid === process.pid) unlinkSync(lockFile);
  } catch {
    // Already gone.
  }
});

// "localhost" can resolve to either IPv4 or IPv6, and another server holding the port on the
// other family would silently shadow the sandbox. Treat a port as taken if anything answers on either.
function portInUse(host: string, port: number): Promise<boolean> {
  return new Promise((resolveUse) => {
    const socket = connect({ host, port });
    socket.once("connect", () => (socket.destroy(), resolveUse(true)));
    socket.once("error", () => resolveUse(false));
  });
}
async function portFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1"]) if (await portInUse(host, port)) return false;
  return true;
}
if (fixedPort !== null && !(await portFree(fixedPort))) {
  console.error(`Port ${fixedPort} is already in use. Pick another with --port, or leave it out to use a free one.`);
  process.exit(1);
}

// Backend

const clients = new Set<ServerResponse>();
function emit(event: BackendEvent): void {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(data);
}

const store = new Store(join(dir, "nimis.db"));
if (args.fake) useFakeTranscriptFile(join(dir, "fake-transcripts.json"));
const backend = new Backend(
  store,
  emit,
  args.fake ? (thread, hooks) => new FakeRunner(thread, hooks, { plan: !args["api-key"] }) : undefined,
  args.fake ? new FakeTitler() : undefined,
  args.fake ? { readTranscript: readFakeTranscript } : {},
);

// Keep sandbox worktrees inside the sandbox folder unless the user changed the setting.
if (backend.getSettings().worktreesDir === DEFAULT_SETTINGS.worktreesDir) {
  await backend.updateSettings({ worktreesDir: join(dir, "worktrees"), branchPrefix: "sandbox/" });
}

// Real sessions here are for testing nimis, so default new threads to the cheapest model instead of
// the app's default. A thread can still pick another, and a sandbox default other than the app's is kept.
if (backend.getSettings().defaultModel === DEFAULT_SETTINGS.defaultModel) {
  await backend.updateSettings({ defaultModel: "claude-haiku-5-5" });
}

// First run: create a small demo repository and register it, so there's something to click on.
if (backend.listProjects().length === 0) {
  const repo = join(dir, "repos", "demo");
  if (!existsSync(join(repo, ".git"))) {
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "README.md"), "# demo\n\nA throwaway repository for the nimis sandbox.\n");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", ".");
    await git(repo, "-c", "user.name=nimis sandbox", "-c", "user.email=sandbox@localhost", "commit", "-qm", "Initial commit");
  }
  const project = await backend.addProject(repo);
  backend.updateProject(project.id, { setupScript: 'echo "Setting up $NIMIS_BRANCH"' });
}

// Only the fake sandbox can relaunch, and only pretend to (see fakeRelaunch.ts); the real one has nothing to relaunch.
const relauncher = args.fake ? fakeRelauncher(join(dir, "relaunch"), root, join(dir, "nimis.db"), (state) => emit({ type: "relaunch-updated", state })) : null;
const handlers = createHandlers(backend, {
  // Browsers can't open a native folder picker; the HTTP bridge asks for a path and calls addProjectAtPath.
  pickDirectory: async () => null,
  // Don't open Finder windows on the host from a test browser.
  openPath: async (path) => console.log(`[sandbox] openPath(${path}) ignored`),
  relaunch: relauncher ?? undefined,
});
const calls: Record<string, (...a: unknown[]) => unknown> = {
  ...(handlers as Record<string, (...a: unknown[]) => unknown>),
  addProjectAtPath: (path: unknown) => backend.addProject(resolve(String(path))),
};

// HTTP

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : [];
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? null));
}

// Vite is created after the HTTP server so hot reload can share its port (the CSP allows only 'self').
let vite: Awaited<ReturnType<typeof createViteServer>>;

const server = createHttpServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  const match = url.pathname.match(/^\/api\/call\/(\w+)$/);
  if (match) {
    const fn = calls[match[1]];
    if (req.method !== "POST" || !fn) return send(res, 404, { error: `Unknown API call ${match[1]}` });
    try {
      const params = await readJson(req);
      send(res, 200, await fn(...(Array.isArray(params) ? params : [params])));
    } catch (err) {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  vite.middlewares(req, res);
});

vite = await createViteServer({
  configFile: false,
  root: rendererRoot,
  ...rendererConfig,
  // Vite's dependency cache would otherwise be shared by every sandbox in this checkout.
  cacheDir: join(dir, "vite"),
  server: { middlewareMode: true, hmr: { server } },
  appType: "spa",
});

// Resolves false when the port was taken between checking it and listening (another sandbox starting
// at the same moment), so the search can move on.
function listen(port: number): Promise<boolean> {
  return new Promise((resolveListen, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (err.code === "EADDRINUSE") resolveListen(false);
      else reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen(true);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

let port: number | null = null;
for (const candidate of fixedPort !== null ? [fixedPort] : Array.from({ length: 100 }, (_, i) => DEFAULT_PORT + i)) {
  if ((fixedPort !== null || (await portFree(candidate))) && (await listen(candidate))) {
    port = candidate;
    break;
  }
}
if (port === null) {
  console.error(fixedPort !== null ? `Port ${fixedPort} is already in use.` : `No free port from ${DEFAULT_PORT} to ${DEFAULT_PORT + 99}.`);
  process.exit(1);
}
const url = `http://127.0.0.1:${port}`;
writeFileSync(lockFile, JSON.stringify({ pid: process.pid, url }));
console.log(`nimis sandbox: ${url}`);
console.log(`  agent: ${args.fake ? "fake (scripted, no tokens)" : "real Claude Code"}`);
console.log(`  data:  ${dir}`);
void backend.resumeInterrupted();

const shutdown = () => {
  backend.shutdown();
  for (const res of clients) res.end();
  void vite.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
