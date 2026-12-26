// Browser sandbox: runs the real nimis backend in plain Node and serves the renderer to an
// ordinary browser, so the UI can be driven by agent browsers without opening the Electron app.
//
//   pnpm run sandbox                 real Claude Code sessions (new threads default to Haiku)
//   pnpm run sandbox --fake       scripted fake agent (no tokens; see fakeRunner.ts)
//   pnpm run sandbox --fake-github   real sessions, with the fake GitHub's made-up issues and PRs
//   pnpm run sandbox --fake --api-key   the fake acts like an API key login: no plan usage
//   pnpm run sandbox --fake --speech-fail   voice input's model fails to download (see fakeSpeech.ts)
//   pnpm run sandbox --fake --speech-missing   voice input acts as if whisper.cpp isn't installed
//   pnpm run sandbox --fake --read-aloud-fail   Read aloud's model fails to download (see fakeReadAloud.ts)
//   pnpm run sandbox --port 4800 --dir .sandbox-other
//   pnpm run sandbox --keep-alive   don't stop after 30 unused minutes (see idle.ts)
//
// All state (database, demo repo, worktrees) lives in the --dir folder, .sandbox by default.
// Delete that folder to start over.
//
// Several sandboxes can run at once (agents in parallel worktrees each start one). Without --port
// the sandbox takes the first free port from 4791 up and prints its URL; with --port it insists on
// that one. Each data folder is locked to one sandbox, since two backends on one database and one
// set of worktrees would trample each other: a second sandbox needs its own --dir (see instance.ts).
//
// With --fake, GitHub is a fake too (see fakeGitHub.ts): the demo repo's origin is a local bare
// repository that nimis takes for octo/demo, octo/demo#12 and #21 are open PRs, the fake agent opens,
// merges and closes PRs in it, and nimis checks linked PRs every 10 seconds rather than minutes.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createServer as createViteServer } from "vite";
import { rendererConfig, rendererRoot } from "../../renderer.vite";
import { localEvent } from "@shared/privacy";
import type { BackendEvent, ReadAloudState, SpeechState } from "@shared/types";
import { createHandlers } from "../main/api";
import { Backend, DEFAULT_SETTINGS } from "../main/backend";
import { Store } from "../main/db";
import { git } from "../main/git";
import { readPlanUsage } from "../main/providers";
import { eventData, openEventStream, sendJson, serveCall } from "../main/httpApi";
import { RemoteAccess, type CallTable } from "../main/remote";
import { FakeGitHub } from "./fakeGitHub";
import { fakeRelauncher } from "./fakeRelaunch";
import { DEMO_PAGES, FakeBrowserHost } from "./fakeBrowser";
import { FakeRunner, forkFakeSession, readFakeTranscript, useFakeTranscriptFile } from "./fakeRunner";
import { fakeAskSide } from "./fakeSideChat";
import { defaultLimits } from "../main/commandMemory";
import { FakeTitler } from "./fakeTitler";
import { FakeSpeech } from "./fakeSpeech";
import { FakeReadAloud } from "./fakeReadAloud";
import { KokoroReadAloud } from "../main/readAloud";
import { WhisperCppSpeech } from "../main/speech";
import { stopWhenIdle } from "./idle";
import { listenOnFreePort, lockFolder, portFree } from "./instance";

const root = resolve(import.meta.dirname, "../..");
const DEFAULT_PORT = 4791;
// pnpm passes on the `--` npm used to need before arguments, after the script's own `--fake`, say. It
// would end the options here.
const argv = process.argv.slice(2).filter((arg) => arg !== "--");
const { values: args } = parseArgs({
  args: argv,
  options: {
    fake: { type: "boolean", default: process.env.NIMIS_FAKE_AGENT === "1" },
    "fake-github": { type: "boolean", default: false },
    "desktop-loopback": { type: "boolean", default: false },
    "api-key": { type: "boolean", default: false },
    "speech-fail": { type: "boolean", default: false },
    "speech-missing": { type: "boolean", default: false },
    "read-aloud-fail": { type: "boolean", default: false },
    "keep-alive": { type: "boolean", default: false },
    // How many MB a command may use before it's ended, to see that without filling up this computer.
    "memory-limit": { type: "string" },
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
/** The most memory one command may use, or 0 to go by this computer's. */
const memoryLimit = Number(args["memory-limit"] ?? 0) * 1024 ** 2;
if (args["memory-limit"] !== undefined && !(memoryLimit > 0)) {
  console.error(`Invalid memory limit ${args["memory-limit"]}.`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });

// One sandbox per data folder: two backends on one database and one set of worktrees would trample each other.
const folder = lockFolder(dir);
if ("owner" in folder) {
  const { owner } = folder;
  // The URL is recorded once the other sandbox is listening, a few seconds after it takes the folder.
  const where = owner.url ? ` at ${owner.url}` : " and is still starting; run this again in a few seconds for its URL";
  console.error(`Another sandbox (pid ${owner.pid ?? "unknown"}) is already using ${dir}${where}.`);
  console.error(`Use that one, or give this one its own data folder: pnpm run sandbox${args.fake ? ":fake" : ""} --dir .sandbox-<name>`);
  process.exit(1);
}
const { lock } = folder;
process.on("exit", () => lock.release());

if (fixedPort !== null && !(await portFree(fixedPort))) {
  console.error(`Port ${fixedPort} is already in use. Pick another with --port, or leave it out to use a free one.`);
  process.exit(1);
}

// Backend

const clients = new Set<ServerResponse>();
function emit(event: BackendEvent): void {
  // As in the app: private threads waiting for an answer are withheld from the window too.
  if (localEvent(event, store)) return;
  const data = eventData(event);
  for (const res of clients) res.write(data);
  remote.broadcast(event);
}

const store = new Store(join(dir, "nimis.db"));
/** Set once the sandbox is listening, unless --keep-alive. */
let idle: ReturnType<typeof stopWhenIdle> | undefined;
// Remote access, as in the app (off until turned on in Settings), serving this sandbox's UI through Vite.
// It keeps its settings in the sandbox's database, so it's tried out without touching the app's.
const remote = new RemoteAccess({
  store,
  peer: (...args): Promise<unknown> => backend.desktops.receive(...args),
  serveApp: (req, res) => vite.middlewares(req, res),
  onChange: (state) => emit({ type: "remote-access-updated", state }),
  voice: (text, signal, from) => {
    idle?.used();
    return backend.askAssistant(text, { signal, from });
  },
  proposal: (id) => backend.remoteProposal(id),
  approvalThread: (id) => backend.approvalThread(id),
});
const github = args.fake || args["fake-github"] ? new FakeGitHub({ seed: true }) : undefined;
if (args.fake) useFakeTranscriptFile(join(dir, "fake-transcripts.json"));
// No Electron here to draw pages: the panel shows them in an iframe, and a stand-in answers the tools.
// The fake agent browses this sandbox's own demo pages; runners are only made once it's listening, so `url` is set.
const browser = new FakeBrowserHost((threadId, state) => emit({ type: "browser-updated", threadId, state }));
// Only the fake sandbox can relaunch, and only pretend to (see fakeRelaunch.ts); the real one has nothing to relaunch.
const relauncher = args.fake ? fakeRelauncher(join(dir, "relaunch"), root, join(dir, "nimis.db"), (state) => emit({ type: "relaunch-updated", state })) : undefined;
/** With the fake agent, phone notifications are logged here rather than sent to ntfy. */
const logNotification: typeof fetch = async (url, init) => {
  console.log(`nimis sandbox: notification for ${String(url)}: ${String(init?.body)}`);
  return new Response("{}", { status: 200 });
};

const backend = new Backend(
  store,
  emit,
  args.fake ? (thread, hooks) => new FakeRunner(thread, hooks, { plan: !args["api-key"], github, browseUrl: `${url}/browser-demo/` }) : undefined,
  args.fake ? new FakeTitler({ headlines: true }) : undefined,
  github,
  { browser, desktopLoopback: args["desktop-loopback"], imagesDir: join(dir, "images"), dataDir: dir, runDir: join(dir, "relaunch"), relauncher, desktopUpdates: relauncher, ...(memoryLimit && { memoryLimits: defaultLimits(memoryLimit / defaultLimits(1).hard) }), ...(args.fake ? { githubPollIntervalMs: 10_000, assistantUpdatesPollMs: 10_000, readTranscript: readFakeTranscript, sessionGone: () => false, forkSession: forkFakeSession, askSide: fakeAskSide(), findAgent: () => "fake agent", fetch: logNotification } : { usageReader: readPlanUsage }) },
);

// Keep sandbox worktrees inside the sandbox folder unless the user changed the setting.
if (backend.getSettings().worktreesDir === DEFAULT_SETTINGS.worktreesDir) {
  await backend.updateSettings({ worktreesDir: join(dir, "worktrees"), branchPrefix: "sandbox/" });
}

// Likewise clones, which would otherwise go to the user's own folder.
if (backend.getSettings().clonesDir === DEFAULT_SETTINGS.clonesDir) await backend.updateSettings({ clonesDir: join(dir, "clones") });

// Real sessions here are for testing nimis, so default new threads to the cheapest model instead of
// the app's default. A thread can still pick another, and a sandbox default other than the app's is kept.
if (backend.getSettings().defaultModel === DEFAULT_SETTINGS.defaultModel) {
  await backend.updateSettings({ defaultModel: "claude-haiku-5-5" });
}

// Agents drive sandboxes in nimis's own browser, where the chime for every fake turn that finishes
// plays out loud while the user is busy elsewhere (a scripted run can finish dozens a minute). So each
// start turns it off; turn it back on in Settings to test it.
if (backend.getSettings().alertSound) await backend.updateSettings({ alertSound: false });

// First run: create a small demo repository and register it, so there's something to click on.
if (backend.listProjects().length === 0) {
  const repo = join(dir, "repos", "demo");
  if (!existsSync(join(repo, ".git"))) {
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "README.md"), "# demo\n\nA throwaway repository for the nimis sandbox.\n");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", ".");
    await git(repo, "-c", "user.name=nimis sandbox", "-c", "user.email=sandbox@localhost", "commit", "-qm", "Initial commit");
    if (github) {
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

// The fake sandbox pretends to transcribe; the real one runs whisper.cpp, with its models in the data folder.
const emitSpeech = (state: SpeechState) => emit({ type: "speech-updated", state });
const speech = args.fake
  ? new FakeSpeech(emitSpeech, undefined, args["speech-missing"] ? "missing" : args["speech-fail"] ? "fail" : null)
  : new WhisperCppSpeech({ modelsDir: join(dir, "models"), emit: emitSpeech });
// Likewise Read aloud: a tone in the fake sandbox, Kokoro in the real one.
const emitReadAloud = (state: ReadAloudState) => emit({ type: "read-aloud-updated", state });
const readAloud = args.fake
  ? new FakeReadAloud(emitReadAloud, undefined, args["read-aloud-fail"])
  : new KokoroReadAloud({ modelsDir: join(dir, "models", "read-aloud"), emit: emitReadAloud });
const handlers = createHandlers(backend, {
  codexModels: args.fake ? async () => [
    { value: "gpt-6.4-astra", label: "GPT-6.4-Astra" },
    { value: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    { value: "gpt-6-luna", label: "GPT-6-Luna" },
  ] : undefined,
  // Browsers can't open a native folder picker; the HTTP bridge asks for a path and passes it to addProject.
  pickDirectory: async () => null,
  // Don't open Finder windows on the host from a test browser.
  openPath: async (path) => console.log(`[sandbox] openPath(${path}) ignored`),
  // Nor editors and terminals.
  launch: async (command) => console.log(`[sandbox] ${command.file} ${command.args.join(" ")} ignored`),
  relaunch: relauncher,
  speech,
  readAloud,
  remote,
});
// Paired devices' calls come through here too, so each counts as using the sandbox (see stopWhenIdle).
const calls = Object.fromEntries(
  Object.entries(handlers as Record<string, (...a: unknown[]) => unknown>).map(([name, fn]) => [name, (...a: unknown[]) => {
    idle?.used();
    return fn(...a);
  }]),
);

// HTTP

// Vite is created after the HTTP server so hot reload can share its port (the CSP allows only 'self').
let vite: Awaited<ReturnType<typeof createViteServer>>;

const server = createHttpServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/api/events") {
    openEventStream(req, res, () => clients.delete(res));
    clients.add(res);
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
    if (req.method !== "POST" || !fn) return sendJson(res, 404, { error: `Unknown API call ${match[1]}` });
    return serveCall(req, res, fn);
  }

  vite.middlewares(req, res);
});

vite = await createViteServer({
  configFile: false,
  root: rendererRoot,
  ...rendererConfig,

  // Vite's dependency cache would otherwise be shared by every sandbox in this checkout.
  cacheDir: join(dir, "vite"),
  plugins: [
    ...rendererConfig.plugins,
    {
      name: "nimis-local-origin",
      // Only the sandbox's own page asks about private threads. Paired devices get the same HTML from
      // another origin, and the remote API refuses them anyway.
      transformIndexHtml: (html: string) => html.replace("<head>", `<head><meta name="nimis-local-origin" content="${url}">`),
    },
    // The browser panel shows pages in an iframe here (the desktop app draws them natively), so the
    // sandbox's CSP lets frames load web pages. The app's own CSP is unchanged.
    {
      name: "nimis-sandbox-frames",
      // Keeps the app's own blob: frames (file previews).
      transformIndexHtml: (html: string) => {
        if (!html.includes("frame-src blob:;")) throw new Error("The sandbox expects index.html's CSP to have frame-src blob:.");
        return html.replace("frame-src blob:;", "frame-src 'self' http: https: blob:;");
      },
    },
  ],
  server: { middlewareMode: true, hmr: { server } },
  appType: "spa",
});

// Resolves false when the port was taken after it was checked, so the search can move on.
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

const candidates = fixedPort !== null ? [fixedPort] : Array.from({ length: 100 }, (_, i) => DEFAULT_PORT + i);
const port = await listenOnFreePort(candidates, listen);
if (port === null) {
  console.error(fixedPort !== null ? `Port ${fixedPort} is already in use.` : `No free port from ${DEFAULT_PORT} to ${DEFAULT_PORT + 99}.`);
  process.exit(1);
}
const url = `http://127.0.0.1:${port}`;
lock.recordUrl(url);
console.log(`nimis sandbox: ${url}`);
console.log(`  agent: ${args.fake ? "fake (scripted, no tokens)" : "real Claude Code"}`);
if (github && !args.fake) console.log("  GitHub: fake (made-up issues and PRs)");
console.log(`  data:  ${dir}`);
if (!args["keep-alive"]) console.log("  stops after 30 minutes unused (--keep-alive to leave it running)");
void backend.resumeInterrupted();
void remote.start(calls as CallTable);

const shutdown = () => {
  const sessionsStopped = backend.shutdown();
  // whisper-server is a process of its own, which would outlive the sandbox with its model loaded.
  speech.close();
  readAloud.close();
  void remote.stop();
  for (const res of clients) res.end();
  void vite.close();
  // Once the sessions' processes have stopped (see Backend.shutdown), so a real agent's don't outlive the sandbox.
  void sessionsStopped.finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (!args["keep-alive"]) {
  idle = stopWhenIdle(
    // A turn waiting for an approval doesn't count: with no page open, nobody is there to answer it.
    () => clients.size > 0 || remote.streamCount > 0 || store.listThreads(undefined, true).some((t) => t.status === "running"),
    () => {
      // Whatever read a detached sandbox's output may be gone, and failing to write there would end it before it cleans up.
      for (const out of [process.stdout, process.stderr]) out.on("error", () => {});
      console.log("nimis sandbox: stopping after 30 minutes with no open page, API call or running turn.");
      shutdown();
    },
  );
}
