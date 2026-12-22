import * as perf from "./perf";
import { PrivateTraceGuard } from "./privateTrace";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { PROVIDERS } from "@shared/providers";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_READ_ALOUD_VOICE, NO_PROJECT, type BackendEvent, type Project, type RemoteAccessState, type Thread } from "@shared/types";
import { call, events as pairedEvents, freePort, pair } from "../test/pairedClient";
import { prepareIncognitoStorage } from "./incognito";
import type { Store } from "./db";
import { makeRepo, tempDir, waitFor } from "../test/helpers";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeRunner, readFakeTranscript } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { Backend } from "./backend";
import { type BackendService, type MainHost, startBackend } from "./backendService";
import type { NotificationSpec } from "./notifications";
import { KokoroReadAloud } from "./readAloud";

/** The backend service as the backend process runs it, with a main process that records what it's asked. */
function start(wrap: (backend: Backend) => void = () => {}, rendererUrl: string | null = null, dir = tempDir(), guard = new PrivateTraceGuard()) {
  let db!: Store;
  let publish!: (event: BackendEvent) => void;
  const asked: string[] = [];
  const notifications = new Map<string, NotificationSpec>();
  const browser = new FakeBrowserHost((threadId, state) => service.browserUpdated(threadId, state));
  const main: MainHost = {
    privateTrace: async step => guard.step(step),
    wake: async () => "started",
    pickDirectory: async () => null,
    openPath: async () => {},
    showNotification: (id, spec) => notifications.set(id, spec),
    closeNotification: (id) => notifications.delete(id),
    bounce: () => asked.push("bounce"),
    bringToFront: () => asked.push("bringToFront"),
    quit: () => asked.push("quit"),
    perf: async () => ({ main: { eventLoop: { mean: 0, p99: 0, max: 0 }, cpu: 0, heapMb: 0, rssMb: 0 }, processes: [{ pid: 304, type: "Tab", label: "Ordinary window", cpu: 0, memoryMb: 1 }] }),
    recordTrace: vi.fn(async () => join(dir, "trace.json")),
    browser,
  };
  const service: BackendService = startBackend(
    { userData: dir, appPath: dir, runRoot: join(dir, "run"), mainPid: 4242, rendererUrl, rendererDir: dir, launchedFor: null },
    main,
    (store, emit, options) => {
      db = store;
      publish = emit;
      const backend = new Backend(store, emit, (thread, hooks) => new FakeRunner(thread, hooks, { timeScale: 0.02 }), new FakeTitler({ timeScale: 0.02, costUsd: 0, headlines: rendererUrl === null }), new FakeGitHub(), {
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
  return { dir, db, publish, main, service, asked, notifications, events, stop };
}

const services: BackendService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown();
});

/** Starts a private thread from the window, in No project, and waits for its turn to end. */
async function privateThread(t: ReturnType<typeof start>, prompt = "hello") {
  const thread = (await t.service.handlers.createThread({ projectId: NO_PROJECT, prompt, workspace: "local", privacy: "private" })) as Thread;
  await waitFor(() => t.db.lastTurnSucceeded(thread.id), "the private thread to finish");
  return thread;
}

/** Starts a thread in the project root and waits for its turn to end. */
async function finishedThread(t: ReturnType<typeof start>) {
  const h = t.service.handlers;
  await h.updateSettings({ worktreesDir: join(t.dir, "worktrees"), alertNotify: true, alertBounce: true });
  const project = (await h.addProject(makeRepo(join(t.dir, "repo")))) as Project;
  const thread = (await h.createThread({ projectId: project.id, prompt: "hello", workspace: "local" })) as Thread;
  await waitFor(() => t.events.some((e) => e.type === "thread-attention" && e.threadId === thread.id), "the thread to finish");
  return thread;
}

describe("the backend service", () => {
  it("speaks the alarm in Read aloud's voice, only while that's on and downloaded", async () => {
    const t = start();
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const installed = vi.spyOn(KokoroReadAloud.prototype, "installed");
    const speak = vi.spyOn(KokoroReadAloud.prototype, "speak").mockResolvedValue(Buffer.from("RIFF"));
    try {
      await t.service.handlers.updateSettings({ readAloud: true });
      await expect(t.service.speakAlarm("The build passed.")).rejects.toThrow("isn't downloaded");
      installed.mockReturnValue(true);
      expect(Buffer.from(await t.service.speakAlarm("The build passed.")).toString()).toBe("RIFF");
      expect(speak).toHaveBeenCalledExactlyOnceWith("The build passed.", DEFAULT_READ_ALOUD_VOICE, "alarm");
      await t.service.handlers.updateSettings({ readAloud: false });
      await expect(t.service.speakAlarm("The build passed.")).rejects.toThrow("is off");
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      for (const spy of [fetched, installed, speak]) spy.mockRestore();
    }
  });

  it("sends a window every event until it goes", async () => {
    const t = start();
    await t.service.handlers.addProject(makeRepo(join(t.dir, "repo")));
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
    const project = await backend.addProject(makeRepo(join(t.dir, "repo")));
    const thread = await backend.createThread({ projectId: project.id, prompt: "tools", permissionMode: "auto", workspace: "local" });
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

it("tells the assistant which questions come from the glasses, for their phone copies", async () => {
  const asked: unknown[] = [];
  const t = start((backend) => {
    backend.askAssistant = async (text, how) => (asked.push(how?.from), `Re: ${text.split("\n")[0]}`);
  });
  const h = t.service.handlers;
  const port = await freePort();
  await h.updateRemoteAccess({ enabled: true, bind: "localhost", port });
  const { token } = await h.createGlassesToken() as { token: string };
  const res = await fetch(`http://127.0.0.1:${port}/even`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  expect(((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe("Re: hi");
  expect(asked).toEqual(["glasses"]);
});

it("enables Incognito with a built desktop renderer and excludes the development server", () => {
  expect(start().service.incognito).toBeDefined();
  expect(start(undefined, "").service.incognito).toBeDefined();
  expect(start(undefined, "http://127.0.0.1:5173").service.incognito).toBeUndefined();
});

it("starts a private thread from the window and shows it only there", async () => {
  const t = start();
  const h = t.service.handlers;
  const thread = await privateThread(t);
  expect(thread).toMatchObject({ privacy: "private", projectId: NO_PROJECT });
  expect((await h.listThreads() as Thread[]).map(x => x.id)).toContain(thread.id);
  expect((await h.getEvents(thread.id) as unknown[]).length).toBeGreaterThan(0);
  expect(t.events.some(e => e.type === "thread-updated" && e.thread.id === thread.id)).toBe(true);
  expect(t.notifications.size).toBe(0);
});

it.each(["claude", "codex"] as const)("keeps %s Incognito turns outside normal backend surfaces", async provider => {
  const marker = "syntheticTemporaryConversation789";
  const model = PROVIDERS[provider].defaultModel;
  const close = vi.fn(async () => {});
  const send = vi.fn(async (text: string) => text);
  const open = vi.fn(async () => ({ privacy: "incognito" as const, send, close, openBrowser: async () => {} }));
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockResolvedValue(open);
  });
  const h = t.service.handlers;
  expect(Object.keys(h).some(name => /incognito/i.test(name))).toBe(false);
  await h.updateSettings({ providers: [provider], defaultModel: model });
  const before = await h.listThreads();
  const session = t.service.incognito!;
  expect(await session.start(42)).toEqual({ provider, model, assistants: [] });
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
  // This fixture needs no Git repository. Background maintenance can remove
  // its lock between recursive enumeration and stat. Keep every file in scope.
  expect(existsSync(join(t.dir, "repo", ".git"))).toBe(false);
  for (const file of readdirSync(t.dir, { recursive: true, encoding: "utf8" })) {
    const path = join(t.dir, file);
    if (statSync(path).isFile()) expect(readFileSync(path).includes(marker)).toBe(false);
  }
});

it("waits for ordinary workers before reporting an Incognito shutdown failure", async () => {
  let finish!: () => void;
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockResolvedValue(vi.fn());
    const shutdown = backend.shutdown.bind(backend);
    backend.shutdown = () => shutdown().then(() => new Promise<void>(resolve => { finish = resolve; }));
  });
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

it("excludes temporary and private conversations from a paired client across reconnect and cleanup", async () => {
  const secret = "syntheticLocalOnly875";
  let folder!: string;
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockImplementation(async dir => {
      const allocate = await prepareIncognitoStorage(dir);
      return async () => {
        const storage = await allocate();
        folder = storage.directory;
        return {
          ...storage, openBrowser: async () => {},
          async send(text) {
            writeFileSync(join(folder, "fixture.txt"), text);
            return text;
          },
        };
      };
    });
  });
  const h = t.service.handlers;
  const ordinary = await finishedThread(t);
  const home = t.db.insertProject({ id: "fixture-home", name: secret, assistant: true, path: join(t.dir, "home"), setupScript: "", createdAt: 0 });
  const hidden = t.db.insertThread({
    id: "fixture-private", privacy: "private", projectId: home.id, assistant: true, title: secret, titleSource: "user", titledAtTurn: 0,
    workspace: "local", cwd: home.path, worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null,
    permissionMode: "auto", effort: "medium", status: "idle", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
  });
  t.db.appendEvent(hidden.id, { kind: "user", text: secret });
  const port = await freePort();
  const client = { base: `http://127.0.0.1:${port}` };
  const state = await h.updateRemoteAccess({ enabled: true, bind: "localhost", port }) as RemoteAccessState;
  expect(state.url).toBe(client.base);
  const { pairing } = await h.startRemotePairing() as RemoteAccessState;
  const paired = await pair(client, pairing!.code, "Fixture");
  expect(paired.status).toBe(303);
  const cookie = paired.headers.get("set-cookie")!.split(";")[0];
  const request = (name: string, ...args: unknown[]) => call(client, name, args, cookie);
  const session = t.service.incognito!;
  const traceResult = async () => {
    const response = await request("recordPerfTrace", 1);
    return { status: response.status, body: await response.json() };
  };
  const before = await traceResult();
  expect(before.body).toEqual({ error: "Performance recording unavailable." });
  t.db.setAssistantInstructions(home.id, secret);
  expect((await session.start(41))?.assistants).toEqual([]);
  expect(await session.send(41, "private", [], home.id)).toBeNull();
  expect(existsSync(folder)).toBe(false);
  for (const phase of ["connected", "reconnected", "closed"]) {
    const stream = await pairedEvents(client, cookie);
    try {
      expect(stream.status).toBe(200);
      if (phase === "connected") expect(await session.start(42)).toBeTruthy();
      if (phase === "closed") {
        await session.close(42);
        expect(existsSync(folder)).toBe(false);
        expect(t.db.getThread(hidden.id)?.title).toBe(secret);
      } else {
        expect(await session.send(42, secret, [])).toBe(secret);
        expect(existsSync(folder)).toBe(true);
      }
      expect(await traceResult()).toEqual(before);
      for (const method of ["startIncognito", "sendIncognito", "closeIncognito"]) {
        expect((await request(method, 42)).status).toBe(403);
      }
      expect((await request("getEvents", hidden.id)).ok).toBe(false);
      expect(await (await request("searchThreads", secret)).json()).toEqual([]);
      for (const method of ["listProjects", "listThreads", "perfStats"]) {
        const result = await request(method);
        expect(result.ok).toBe(true);
        const text = await result.text();
        expect(text).not.toContain(secret);
        expect(text).not.toContain("incognito-");
        if (method === "perfStats") expect(text).toContain("Ordinary window");
        if (method === "listThreads") expect(text).toContain(ordinary.id);
      }
      // This Mac's window shows private threads' events; paired devices never get them.
      t.publish({ type: "thread-partial", threadId: hidden.id, text: "private-" + phase });
      t.publish({ type: "thread-partial", threadId: ordinary.id, text: "visible-" + phase });
      await waitFor(() => stream.text().includes("visible-" + phase), "paired ordinary update");
      expect(stream.text()).not.toContain(secret);
      expect(stream.text()).not.toContain("private-" + phase);
      expect(stream.text()).not.toContain(hidden.id);
    } finally {
      stream.res.destroy();
    }
  }
  expect(JSON.stringify(t.events)).not.toContain(secret);
  expect(JSON.stringify([...t.notifications.values()])).not.toContain(secret);
  expect(t.main.recordTrace).not.toHaveBeenCalled();
});

it("pins an ordinary primary and passes only its instructions at the first send", async () => {
  const send = vi.fn(async (text: string) => text);
  const close = vi.fn(async () => {});
  const t = start(backend => {
    vi.spyOn(backend, "prepareIncognito").mockResolvedValue(async () => ({
      privacy: "incognito", send, close, openBrowser: async () => {},
    }));
  });
  const h = t.service.handlers;
  await h.updateSettings({ worktreesDir: join(t.dir, "worktrees") });
  const first = await h.createAssistant({ profile: { name: "First", instructions: "Other instructions" } }) as Thread;
  const editor = await h.createAssistant({ profile: { name: "Editor", instructions: "Proofread only." } }) as Thread;
  const id = editor.projectId;
  t.db.appendEvent(editor.id, { kind: "user", text: "ordinary history marker" });
  writeFileSync(join(editor.cwd, "AGENTS.md"), "home marker");
  const session = t.service.incognito!;
  const read = vi.spyOn(t.db, "assistantInstructions");
  const info = await session.start(1);
  expect(info?.assistants).toEqual(expect.arrayContaining([
    { assistantId: first.projectId, name: "First" }, { assistantId: id, name: "Editor" },
  ]));
  expect(read).not.toHaveBeenCalled();
  expect(await session.send(1, "one", [], id)).toBe("one");
  expect(await session.send(1, "two", [], id)).toBe("two");
  expect(read.mock.calls).toEqual([[id]]);
  expect(send.mock.calls).toEqual([["one", [], "Proofread only."], ["two", [], undefined]]);
  expect(await session.send(1, "switch", [], first.projectId)).toBeNull();
  expect(close).toHaveBeenCalledOnce();

  await session.start(2);
  await h.manageAssistant(editor.id, "reset");
  expect(t.db.getAssistantThread(id)?.id).not.toBe(editor.id);
  expect(await session.send(2, "stale", [], id)).toBeNull();
  await session.start(3);
  await h.manageAssistant(first.id, "disable");
  expect(await session.send(3, "disabled", [], first.projectId)).toBeNull();
  expect((await session.start(4))?.assistants).toEqual([{ assistantId: id, name: "Editor" }]);
  expect(await session.send(4, "unknown", [], "not-a-home")).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
  await session.start(5);
  expect(await session.send(5, "plain", [])).toBe("plain");
  expect(send).toHaveBeenLastCalledWith("plain", [], undefined);
  expect(await session.send(5, "late selection", [], id)).toBeNull();

  await session.start(6);
  send.mockImplementationOnce(async () => {
    await h.manageAssistant(t.db.getAssistantThread(id)!.id, "reset");
    return "late answer";
  });
  expect(await session.send(6, "during reset", [], id)).toBeNull();
  expect(session.active()).toBe(false);

  // An old copy of the Coding preset brings the current one here too.
  const old = readFileSync(join(import.meta.dirname, "../test/codingPreset1.txt"), "utf8");
  t.db.setSetting(`assistantInstructions:${id}`, old + "\nMine.");
  await session.start(9);
  expect(await session.send(9, "preset", [], id)).toBe("preset");
  expect(send).toHaveBeenLastCalledWith("preset", [], ASSISTANT_INSTRUCTIONS + "\nMine.");
  await session.close(9);

  read.mockReturnValueOnce(null).mockReturnValueOnce("");
  for (const [owner, instructions] of [[7, ASSISTANT_INSTRUCTIONS], [8, ""]] as const) {
    await session.start(owner);
    expect(await session.send(owner, "preset", [], id)).toBe("preset");
    expect(send).toHaveBeenLastCalledWith("preset", [], instructions);
    await session.close(owner);
  }
});

it("isolates private threads from paired devices, notifications and alerts through reconnect", async () => {
  const marker = randomUUID();
  const t = start();
  const h = t.service.handlers;
  t.service.windowState({ open: true, focused: false });
  const model = PROVIDERS.claude.defaultModel;
  await h.updateSettings({ providers: ["claude"], defaultModel: model, alertNotify: true, alertBounce: true });
  const port = await freePort();
  const client = { base: `http://127.0.0.1:${port}` };
  await h.updateRemoteAccess({ enabled: true, bind: "localhost", port });
  const { pairing } = await h.startRemotePairing() as RemoteAccessState;
  const paired = await pair(client, pairing!.code);
  const cookie = paired.headers.get("set-cookie")!.split(";")[0];
  const request = (name: string, ...args: unknown[]) => call(client, name, args, cookie);
  const diagnostics = async () => {
    const denied = await request("recordPerfTrace", 1);
    const stats = await request("perfStats");
    expect(stats.ok).toBe(true);
    const result = await stats.json() as import("@shared/perf").MainPerfStats;
    expect(JSON.stringify(result)).not.toContain(marker);
    return { status: denied.status, error: await denied.json(), processes: result.processes, fields: Object.keys(result) };
  };
  const before = await diagnostics();
  expect(before.error).toEqual({ error: "Performance recording unavailable." });
  expect(before.processes?.[0].label).toBe("Ordinary window");
  const remoteCreate = await request("createThread", { projectId: NO_PROJECT, prompt: marker, workspace: "local", privacy: "private" });
  expect(remoteCreate.ok).toBe(false);
  const { id } = await privateThread(t, marker);
  const windowEvents = t.events.length;
  for (const round of [0, 1]) {
    const stream = await pairedEvents(client, cookie);
    try {
      expect(stream.status).toBe(200);
      if (round) await h.sendMessage(id, marker);
      t.publish({ type: "thread-attention", threadId: id, reason: "finished" });
      t.publish({ type: "thread-partial", threadId: id, text: marker });
      for (const method of ["getEvents", "getQueue", "spokenBrief", "sendMessage", "deleteThread"]) {
        expect((await request(method, id, marker)).ok).toBe(false);
      }
      // A private thread's id is never a pending proposal a paired device can act on.
      for (const method of ["reviewAssistantSettings", "approveAssistantSettings", "cancelAssistantSettings", "approveWorkerRole"]) {
        expect(await (await request(method, id)).json()).toEqual({ error: "This proposal is no longer pending." });
      }
      expect(await diagnostics()).toEqual(before);
      expect(t.main.recordTrace).not.toHaveBeenCalled();
      // The window's own list has the thread; the same handler's answer to a paired device doesn't.
      expect(((await h.listThreads()) as Thread[]).map(t => t.id)).toContain(id);
      for (const method of ["getSettings", "pendingApprovals", "listThreads", "listProjects", "titlingThreads", "compactingThreads", "liveTasks", "changeTotals", "searchThreads"]) {
        const response = await (method === "searchThreads" ? request(method, marker) : request(method));
        expect(response.ok, method).toBe(true);
        const text = await response.text();
        for (const value of [marker, id]) expect(text).not.toContain(value);
      }
      const visible = "visible-" + round;
      t.publish({ type: "thread-partial", threadId: "ordinary", text: visible });
      await waitFor(() => stream.text().includes(visible), "ordinary event after private work");
      for (const value of [marker, id]) expect(stream.text()).not.toContain(value);
      expect(t.notifications.size).toBe(0);
      expect(t.asked).toEqual([]);
    } finally {
      stream.res.destroy();
    }
  }
  // The window itself saw the thread's events all along.
  expect(t.events.length).toBeGreaterThan(windowEvents);
  expect(JSON.stringify(t.events)).toContain(id);
});

it("keeps a private thread's live approval from a paired phone, with the real handlers", async () => {
  const t = start();
  const h = t.service.handlers;
  await h.updateSettings({ providers: ["claude"], defaultModel: PROVIDERS.claude.defaultModel });
  const port = await freePort();
  const client = { base: `http://127.0.0.1:${port}` };
  await h.updateRemoteAccess({ enabled: true, bind: "localhost", port });
  const { pairing } = await h.startRemotePairing() as RemoteAccessState;
  const cookie = (await pair(client, pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  const request = (name: string, ...args: unknown[]) => call(client, name, args, cookie);
  const hidden = (await h.createThread({ projectId: NO_PROJECT, prompt: "question", workspace: "local", privacy: "private" })) as Thread;
  const approvals = async () => (await h.pendingApprovals()) as { id: string; threadId: string }[];
  for (let i = 0; i < 400 && !(await approvals()).some(a => a.threadId === hidden.id); i++) await new Promise(r => setTimeout(r, 25));
  const approval = (await approvals()).find(a => a.threadId === hidden.id)!;
  const listed = await request("pendingApprovals");
  expect(listed.ok).toBe(true);
  expect(await listed.text()).not.toContain(approval.id);
  // Valid answers, which the window's own handlers would accept.
  const answers = { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Lint" };
  expect((await request("answerQuestion", approval.id, answers)).ok).toBe(false);
  expect((await request("resolveApproval", approval.id, false)).ok).toBe(false);
  expect((await approvals()).map(a => a.id)).toContain(approval.id);
  await h.interruptThread(hidden.id);
});

describe("private desktop trace exclusion", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reserves before backend profiling and holds through cleanup, even across backend replacement", async () => {
    const t = start();
    const h = t.service.handlers;
    const next = start();
    next.main.privateTrace = t.main.privateTrace;
    let finish!: () => void;
    const cleanup = vi.fn(() => new Promise<object>(resolve => { finish = () => resolve({}); }));
    const profile = vi.spyOn(perf, "startCpuProfile").mockResolvedValueOnce(cleanup).mockResolvedValue(async () => ({}));
    const recording = h.recordPerfTrace(1);
    const create = (handlers: typeof h) => handlers.createThread({ projectId: NO_PROJECT, prompt: "hi", workspace: "local", privacy: "private" });
    await expect(create(h)).rejects.toThrow(/Wait for performance recording/);
    await waitFor(() => cleanup.mock.calls.length === 1, "backend cleanup");
    await expect(create(next.service.handlers)).rejects.toThrow(/Wait for performance recording/);
    expect(t.db.hasLocalThreads() || next.db.hasLocalThreads()).toBe(false);
    await expect(h.recordPerfTrace(1)).rejects.toThrow(/unavailable/);
    expect(profile).toHaveBeenCalledOnce();
    finish();
    await expect(recording).resolves.toBe(join(t.dir, "trace.json"));
    await expect(h.recordPerfTrace(1)).resolves.toBe(join(t.dir, "trace.json"));
    await create(h);
    await expect(next.service.handlers.recordPerfTrace(1)).rejects.toThrow(/restart Nimis/);
    expect(profile).toHaveBeenCalledTimes(2);
    expect(await h.perfStats()).toBeTruthy();
  });

  it("records normally while no private thread exists, including ordinary ones", async () => {
    const t = start();
    const steps = vi.spyOn(t.main, "privateTrace");
    vi.spyOn(perf, "startCpuProfile").mockResolvedValue(async () => ({}));
    await finishedThread(t);
    await t.service.handlers.recordPerfTrace(1);
    expect(steps.mock.calls).toEqual([["record"], ["finished"]]);
  });

  it.each(["start", "main", "cleanup"])("fails closed on %s failure", async phase => {
    const t = start();
    const h = t.service.handlers;
    const error = new Error("Interrupted");
    const profile = vi.spyOn(perf, "startCpuProfile").mockResolvedValue(async () => {
      if (phase === "cleanup") throw error;
      return {};
    });
    if (phase === "start") profile.mockRejectedValue(error);
    if (phase === "main") vi.mocked(t.main.recordTrace).mockRejectedValue(error);
    await expect(h.recordPerfTrace(1)).rejects.toThrow("Interrupted");
    await expect(h.createThread({ projectId: NO_PROJECT, prompt: "hi", workspace: "local", privacy: "private" })).rejects.toThrow(/restart Nimis/);
    await expect(h.recordPerfTrace(1)).rejects.toThrow(/unavailable/);
    expect(profile).toHaveBeenCalledOnce();
  });

  it("blocks tracing from the first private thread on, and from startup while one exists", async () => {
    const t = start();
    const profile = vi.spyOn(perf, "startCpuProfile").mockResolvedValue(async () => ({}));
    await privateThread(t);
    await expect(t.service.handlers.recordPerfTrace(1)).rejects.toThrow(/restart Nimis/);
    await t.service.shutdown();
    services.splice(services.indexOf(t.service), 1);
    // A new main process and backend: the backend tells main before any recording can be asked for.
    const u = start(undefined, null, t.dir);
    await expect(u.service.handlers.recordPerfTrace(1)).rejects.toThrow(/restart Nimis/);
    expect(profile).not.toHaveBeenCalled();
    expect(t.main.recordTrace).not.toHaveBeenCalled();
    expect(u.main.recordTrace).not.toHaveBeenCalled();
  });

  it("withholds private threads from the window while a recording runs, even one a replaced backend never finished", async () => {
    const t = start();
    const { id } = await privateThread(t);
    await t.service.shutdown();
    services.splice(services.indexOf(t.service), 1);
    const guard = new PrivateTraceGuard();
    guard.step("record");
    let backend!: Backend;
    const u = start(b => (backend = b), null, t.dir, guard);
    const h = u.service.handlers;
    const shown = async () => ((await h.listThreads()) as Thread[]).map(thread => thread.id);
    expect(await shown()).not.toContain(id);
    // As a private thread resumed at startup would: waiting on an approval while the recording runs.
    const asking = await backend.createThread({ projectId: NO_PROJECT, prompt: "question", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => backend.pendingApprovals(true).some(a => a.threadId === asking.id), "the private question");
    await backend.updateSettings({ worktreesDir: join(u.dir, "worktrees") });
    const project = await backend.addProject(makeRepo(join(u.dir, "repo")));
    const editing = await backend.createThread({ projectId: project.id, prompt: "localfiles", workspace: "worktree", permissionMode: "bypassPermissions", privacy: "private", fromUser: true });
    await waitFor(() => editing.id in backend.changeTotals(true), "private changes");
    const ids = [asking.id, editing.id];
    const lists = async () => JSON.stringify(await Promise.all([h.pendingApprovals(), h.liveTasks(), h.titlingThreads(), h.compactingThreads(), h.changeTotals()]));
    for (const hidden of ids) expect(await lists()).not.toContain(hidden);
    u.publish({ type: "thread-partial", threadId: id, text: "withheld" });
    expect(JSON.stringify(u.events)).not.toContain(id);
    await expect(h.createThread({ projectId: NO_PROJECT, prompt: "hi", workspace: "local", privacy: "private" })).rejects.toThrow(/Wait for performance recording/);
    guard.step("finished");
    expect(await shown()).toContain(id);
    for (const shown of ids) expect(await lists()).toContain(shown);
    // A window that loaded meanwhile gets them too.
    expect(u.events.some(e => e.type === "resync")).toBe(true);
    u.publish({ type: "thread-partial", threadId: id, text: "shown" });
    expect(JSON.stringify(u.events)).toContain(id);
    await expect(h.recordPerfTrace(1)).rejects.toThrow(/restart Nimis/);
  });
});
