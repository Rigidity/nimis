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
// With --fake, GitHub is a fake too (see fakeGitHub.ts): the demo repo's origin is a local bare
// repository that nimis takes for octo/demo, octo/demo#12 and #21 are open PRs, the fake agent opens,
// merges and closes PRs in it, and nimis checks linked PRs every 10 seconds rather than minutes.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
import { FakeGitHub } from "./fakeGitHub";
import { fakeRelauncher } from "./fakeRelaunch";
import { DEMO_PAGES, FakeBrowserHost } from "./fakeBrowser";
import { FakeRunner, readFakeTranscript, useFakeTranscriptFile } from "./fakeRunner";
import { FakeTitler } from "./fakeTitler";

const root = resolve(import.meta.dirname, "../..");
const { values: args } = parseArgs({
  options: {
    fake: { type: "boolean", default: process.env.NIMIS_FAKE_AGENT === "1" },
    "api-key": { type: "boolean", default: false },
    port: { type: "string", default: process.env.NIMIS_SANDBOX_PORT ?? "4791" },
    dir: { type: "string", default: process.env.NIMIS_SANDBOX_DIR ?? join(root, ".sandbox") },
  },
});
const dir = resolve(args.dir);
const port = Number(args.port);
mkdirSync(dir, { recursive: true });

// "localhost" can resolve to either IPv4 or IPv6, and another server holding the port on the
// other family would silently shadow the sandbox. Refuse to start if anything answers on either.
function portInUse(host: string): Promise<boolean> {
  return new Promise((resolveUse) => {
    const socket = connect({ host, port });
    socket.once("connect", () => (socket.destroy(), resolveUse(true)));
    socket.once("error", () => resolveUse(false));
  });
}
for (const host of ["127.0.0.1", "::1"]) {
  if (await portInUse(host)) {
    console.error(`Port ${port} is already in use on ${host}. Pick another with --port.`);
    process.exit(1);
  }
}

// Backend

const clients = new Set<ServerResponse>();
function emit(event: BackendEvent): void {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(data);
}

const store = new Store(join(dir, "nimis.db"));
const github = args.fake ? new FakeGitHub({ seed: true }) : undefined;
if (args.fake) useFakeTranscriptFile(join(dir, "fake-transcripts.json"));
// No Electron here to draw pages: the panel shows them in an iframe, and a stand-in answers the tools.
const browser = new FakeBrowserHost((threadId, state) => emit({ type: "browser-updated", threadId, state }));
const browseUrl = `http://127.0.0.1:${port}/browser-demo/`;
const backend = new Backend(
  store,
  emit,
  args.fake ? (thread, hooks) => new FakeRunner(thread, hooks, { plan: !args["api-key"], github, browseUrl }) : undefined,
  args.fake ? new FakeTitler() : undefined,
  github,
  { browser, imagesDir: join(dir, "images"), ...(args.fake ? { githubPollIntervalMs: 10_000, readTranscript: readFakeTranscript } : {}) },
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
    if (args.fake) {
      // An origin to fetch from that gh (here, the fake GitHub) would take for octo/demo.
      const origin = join(dir, "repos", "demo-origin.git");
      await git(dir, "clone", "-q", "--bare", repo, origin);
      await git(repo, "remote", "add", "origin", origin);
      await git(repo, "config", "remote.origin.gh-resolved", "octo/demo");
    }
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

  const demo = DEMO_PAGES[url.pathname];
  if (demo) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(demo);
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
  plugins: [
    ...rendererConfig.plugins,
    // The browser panel shows pages in an iframe here (the desktop app draws them natively), so the
    // sandbox's CSP lets frames load web pages. The app's own CSP is unchanged.
    {
      name: "nimis-sandbox-frames",
      transformIndexHtml: (html: string) => html.replace("default-src 'self';", "default-src 'self'; frame-src 'self' http: https:;"),
    },
  ],
  server: { middlewareMode: true, hmr: { server } },
  appType: "spa",
});

server.listen(port, "127.0.0.1", () => {
  console.log(`nimis sandbox: http://127.0.0.1:${port}`);
  console.log(`  agent: ${args.fake ? "fake (scripted, no tokens)" : "real Claude Code"}`);
  console.log(`  data:  ${dir}`);
  void backend.resumeInterrupted();
});

const shutdown = () => {
  backend.shutdown();
  for (const res of clients) res.end();
  void vite.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
