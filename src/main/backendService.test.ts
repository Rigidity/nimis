import { readFileSync, readdirSync, statSync } from "node:fs";
import { PROVIDERS } from "@shared/providers";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendEvent, Project, Thread } from "@shared/types";
import { makeRepo, tempDir, waitFor } from "../test/helpers";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeRunner, readFakeTranscript } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { Backend } from "./backend";
import { type BackendService, type MainHost, startBackend } from "./backendService";
import type { NotificationSpec } from "./notifications";

/** The backend service as the backend process runs it, with a main process that records what it's asked. */
function start(wrap: (backend: Backend) => void = () => {}) {
  const dir = tempDir();
  const asked: string[] = [];
  const notifications = new Map<string, NotificationSpec>();
  const browser = new FakeBrowserHost((threadId, state) => service.browserUpdated(threadId, state));
  const main: MainHost = {
    wake: async () => "started",
    pickDirectory: async () => null,
    openPath: async () => {},
    showNotification: (id, spec) => notifications.set(id, spec),
    closeNotification: (id) => notifications.delete(id),
    bounce: () => asked.push("bounce"),
    bringToFront: () => asked.push("bringToFront"),
    quit: () => asked.push("quit"),
    perf: async () => ({ main: { eventLoop: { mean: 0, p99: 0, max: 0 }, cpu: 0, heapMb: 0, rssMb: 0 }, processes: [] }),
    recordTrace: async () => join(dir, "trace.json"),
    browser,
  };
  const service: BackendService = startBackend(
    { userData: dir, appPath: dir, runRoot: join(dir, "run"), mainPid: 4242, rendererUrl: null, rendererDir: dir, launchedFor: null },
    main,
    (store, emit, options) => {
      const backend = new Backend(store, emit, (thread, hooks) => new FakeRunner(thread, hooks, { timeScale: 0.02 }), new FakeTitler({ timeScale: 0.02, costUsd: 0 }), new FakeGitHub(), {
        ...options,
        readTranscript: readFakeTranscript,
        githubPollIntervalMs: 0,
        countChangesOnStart: false,
      });
      wrap(backend);
      return backend;
    },
  );
  services.push(service);
  const events: BackendEvent[] = [];
  const stop = service.addWindow((e) => events.push(e));
  return { dir, service, asked, notifications, events, stop, repo: makeRepo(join(dir, "repo")) };
}

const services: BackendService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown();
});

/** Starts a thread in the project root and waits for its turn to end. */
async function finishedThread(t: ReturnType<typeof start>) {
  const h = t.service.handlers;
  await h.updateSettings({ worktreesDir: join(t.dir, "worktrees"), alertNotify: true, alertBounce: true });
  const project = (await h.addProject(t.repo)) as Project;
  const thread = (await h.createThread({ projectId: project.id, prompt: "hello", workspace: "local" })) as Thread;
  await waitFor(() => t.events.some((e) => e.type === "thread-attention" && e.threadId === thread.id), "the thread to finish");
  return thread;
}

describe("the backend service", () => {
  it("sends a window every event until it goes", async () => {
    const t = start();
    await t.service.handlers.addProject(t.repo);
    expect(t.events.map((e) => e.type)).toContain("projects-changed");
    t.stop();
    const before = t.events.length;
    await t.service.handlers.updateSettings({ alertSound: false });
    expect(t.events.length).toBe(before);
  });

  it("passes on the main process's browser changes as events", () => {
    const t = start();
    t.service.browserUpdated("t1", null);
    expect(t.events).toContainEqual({ type: "browser-updated", threadId: "t1", state: null });
  });

  it("notifies and bounces for a thread that finished in the background, and opens it from the notification", async () => {
    const t = start();
    t.service.windowState({ open: true, focused: false });
    // The window has loaded and asked for the threads, so it can be told to open one.
    await t.service.handlers.listThreads();
    const thread = await finishedThread(t);
    await waitFor(() => t.notifications.size === 1, "the notification");
    const [id, spec] = [...t.notifications][0]!;
    expect(spec).toMatchObject({ threadId: thread.id, body: "You said: hello", actions: ["Open"] });
    expect(t.asked).toContain("bounce");

    t.service.notificationClicked(id);
    expect(t.asked).toContain("bringToFront");
    expect(t.events).toContainEqual({ type: "open-thread", threadId: thread.id });
    // Opening the thread in nimis takes its notification away.
    await t.service.handlers.markThreadSeen(thread.id);
    expect(t.notifications.size).toBe(0);
  });

  it("dismisses only the matching approval notification without answering the request", async () => {
    let backend!: Backend;
    const t = start(b => { backend = b; });
    t.service.windowState({ open: true, focused: false });
    await backend.updateSettings({ alertNotify: true });
    const project = await backend.addProject(t.repo);
    const thread = await backend.createThread({ projectId: project.id, prompt: "tools", permissionMode: "default", workspace: "local" });
    await waitFor(() => t.notifications.size === 1, "approval notification");
    const [id] = t.notifications.keys();
    const first = backend.pendingApprovals()[0];
    t.service.notificationDismissed(id);
    expect(t.notifications.size).toBe(0);
    expect(backend.pendingApprovals()[0]?.id).toBe(first.id);
    expect(t.events).toContainEqual({ type: "paired-clear", threadId: thread.id });
    backend.resolveApproval(first.id, true);
    await waitFor(() => t.notifications.size === 1, "next approval");
    t.service.notificationDismissed(id);
    expect(t.notifications.size).toBe(1);
    expect(backend.pendingApprovals()[0]?.id).not.toBe(first.id);
  });

  it("neither notifies nor bounces while the window has the focus", async () => {
    const t = start();
    t.service.windowState({ open: true, focused: true });
    await finishedThread(t);
    expect(t.notifications.size).toBe(0);
    expect(t.asked).not.toContain("bounce");
  });

  it("takes its notifications away as it shuts down", async () => {
    const t = start();
    t.service.windowState({ open: false, focused: false });
    await finishedThread(t);
    await waitFor(() => t.notifications.size === 1, "the notification");
    // Without a window there's nothing to bounce.
    expect(t.asked).not.toContain("bounce");
    await t.service.shutdown();
    services.splice(services.indexOf(t.service), 1);
    expect(t.notifications.size).toBe(0);
  });

  it("finishes shutting down only once the backend has stopped its sessions' processes", async () => {
    let stopped!: () => void;
    const t = start((backend) => {
      const shutdown = backend.shutdown.bind(backend);
      backend.shutdown = () => shutdown().then(() => new Promise<void>((resolve) => (stopped = resolve)));
    });
    let done = false;
    const shutdown = t.service.shutdown().then(() => (done = true));
    services.splice(services.indexOf(t.service), 1);
    await waitFor(() => stopped !== undefined, "the backend's shutdown");
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    stopped();
    await shutdown;
    expect(done).toBe(true);
  });

  it("asks the main process for the folder to add as a project", async () => {
    const t = start();
    // The main process's folder picker was cancelled.
    expect(await t.service.handlers.addProject()).toBeNull();
  });
});

const gate = vi.hoisted(() => ({ enabled: false }));
vi.mock("@shared/incognito", async importOriginal => {
  const actual = await importOriginal<typeof import("@shared/incognito")>();
  return { ...actual, get INCOGNITO_ENABLED() { return gate.enabled || actual.INCOGNITO_ENABLED; } };
});

it("keeps the desktop capability unavailable by default", () => {
  const { service } = start();
  expect(service.incognito).toBeUndefined();
});

it.each(["claude", "codex"] as const)("keeps %s Incognito turns outside normal backend surfaces", async provider => {
  const marker = "syntheticTemporaryConversation789";
  const model = PROVIDERS[provider].defaultModel;
  const close = vi.fn(async () => {});
  const send = vi.fn(async (text: string) => text);
  const open = vi.fn(async () => ({ privacy: "incognito" as const, send, close, openBrowser: async () => {} }));
  gate.enabled = true;
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockResolvedValue(open);
  });
  gate.enabled = false;
  const h = t.service.handlers;
  expect(Object.keys(h).some(name => /incognito/i.test(name))).toBe(false);
  await h.updateSettings({ providers: [provider], defaultModel: model });
  const before = await h.listThreads();
  const session = t.service.incognito!;
  expect(await session.start(42)).toEqual({ provider, model });
  expect(open).toHaveBeenCalledWith({ provider, model });
  expect(await session.start(43)).toBeNull();
  expect(await session.send(43, marker, [])).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(await session.send(42, marker, [])).toBe(marker);
  expect(await session.send(42, marker, [])).toBe(marker);
  await session.close(43);
  expect(close).not.toHaveBeenCalled();
  await session.close(42);
  expect(close).toHaveBeenCalledOnce();
  expect(await session.send(42, marker, [])).toBeNull();
  expect(await h.listThreads()).toEqual(before);
  expect(await h.searchThreads(marker)).toEqual([]);
  expect(JSON.stringify(t.events)).not.toContain(marker);
  expect(t.notifications.size).toBe(0);
  expect(t.asked).toEqual([]);
  for (const file of readdirSync(t.dir, { recursive: true, encoding: "utf8" })) {
    const path = join(t.dir, file);
    if (statSync(path).isFile()) expect(readFileSync(path).includes(marker)).toBe(false);
  }
});

it("waits for ordinary workers before reporting an Incognito shutdown failure", async () => {
  let finish!: () => void;
  gate.enabled = true;
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockResolvedValue(vi.fn());
    const shutdown = backend.shutdown.bind(backend);
    backend.shutdown = () => shutdown().then(() => new Promise<void>(resolve => { finish = resolve; }));
  });
  gate.enabled = false;
  vi.spyOn(t.service.incognito!, "shutdown").mockRejectedValue(new Error("Incognito cleanup failed."));
  services.splice(services.indexOf(t.service), 1);
  let settled = false;
  const shutdown = t.service.shutdown().catch(error => { settled = true; return error; });
  await waitFor(() => finish !== undefined, "ordinary shutdown");
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  finish();
  expect(await shutdown).toEqual(new Error("Incognito cleanup failed."));
});
