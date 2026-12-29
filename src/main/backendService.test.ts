import * as perf from "./perf";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_READ_ALOUD_VOICE, NO_PROJECT, USER_PAUSE, type BackendEvent, type Project, type RemoteAccessState, type Thread } from "@shared/types";
import { call, events as pairedEvents, freePort, pair } from "../test/pairedClient";
import type { Store } from "./db";
import { withhold, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeRunner, readFakeTranscript } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { Backend } from "./backend";
import { type BackendService, type MainHost, startBackend } from "./backendService";
import type { NotificationSpec } from "./notifications";
import { traceRecorder } from "./perfTrace";
import { KokoroReadAloud } from "./readAloud";
import { RemoteAccess } from "./remote";

/** The backend service as the backend process runs it, with a main process that records what it's asked. */
function start(wrap: (backend: Backend) => void = () => {}, rendererUrl: string | null = null, dir = tempDir()) {
  let db!: Store;
  let publish!: (event: BackendEvent) => void;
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
    perf: async () => ({ main: { eventLoop: { mean: 0, p99: 0, max: 0 }, cpu: 0, heapMb: 0, rssMb: 0 }, processes: [{ pid: 304, type: "Tab", label: "Ordinary window", cpu: 0, memoryMb: 1 }] }),
    recordTrace: vi.fn(async () => join(dir, "trace.json")),
    browser,
  };
  const service: BackendService = startBackend(
    { userData: dir, appPath: dir, runRoot: join(dir, "run"), mainPid: 4242, rendererUrl, rendererDir: dir, launchedFor: null, fellBackAt: 1234 },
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

/** Turns phone access on and pairs a phone. `request` calls the API as it. */
async function pairPhone(t: ReturnType<typeof start>) {
  const h = t.service.handlers;
  const port = await freePort();
  const client = { base: `http://127.0.0.1:${port}` };
  await h.updateRemoteAccess({ enabled: true, bind: "localhost", port });
  const { pairing } = await h.startRemotePairing() as RemoteAccessState;
  const cookie = (await pair(client, pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  return { client, cookie, request: (name: string, ...args: unknown[]) => call(client, name, args, cookie) };
}

/** Starts a thread in the project root and waits for its turn to end. */
async function finishedThread(t: ReturnType<typeof start>) {
  const h = t.service.handlers;
  await h.updateSettings({ worktreesDir: join(t.dir, "worktrees"), alertNotify: true });
  const project = (await h.addProject(makeRepo(join(t.dir, "repo")))) as Project;
  const thread = (await h.createThread({ projectId: project.id, prompt: "hello", workspace: "local" })) as Thread;
  await waitFor(() => t.events.some((e) => e.type === "thread-attention" && e.threadId === thread.id), "the thread to finish");
  return thread;
}

describe("the backend service", () => {
  it.each([true, false, undefined])("honors phone Stop and rejects a stale request (pause %s)", async pause => {
    const t = start();
    const { id } = await finishedThread(t);
    const { request } = await pairPhone(t);
    const h = t.service.handlers;
    const before = t.db.desktopTurnBoundary(id);
    await h.sendMessage(id, "slow one");
    await h.sendMessage(id, "slow next", undefined, false, undefined, true);
    expect((await request("interruptThread", id, true, before)).ok).toBe(false);
    expect(t.db.listQueue(id)).toHaveLength(1);
    const current = t.db.desktopTurnBoundary(id);
    expect((await request("interruptThread", id, ...pause === undefined ? [] : [pause, current])).ok).toBe(true);
    await waitFor(() => t.db.desktopTurnBoundary(id) > current, "stop acknowledged");
    if (pause !== false) {
      expect(t.db.listQueue(id)).toHaveLength(1);
      expect((await request("resumeQueue", id)).ok).toBe(true);
    }
    await waitFor(() => t.db.listQueue(id).length === 0, "next turn");
    expect((await request("interruptThread", id, true, current)).ok).toBe(false);
    expect(t.db.listEvents(id).filter(({ event }) => event.kind === "user" && event.text === "slow next")).toHaveLength(1);
  });

  it("pauses and resumes a queue from a phone while the turn runs", async () => {
    const t = start();
    const { id } = await finishedThread(t);
    const { request } = await pairPhone(t);
    await t.service.handlers.sendMessage(id, "slow one");
    await t.service.handlers.sendMessage(id, "next", undefined, false, undefined, true);
    expect(await (await request("pauseQueue", id)).json()).toMatchObject({ paused: USER_PAUSE, items: [{ text: "next" }] });
    await waitFor(() => t.db.getThread(id)?.status === "idle", "the turn");
    expect(t.db.listQueue(id)).toHaveLength(1);
    expect((await request("resumeQueue", id)).ok).toBe(true);
    await waitFor(() => t.db.listQueue(id).length === 0, "the queue");
  });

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

  it("tells a window that Nimis is running because an update failed", async () => {
    const t = start();
    makeRepo(t.dir);
    sh(t.dir, "remote", "add", "origin", "https://example.com/nimis.git");
    expect(await t.service.handlers.relaunchInfo()).toMatchObject({ state: { status: "idle" }, fellBackAt: 1234 });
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

    // Off covers both.
    await t.service.handlers.updateSettings({ alertNotify: false });
    t.asked.length = 0;
    const alerted = () => t.events.filter((e) => e.type === "thread-attention").length;
    const before = alerted();
    await t.service.handlers.sendMessage(thread.id, "hello");
    await waitFor(() => alerted() > before, "the next turn");
    expect(t.asked).not.toContain("bounce");
    expect(t.notifications.size).toBe(0);
  });

  it("shows the assistant's written headline", async () => {
    let backend!: Backend;
    const t = start((b) => { backend = b; });
    t.service.windowState({ open: true, focused: false });
    await t.service.handlers.updateSettings({ alertNotify: true });
    const { id } = (await t.service.handlers.createAssistant({})) as Thread;
    const headline = { seq: 1, text: "Written", source: "model" as const };
    vi.spyOn(backend, "headlineReady").mockResolvedValue(headline);
    await t.service.handlers.sendMessage(id, "hello");
    await waitFor(() => t.notifications.size === 1, "the notification");
    expect([...t.notifications][0]![1].body).toBe("Written");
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

it("waits for the backend's sessions before reporting that phone access failed to stop", async () => {
  let finish!: () => void;
  const t = start(backend => {
    const shutdown = backend.shutdown.bind(backend);
    backend.shutdown = () => shutdown().then(() => new Promise<void>(resolve => { finish = resolve; }));
  });
  const stop = vi.spyOn(RemoteAccess.prototype, "stop").mockRejectedValue(new Error("Port still in use."));
  services.splice(services.indexOf(t.service), 1);
  let settled = false;
  const shutdown = t.service.shutdown().catch(error => { settled = true; return error; });
  await waitFor(() => finish !== undefined, "the backend's shutdown");
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  finish();
  expect(await shutdown).toEqual(new Error("Port still in use."));
  stop.mockRestore();
});

it("withholds a private thread from the window and phones until the user keeps it", async () => {
  const marker = randomUUID();
  let backend!: Backend;
  const t = start(b => { backend = b; });
  const h = t.service.handlers;
  t.service.windowState({ open: true, focused: false });
  const ordinary = await finishedThread(t);
  await waitFor(() => t.notifications.size === 1, "its notification");
  const { id } = await h.createThread({ projectId: NO_PROJECT, prompt: marker, workspace: "local" }) as Thread;
  await waitFor(() => t.db.lastTurnSucceeded(id) && t.notifications.size === 2, "the thread to finish");
  await h.markThreadSeen(id);
  withhold(t.db, id);
  const { client, cookie, request } = await pairPhone(t);
  const [seen, asked] = [t.events.length, t.asked.length];
  for (const round of [0, 1]) {
    const stream = await pairedEvents(client, cookie);
    try {
      expect(stream.status).toBe(200);
      t.publish({ type: "thread-attention", threadId: id, reason: "finished" });
      t.publish({ type: "thread-partial", threadId: id, text: marker });
      t.publish({ type: "thread-updated", thread: t.db.getThread(id)! });
      for (const method of ["getEvents", "getQueue", "spokenBrief", "sendMessage", "deleteThread", "keepPrivateThread"]) {
        expect((await request(method, id, marker)).ok, method).toBe(false);
      }
      expect((await request("listPrivateThreads")).status).toBe(403);
      // Its id is never a pending proposal a paired device can act on.
      for (const method of ["reviewAssistantSettings", "approveAssistantSettings", "cancelAssistantSettings", "approveWorkerRole"]) {
        expect(await (await request(method, id)).json()).toEqual({ error: "This proposal is no longer pending." });
      }
      for (const method of ["getSettings", "pendingApprovals", "listThreads", "listProjects", "titlingThreads", "compactingThreads", "liveTasks", "changeTotals", "searchThreads", "perfStats"]) {
        const args = method === "searchThreads" ? [marker] : [];
        const response = await request(method, ...args);
        expect(response.ok, method).toBe(true);
        const text = await response.text() + JSON.stringify(await (h as unknown as Record<string, (...args: unknown[]) => unknown>)[method](...args));
        for (const value of [marker, id]) expect(text, method).not.toContain(value);
        if (method === "listThreads") expect(text).toContain(ordinary.id);
      }
      const visible = "visible-" + round;
      t.publish({ type: "thread-partial", threadId: ordinary.id, text: visible });
      await waitFor(() => stream.text().includes(visible), "an ordinary event after the private ones");
      for (const value of [marker, id]) expect(stream.text()).not.toContain(value);
    } finally {
      stream.res.destroy();
    }
  }
  expect(JSON.stringify(t.events.slice(seen))).not.toContain(id);
  expect([t.notifications.size, t.asked.length]).toEqual([1, asked]);

  // The prompt in this window is the one place it shows.
  expect(await h.listPrivateThreads()).toMatchObject({ threads: [{ id }] });
  const stream = await pairedEvents(client, cookie);
  try {
    await h.keepPrivateThread(id);
    await waitFor(() => stream.text().includes(id), "the kept thread on the phone");
  } finally {
    stream.res.destroy();
  }
  expect(JSON.stringify(t.events.slice(seen))).toContain(id);
  for (const threads of [await h.listThreads(), await (await request("listThreads")).json()] as Thread[][]) expect(threads.map(x => x.id)).toContain(id);
  expect(await (await request("searchThreads", marker)).text()).toContain(id);
  expect((await request("getEvents", id)).ok).toBe(true);
  // Only other computers don't see it.
  expect(backend.desktopView.hidden(id)).toBe(true);
});

it("refuses a phone's answer to a withheld thread's approval", async () => {
  const t = start();
  const h = t.service.handlers;
  const { request } = await pairPhone(t);
  const hidden = await h.createThread({ projectId: NO_PROJECT, prompt: "question", workspace: "local" }) as Thread;
  const approvals = async () => (await h.pendingApprovals()) as { id: string; threadId: string }[];
  await waitFor(() => t.events.some(e => e.type === "approval-requested"), "the question");
  const [approval] = await approvals();
  withhold(t.db, hidden.id);
  expect(await approvals()).toEqual([]);
  expect(await (await request("pendingApprovals")).json()).toEqual([]);
  const answers = { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Lint" };
  expect((await request("answerQuestion", approval.id, answers)).ok).toBe(false);
  expect((await request("resolveApproval", approval.id, false)).ok).toBe(false);
  // Still waiting: neither got through.
  t.db.keepPrivate(hidden.id, 1);
  expect((await approvals()).map(a => a.id)).toEqual([approval.id]);
  await h.interruptThread(hidden.id, true);
});

describe("a performance recording", () => {
  /** The service with the desktop app's recorder. `fail` breaks one stage; `begun` counts Chromium's recordings. */
  async function recorder() {
    const t = start();
    const state = { fail: "", begun: 0, open: false, profiling: 0, shown: [] as string[] };
    const at = (stage: string) => { if (state.fail === stage) throw new Error(`${stage} failed`); };
    const profile = (process: string) => async () => {
      at(`${process} profile`);
      state.profiling++;
      return async () => { state.profiling--; at(`${process} profile's end`); return { process }; };
    };
    vi.spyOn(perf, "startCpuProfile").mockImplementation(profile("backend"));
    const folder = join(t.dir, "traces");
    mkdirSync(folder);
    t.main.recordTrace = traceRecorder({
      startRecording: async () => {
        at("start");
        if (state.open) throw new Error("Chromium is still recording.");
        state.open = true;
        state.begun++;
      },
      stopRecording: async path => {
        state.open = false;
        writeFileSync(path, "{}");
        at("stop");
        return path;
      },
    }, folder, path => state.shown.push(path), profile("main"));
    return { ...t, state, folder, record: (seconds = 1) => t.service.handlers.recordPerfTrace(seconds) };
  }
  afterEach(() => vi.restoreAllMocks());
  const BUSY = "A performance recording is already running. Try again when it's done.";

  it("gives a paired phone the path and nothing else", async () => {
    const t = await recorder();
    await finishedThread(t);
    const { request } = await pairPhone(t);
    const response = await request("recordPerfTrace", 1);
    expect(response.status).toBe(200);
    const path = await response.json();
    expect(t.state.shown).toEqual([path]);
    const stem = basename(path as string, ".json");
    expect(readdirSync(t.folder).sort()).toEqual([`${stem}-backend.cpuprofile`, `${stem}-main.cpuprofile`, `${stem}.json`]);
    for (const seconds of [0, 61, "1"]) expect(await (await request("recordPerfTrace", seconds)).json()).toEqual({ error: "A trace lasts 1 to 60 seconds." });
  });

  it("runs one at a time, whoever asks, also across a backend that was replaced", async () => {
    const t = await recorder();
    const { request } = await pairPhone(t);
    const next = start();
    next.main.recordTrace = t.main.recordTrace;
    const first = t.record();
    await waitFor(() => t.state.begun === 1, "the first recording");
    await expect(t.record()).rejects.toThrow(BUSY);
    await expect(next.service.handlers.recordPerfTrace(1)).rejects.toThrow(BUSY);
    expect(await (await request("recordPerfTrace", 1)).json()).toEqual({ error: BUSY });
    // The refused ones didn't end it.
    expect(t.state.open).toBe(true);
    await expect(first).resolves.toMatch(/\.json$/);
    await expect(next.service.handlers.recordPerfTrace(1)).resolves.toMatch(/\.json$/);
    expect([t.state.begun, t.state.profiling]).toEqual([2, 0]);
  });

  it.each(["backend profile", "start", "main profile", "main profile's end", "stop", "backend profile's end"])("can start again after its %s failed", async stage => {
    const t = await recorder();
    t.state.fail = stage;
    await expect(t.record()).rejects.toThrow(`${stage} failed`);
    expect([t.state.open, t.state.profiling]).toEqual([false, 0]);
    // One that didn't finish leaves no trace behind and shows none.
    if (stage.startsWith("main")) expect([readdirSync(t.folder), t.state.shown]).toEqual([[], []]);
    t.state.fail = "";
    await expect(t.record()).resolves.toMatch(/\.json$/);
  });
});
