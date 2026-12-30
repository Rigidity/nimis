import { fstatSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendEvent, RemoteAccessState } from "@shared/types";
import { call, events, freePort, pair } from "../test/pairedClient";
import { insertPrivate, makeBackend, tempDir, waitFor } from "../test/helpers";
import { Store } from "./db";
import { INSTANCE } from "./httpApi";
import { GLASSES_REPLY_CHARS, UNFINISHED_NOTE } from "./assistant";
import { DEVICE_COOKIE, GLASSES_HINT, HUB_HINT, isTailnetAddress, MAX_UNREAD_EVENTS, normalizeCode, PAIRING_MS, PAIRING_TRIES, REMOTE_CALLS, RemoteAccess, serveStatic, tailnetAddresses } from "./remote";

const running: RemoteAccess[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
});

async function setup(options: { serveHub?: ReturnType<typeof serveStatic>; approvalThread?: (id: string) => string | undefined; tailnetAddresses?: () => string[]; tailnetRetryMs?: number; voice?: (text: string, signal: AbortSignal, from?: "glasses") => Promise<string>;
  proposal?: (id: string) => { threadId: string; browserProfile: boolean } | undefined } = {}) {
  const store = new Store(join(tempDir(), "nimis.db"));
  let now = 1_000_000;
  const changes: RemoteAccessState[] = [];
  const serveApp = vi.fn((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>app</html>");
  });
  const calls = {
    desktop: vi.fn(() => ({ state: { online: true, localName: "desktop", checkRemovals: ["private"], lastUsed: { "private/history": "demo" }, directory: { grant: "private" }, sharing: "view", pending: { name: "private" }, peers: [{ device: "demo", directory: { grant: "private" }, directoryKey: "private", known: [{ id: "x", title: "private" }], sharing: "control" }] } })),
    pendingApprovals: vi.fn(() => [{ id: "q", toolName: "AskUserQuestion" }]),
    answerQuestion: vi.fn(),
    listThreads: vi.fn((): unknown[] => []),
    getEvents: vi.fn((..._args: unknown[]): unknown => ({ version: "v", events: [] })),
    toolOutput: vi.fn((..._args: unknown[]): unknown => "output"),
    titlingThreads: vi.fn((): unknown[] => []),
    compactingThreads: vi.fn((): unknown[] => []),
    liveTasks: vi.fn(() => ({})),
    changeTotals: vi.fn(() => ({})),
    createThread: vi.fn((input: unknown) => input),
    resolveApproval: vi.fn(),
    listProjects: vi.fn(() => [{ id: "p1" }]),
    previewLocalImage: vi.fn(),
    reorderProjects: vi.fn(),
    reorderThreads: vi.fn(),
    readAttachment: vi.fn(),
    sendQueuedMessage: vi.fn(),
    dashboardReply: vi.fn(() => "sent"),
    sendMessage: vi.fn((threadId: unknown, text: unknown) => ({ threadId, text })),
    resendMessage: vi.fn(),
    openThreadIn: vi.fn(() => undefined),
    addProject: vi.fn(() => null),
    getRemoteAccess: vi.fn(() => ({ enabled: true })),
    getComputerStats: vi.fn(() => ({ disk: { free: 1, total: 3 }, cpu: { idle: 5, total: 10 }, ram: null })),
    // A device's change goes to RemoteAccess itself (see handle), as the app's handler would send it.
    updateRemoteAccess: vi.fn(),
    inspectReplyMemory: vi.fn(),
    getAssistantInstructions: vi.fn(),
    getAssistantPresetUpdate: vi.fn(),
    keepAssistantInstructions: vi.fn(),
    getAssistantBrowserProfile: vi.fn(),
    setAssistantBrowserProfile: vi.fn(),
    getAssistantTracking: vi.fn(() => ({ checklist: [], paired: [] })),
    reviewAssistantSettings: vi.fn(),
    cancelAssistantSettings: vi.fn(),
    approveAssistantSettings: vi.fn(),
    approveWorkerRole: vi.fn(),
    placeBrowser: vi.fn(() => undefined),
  };
  // As the backend answers: from every approval, whatever the window's list shows.
  const approvalThread = (id: string) => (calls.pendingApprovals() as { id: string; threadId?: string }[]).find(a => a.id === id)?.threadId;
  const remote = new RemoteAccess({ store, serveApp, onChange: (s) => changes.push(s), now: () => now, approvalThread, proposal: () => undefined, ...options });
  running.push(remote);
  await remote.start(calls as never);
  const port = await freePort();
  return {
    store,
    remote,
    serveApp,
    calls,
    changes,
    port,
    base: `http://127.0.0.1:${port}`,
    advance: (ms: number) => (now += ms),
    async enable() {
      const state = await remote.update({ enabled: true, port });
      expect(state.url).toBe(`http://127.0.0.1:${port}`);
      return state;
    },
  };
}

type Env = Awaited<ReturnType<typeof setup>>;

/** Pairs a device and returns its cookie, as `name=value`. */
async function paired(env: Env, name = "My phone"): Promise<string> {
  const { pairing } = env.remote.startPairing();
  const res = await pair(env, pairing!.code, name);
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

const proposalCalls = ["reviewAssistantSettings", "cancelAssistantSettings", "approveAssistantSettings", "approveWorkerRole"] as const;

describe("RemoteAccess", () => {
  it.each([
    ["getEvents", { version: "v", seq: 4, count: 4 }, { version: "v", events: [] }],
    ["toolOutput", 4, "output"],
    ["dashboardReply", { target: { version: "v" }, text: "Continue" }, "sent"],
  ] as const)("refuses %s for a thread hidden from a page, or after its pairing ended", async (name, arg, answer) => {
    const env = await setup();
    const hidden = new Set<string>();
    vi.spyOn(env.store, "isLocalOnly").mockImplementation(id => hidden.has(id));
    await env.enable();
    const cookie = await paired(env);
    const ask = () => call(env, name, ["t1", arg, "tool"], cookie);
    expect(await (await ask()).json()).toEqual(answer);
    expect(env.calls[name]).toHaveBeenCalledWith("t1", arg, "tool");
    hidden.add("t1");
    expect(await (await ask()).json()).toEqual({ error: "Unavailable." });
    hidden.clear();
    await env.remote.revoke(env.remote.state().devices[0].id);
    expect((await ask()).status).toBe(401);
    expect(env.calls[name]).toHaveBeenCalledTimes(1);
  });

  it("scopes proposal review and decisions to a pending proposal on a visible thread, across paired reconnects", async () => {
    const proposals: Record<string, { threadId: string; browserProfile: boolean }> = {
      ordinary: { threadId: "t1", browserProfile: false },
      browser: { threadId: "t1", browserProfile: true },
      hidden: { threadId: "local-only", browserProfile: false },
    };
    const env = await setup({ proposal: id => proposals[id] });
    vi.spyOn(env.store, "isLocalOnly").mockImplementation(id => id === "local-only");
    await env.enable();
    const cookie = await paired(env);
    const args = (name: string, id: string) => name === "approveAssistantSettings" ? [id, "Edited"] : name === "approveWorkerRole" ? [id, { kind: "role" }] : [id];
    for (const phase of ["initial", "reconnected"]) {
      const stream = await events(env, cookie);
      try {
        for (const name of proposalCalls) {
          env.calls[name].mockClear();
          expect((await call(env, name, args(name, "ordinary"), cookie)).status, `${phase} ${name}`).toBe(200);
          expect(env.calls[name]).toHaveBeenCalledWith(...args(name, "ordinary"));
          for (const id of ["hidden", "missing", 42]) {
            // A hidden thread's proposal is indistinguishable from a missing one.
            const res = await call(env, name, args(name, id as string), cookie);
            expect(await res.json(), `${phase} ${name} ${id}`).toEqual({ error: "This proposal is no longer pending." });
          }
          const browser = await call(env, name, args(name, "browser"), cookie);
          expect(browser.status, `${phase} ${name} browser`).toBe(name === "cancelAssistantSettings" ? 200 : 500);
          expect(env.calls[name]).toHaveBeenCalledTimes(name === "cancelAssistantSettings" ? 2 : 1);
        }
        expect((await call(env, "reviewAssistantSettings", ["ordinary"])).status).toBe(401);
      } finally {
        stream.res.destroy();
      }
    }
  });

  it("blocks local-only calls and events on an open phone stream and after reconnect", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    let stream = await events(env, cookie);
    env.store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    const thread = insertPrivate(env.store, {
      id: "hidden", projectId: "p", title: "sentinelPine495", titleSource: "user", titledAtTurn: 0, status: "idle",
      workspace: "local", cwd: "/tmp", worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null,
      permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
    });
    env.store.insertProject({ id: "hidden-home", assistant: true, name: thread.title, path: "/a", setupScript: "", createdAt: 0 });
    insertPrivate(env.store, { ...thread, assistant: true, projectId: "hidden-home", id: "hidden-assistant" });
    env.store.enqueue({ id: "queued", threadId: thread.id, text: thread.title, fromUser: true, attachments: [], createdAt: 1 });
    for (const marker of ["first", "second"]) {
      if (marker === "second") stream = await events(env, cookie);
      env.remote.broadcast({ type: "project-collapse-changed", projectId: "hidden-home", collapsed: true });
      env.remote.broadcast({ type: "queue-updated", queue: { threadId: thread.id, items: [], paused: thread.title } });
      env.remote.broadcast({ type: "thread-updated", thread });
      env.remote.broadcast({ type: "thread-partial", threadId: thread.id, text: thread.title });
      if (marker === "second") {
        env.store.deleteThread("hidden-assistant");
        env.remote.broadcast({ type: "thread-deleted", threadId: "hidden-assistant" });
        env.remote.broadcast({ type: "thread-partial", threadId: "hidden-assistant", text: thread.title });
      }
      env.remote.broadcast({ type: "assistant-settings-changed", threadId: "hidden-assistant" });
      env.remote.broadcast({ type: "assistant-tracking-changed", threadId: "hidden-assistant" });
      env.remote.broadcast({ type: "assistant-tracking-changed", threadId: "ordinary-assistant" });
      env.remote.broadcast({ type: "thread-partial", threadId: "ordinary", text: marker });
      await waitFor(() => stream.text().includes(marker), "ordinary update");
      expect(stream.text()).toContain('{"type":"assistant-tracking-changed","threadId":"ordinary-assistant"}');
      expect(stream.text()).not.toMatch(/hidden|sentinelPine495/);
      // A private assistant's browser profile stays out of reach, by its home or its thread: refused before reaching Nimis.
      const refused = async (name: string, args: unknown[], label?: string) => {
        const res = await call(env, name, args, cookie);
        expect(res.status, label).toBe(500);
        expect(await res.json(), label).toEqual({ error: "Unavailable." });
      };
      for (const [home, primary] of [["hidden-home", thread.id], ["hidden-home", "ordinary"], ["ordinary-home", "hidden-assistant"]]) {
        await refused("getAssistantBrowserProfile", [home, primary], `${home} ${primary}`);
        await refused("setAssistantBrowserProfile", [home, primary, 0, "alternate"], `${home} ${primary}`);
      }
      await refused("getAssistantTracking", ["hidden-assistant"]);
      expect(env.calls.getAssistantTracking).not.toHaveBeenCalled();
      for (const name of ["getAssistantInstructions", "getAssistantPresetUpdate", "keepAssistantInstructions"] as const) {
        await refused(name, ["hidden-home", 1], name);
        expect(env.calls[name]).not.toHaveBeenCalled();
      }
      expect(env.calls.getAssistantBrowserProfile).not.toHaveBeenCalled();
      expect(env.calls.setAssistantBrowserProfile).not.toHaveBeenCalled();
      expect((await call(env, "inspectReplyMemory", ["hidden-home", thread.id, 1], cookie)).status).toBe(403);
      expect(env.calls.inspectReplyMemory).not.toHaveBeenCalled();
      expect((await call(env, "sendMessage", [thread.id, "hello"], cookie)).ok).toBe(false);
      expect((await call(env, "resendMessage", [thread.id, "uuid"], cookie)).ok).toBe(false);
      expect((await call(env, "readAttachment", [thread.id, "file"], cookie)).ok).toBe(false);
      expect((await call(env, "sendQueuedMessage", ["queued"], cookie)).ok).toBe(false);
      expect(env.calls.readAttachment).not.toHaveBeenCalled();
      expect(env.calls.sendQueuedMessage).not.toHaveBeenCalled();
      expect(env.calls.sendMessage).not.toHaveBeenCalled();
      expect(env.calls.resendMessage).not.toHaveBeenCalled();
      stream.res.destroy();
    }
    for (const [name, hidden, ordinary] of [
      ["previewLocalImage", ["image", thread.id], ["image", "visible"]],
      ["reorderThreads", ["p", [thread.id]], ["p", ["visible"]]],
      ["getAssistantTracking", ["hidden-assistant"], ["ordinary-assistant"]],
      ["reorderProjects", [["hidden-home"]], [["p"]]],
    ] as const) {
      expect((await call(env, name, [...hidden], cookie)).ok).toBe(false);
      expect(env.calls[name]).not.toHaveBeenCalled();
      expect((await call(env, name, [...ordinary], cookie)).ok).toBe(true);
      expect(env.calls[name]).toHaveBeenCalledOnce();
    }
  });

  it("is off until turned on, and listens nowhere", async () => {
    const env = await setup();
    expect(env.remote.state()).toMatchObject({ enabled: false, bind: "localhost", url: null, error: null, pairing: null, devices: [] });
    await expect(fetch(env.base)).rejects.toThrow();
    expect(() => env.remote.startPairing()).toThrow(/Turn on remote access first/);
  });

  it("shares live peer directories with paired clients but withholds pairing settings and offline titles", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const run = (op: string) => call(env, "desktop", [{ op }], cookie);
    expect(await (await run("state")).json()).toEqual({ state: { online: true, peers: [{ device: "demo", directory: { grant: "private" }, directoryKey: "private" }] } });
    for (const op of ["sharing", "lan", "invite", "approve", "pair", "revoke", "reconnect", "update"]) expect((await run(op)).status).toBe(500);
    expect(env.calls.desktop).toHaveBeenCalledTimes(1);
  });

  it("lets a paired phone reload and answer a pending question", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    expect(await (await call(env, "pendingApprovals", [], cookie)).json()).toEqual([{ id: "q", toolName: "AskUserQuestion" }]);
    const args = ["q", { "Which?": "B", "Why?": "my choice" }];
    expect((await call(env, "answerQuestion", args, cookie)).status).toBe(200);
    expect(env.calls.answerQuestion).toHaveBeenCalledWith(...args);
  });

  it("answers nothing but the pairing page without a paired device", async () => {
    const env = await setup();
    await env.enable();

    const page = await fetch(`${env.base}/`, { redirect: "manual" });
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/pair");
    const asset = await fetch(`${env.base}/assets/index.js`, { redirect: "manual" });
    expect(asset.status).toBe(303);
    expect(env.serveApp).not.toHaveBeenCalled();

    const res = await call(env, "listProjects", []);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ unpaired: true });
    expect(env.calls.listProjects).not.toHaveBeenCalled();

    expect((await events(env, "")).status).toBe(401);
    // A made-up or tampered cookie is no better.
    const cookie = await paired(env);
    const [id] = cookie.slice(DEVICE_COOKIE.length + 1).split(".");
    expect((await call(env, "listProjects", [], `${DEVICE_COOKIE}=${id}.wrong`)).status).toBe(401);
    expect((await call(env, "listProjects", [], `${DEVICE_COOKIE}=nobody.${"x".repeat(43)}`)).status).toBe(401);

    const pairPage = await fetch(`${env.base}/pair`);
    expect(pairPage.status).toBe(200);
    expect(pairPage.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(pairPage.headers.get("x-frame-options")).toBe("DENY");
    // no-referrer would make browsers send `Origin: null` on the page's own form and API calls, which are then refused.
    expect(pairPage.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("pairs a device with the one-time code, which then works no more", async () => {
    const env = await setup();
    await env.enable();
    const { pairing } = env.remote.startPairing();
    expect(pairing!.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(env.changes.at(-1)!.pairing).toEqual(pairing);

    // Typed in lower case without the dash still works.
    const res = await pair(env, pairing!.code.replace("-", "").toLowerCase(), "Pixel");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(new RegExp(`^${DEVICE_COOKIE}=[\\w-]+\\.[\\w-]{43};`));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    // Plain HTTP here, so not Secure, or the browser would drop it.
    expect(setCookie).not.toContain("Secure");
    const cookie = setCookie.split(";")[0];

    const state = env.remote.state();
    expect(state.pairing).toBeNull();
    expect(state.devices).toEqual([{ id: expect.any(String), name: "Pixel", createdAt: 1_000_000, lastSeenAt: 1_000_000 }]);
    // Only a hash of the token is kept.
    const token = cookie.split(".")[1];
    expect(JSON.stringify(env.store.getValue("remoteDevices"))).not.toContain(token);

    const ok = await call(env, "sendMessage", ["t1", "hi"], cookie, { origin: env.base });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ threadId: "t1", text: "hi" });
    const app = await fetch(`${env.base}/`, { headers: { cookie } });
    expect(await app.text()).toBe("<html>app</html>");
    // A paired device going to the pairing page is sent on to the app.
    expect((await fetch(`${env.base}/pair`, { headers: { cookie }, redirect: "manual" })).headers.get("location")).toBe("/");

    // Used once, the code is gone.
    expect((await pair(env, pairing!.code)).status).toBe(401);
    expect(env.remote.state().devices).toHaveLength(1);
  });

  it("marks the cookie Secure when it came through HTTPS on this Mac (tailscale serve)", async () => {
    const env = await setup();
    await env.enable();
    const { pairing } = env.remote.startPairing();
    const res = await pair(env, pairing!.code, "Phone", { "x-forwarded-proto": "https" });
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  it("burns the code after too many wrong tries, and refuses an expired one", async () => {
    const env = await setup();
    await env.enable();
    const { pairing } = env.remote.startPairing();
    for (let i = 0; i < PAIRING_TRIES; i++) expect((await pair(env, "AAAA-AAAA")).status).toBe(401);
    expect(env.remote.state().pairing).toBeNull();
    expect((await pair(env, pairing!.code)).status).toBe(401);

    const second = env.remote.startPairing().pairing!;
    env.advance(PAIRING_MS);
    expect(env.remote.state().pairing).toBeNull();
    expect((await pair(env, second.code)).status).toBe(401);
    expect(env.remote.state().devices).toEqual([]);
  });

  it("refuses pairing from another site's page", async () => {
    const env = await setup();
    await env.enable();
    const { pairing } = env.remote.startPairing();
    expect((await pair(env, pairing!.code, "x", { origin: "https://evil.example" })).status).toBe(403);
    expect(env.remote.state().devices).toEqual([]);
  });

  it("lets a paired phone choose an ordinary assistant's browser profile, on a paired stream and after reconnect", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    for (const phase of ["initial", "reconnected"]) {
      const stream = await events(env, cookie);
      try {
        expect((await call(env, "setAssistantBrowserProfile", ["home", "primary", 0, "off"], cookie)).status, phase).toBe(200);
      } finally {
        stream.res.destroy();
      }
    }
    expect(env.calls.setAssistantBrowserProfile).toHaveBeenCalledWith("home", "primary", 0, "off");
  });

  it("shares the host's computer readings only while the phone is paired", async () => {
    const env = await setup();
    await env.enable();
    const read = (cookie?: string) => call(env, "getComputerStats", [], cookie);
    expect((await read()).status).toBe(401);
    const cookie = await paired(env);
    expect(await (await read(cookie)).json()).toEqual({ disk: { free: 1, total: 3 }, cpu: { idle: 5, total: 10 }, ram: null });
    await env.remote.revoke(env.remote.state().devices[0].id);
    expect((await read(cookie)).status).toBe(401);
    expect(env.calls.getComputerStats).toHaveBeenCalledTimes(1);
  });

  it("denies paired access to all local-only operations", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const localOnly = [
      "inspectReplyMemory", "placeBrowser", "listPrivateThreads", "keepPrivateThread",
      "addAccount", "updateAccount", "removeAccount", "accountSignIn", "checkAccount",
    ];
    // Neither are the desktop-only form answer and the event subscription.
    for (const name of [...localOnly, "privateThreads", "setAssistantIntegrationGrants", "connectAssistantCalendar", "onEvent", "answerServerForm", "constructor", "__proto__", "nothing"]) {
      const res = await call(env, name, [], cookie);
      expect(res.status, name).toBe(403);
    }
    expect(env.calls.inspectReplyMemory).not.toHaveBeenCalled();
    expect(env.calls.placeBrowser).not.toHaveBeenCalled();
    const refused = Object.entries(REMOTE_CALLS).filter(([, ok]) => !ok).map(([name]) => name);
    expect(refused.sort()).toEqual(localOnly.sort());

    expect((await call(env, "openThreadIn", ["t1", "finder"], cookie)).status).toBe(200);
    expect(env.calls.openThreadIn).toHaveBeenCalledWith("t1", "finder");
    expect((await call(env, "addProject", ["~/code/app"], cookie)).status).toBe(200);
    expect(env.calls.addProject).toHaveBeenCalledWith("~/code/app");
  });

  it("gives themes the device that's asking, whatever its page says", async () => {
    const env = await setup();
    await env.enable();
    const cookies = [await paired(env, "A"), await paired(env, "B")];
    const [a, b] = env.remote.state().devices.map((d) => d.id);
    const calls = env.calls as Record<string, unknown>;
    const themeState = (calls.themeState = vi.fn(() => ({})));
    const chooseTheme = (calls.chooseTheme = vi.fn(() => ({})));
    const setThemeImage = (calls.setThemeImage = vi.fn(() => "t"));
    await call(env, "themeState", [b], cookies[0]);
    await call(env, "setThemeImage", ["t", null, b], cookies[0]);
    await call(env, "chooseTheme", ["dark", "device", a], cookies[1]);
    expect(themeState).toHaveBeenCalledWith(a);
    expect(setThemeImage).toHaveBeenCalledWith("t", null, a);
    expect(chooseTheme).toHaveBeenCalledWith("dark", "device", b);
  });

  it("tells a paired device which device it is in remote access's state, and only that device", async () => {
    const env = await setup();
    await env.enable();
    const cookies = [await paired(env, "A"), await paired(env, "B")];
    const devices = env.remote.state().devices;
    const calls = env.calls as Record<string, unknown>;
    calls.startRemotePairing = () => env.remote.startPairing();
    calls.revokeRemoteDevice = () => env.remote.state();
    calls.revokeVoiceToken = () => env.remote.revokeVoiceToken();
    calls.revokeGlassesToken = () => env.remote.revokeGlassesToken();
    calls.revokeHubToken = () => env.remote.revokeHubToken();
    for (const [i, cookie] of cookies.entries()) {
      for (const name of ["getRemoteAccess", "updateRemoteAccess", "startRemotePairing", "revokeRemoteDevice", "revokeVoiceToken", "revokeGlassesToken", "revokeHubToken"]) {
        const res = await call(env, name, name === "updateRemoteAccess" ? [{}] : [null], cookie);
        expect(((await res.json()) as RemoteAccessState).thisDevice, `${name} from ${devices[i].name}`).toBe(devices[i].id);
      }
    }
    // The state every page is sent stays the same for all of them.
    expect(env.changes.at(-1)).not.toHaveProperty("thisDevice");
  });

  it("answers a device whose call makes nimis quit, as relaunching does, before closing", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    // Relaunching quits the app, which stops remote access while the call is still being answered.
    (env.calls as Record<string, unknown>).relaunch = async () => void env.remote.stop();
    const res = await call(env, "relaunch", [null], cookie);
    expect(res.status).toBe(200);
    await waitFor(() => env.remote.state().url === null, "remote access to stop");
  });

  it("finishes a reply it was working on when turned off, then closes its connection, and takes nothing new", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    let finish = () => {};
    let answering = false;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    (env.calls as Record<string, unknown>).getUsage = async () => {
      answering = true;
      await slow;
      return "late";
    };
    const pending = call(env, "getUsage", [], cookie);
    await waitFor(() => answering, "the call to start");
    const started = Date.now();
    const off = env.remote.update({ enabled: false });
    finish();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toBe("late");
    expect(res.headers.get("connection")).toBe("close");
    await off;
    // Closed once the reply was out, not after the grace period for replies that hang.
    expect(Date.now() - started).toBeLessThan(500);
    await expect(call(env, "listProjects", [], cookie)).rejects.toThrow();
  });

  it("answers a device that revokes itself, then signs it out", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const [device] = env.remote.state().devices;
    (env.calls as Record<string, unknown>).revokeRemoteDevice = (id: unknown) => env.remote.revoke(id as string | null);
    const res = await call(env, "revokeRemoteDevice", [device.id], cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ devices: [], thisDevice: device.id });
    expect((await call(env, "listProjects", [], cookie)).status).toBe(401);
  });

  it("leaves the server and its streams alone when a change changes nothing", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const stream = await events(env, cookie);
    const changes = env.changes.length;
    await env.remote.update({});
    await env.remote.update({ enabled: true, port: env.port, bind: "localhost" });
    expect(env.changes.length).toBe(changes);
    expect(env.remote.streamCount).toBe(1);
    env.remote.broadcast({ type: "thread-deleted", threadId: "t1" });
    await waitFor(() => stream.text().includes("thread-deleted"), "the event on the same stream");
    stream.res.destroy();
  });

  it("answers a device that turns remote access off or moves it before cutting it off", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const newPort = await freePort();
    const moved = await call(env, "updateRemoteAccess", [{ port: newPort }], cookie);
    expect(moved.status).toBe(200);
    // The address it moves to isn't known until it listens there.
    expect(await moved.json()).toMatchObject({ enabled: true, port: newPort, url: null });
    await waitFor(() => env.remote.state().url === `http://127.0.0.1:${newPort}`, "the move");
    await expect(fetch(`${env.base}/`)).rejects.toThrow();

    const moving = { ...env, base: `http://127.0.0.1:${newPort}` };
    const off = await call(moving, "updateRemoteAccess", [{ enabled: false }], cookie);
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ enabled: false });
    await waitFor(() => env.remote.state().url === null, "the server to stop");
    await expect(fetch(`${moving.base}/`)).rejects.toThrow();
    expect(env.changes.at(-1)).toMatchObject({ enabled: false, url: null });

    // A change that can't be made is refused without touching anything.
    await env.remote.update({ enabled: true, port: newPort });
    const bad = await call(moving, "updateRemoteAccess", [{ port: 80 }], cookie);
    expect(bad.status).toBe(500);
    expect(env.remote.state()).toMatchObject({ enabled: true, port: newPort, url: `http://127.0.0.1:${newPort}` });
  });

  it("refuses calls from another site, or that a plain form could send", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    expect((await call(env, "listProjects", [], cookie, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call(env, "listProjects", [], cookie, { "content-type": "text/plain" })).status).toBe(403);
    expect((await fetch(`${env.base}/api/call/listProjects`, { headers: { cookie } })).status).toBe(405);
    expect(env.calls.listProjects).not.toHaveBeenCalled();
  });

  it("keeps linked Mac alerts off the phone", async () => {
    const env = await setup();
    await env.enable();
    const stream = await events(env, await paired(env));
    await waitFor(() => stream.text().includes("event: hello"), "the greeting");
    env.remote.broadcast({ type: "paired-clear", threadId: "paired/trust/other" });
    env.remote.broadcast({ type: "paired-clear", threadId: "t1" });
    env.remote.broadcast({ type: "paired-attention", threadId: "paired/trust/other", machine: "other", status: "idle" });
    env.remote.broadcast({ type: "thread-attention", threadId: "t1", reason: "finished" });
    await waitFor(() => stream.text().includes("thread-attention"), "the local alert");
    expect(stream.text()).toContain("paired-clear");
    expect(stream.text()).not.toContain("paired/trust/other");
    stream.res.destroy();
  });

  it("streams backend events to paired devices, remote access's own too, but not the Mac's notification clicks", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const stream = await events(env, cookie);
    expect(stream.status).toBe(200);
    // Greeted with the run of nimis it came from, the same on every stream, so a page can tell a restart from a dropped connection.
    await waitFor(() => stream.text().includes("event: hello"), "the greeting");
    expect(stream.text().startsWith(`event: hello\ndata: ${INSTANCE}\n\n`)).toBe(true);
    const second = await events(env, cookie);
    await waitFor(() => second.text().includes("event: hello"), "the second greeting");
    expect(second.text()).toBe(stream.text());
    second.res.destroy();
    env.remote.broadcast({ type: "remote-access-updated", state: env.remote.state() });
    env.remote.broadcast({ type: "open-thread", threadId: "t1" });
    env.remote.broadcast({ type: "themes-changed" });
    const event: BackendEvent = { type: "thread-deleted", threadId: "t1" };
    env.remote.broadcast(event);
    await waitFor(() => stream.text().includes("thread-deleted"), "the event");
    expect(stream.text()).toContain("remote-access-updated");
    expect(stream.text()).toContain("themes-changed");
    expect(stream.text()).not.toContain("thisDevice");
    expect(stream.text()).not.toContain("open-thread");
    // A phone going away leaves nothing behind.
    await waitFor(() => env.remote.streamCount === 1, "the second stream to be forgotten");
    stream.res.destroy();
    await waitFor(() => env.remote.streamCount === 0, "the stream to be forgotten");
  });

  it("sends each stream only what was added to a thread's streaming text, starting whole", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const texts = (stream: Awaited<ReturnType<typeof events>>) => [...stream.text().matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]);
    const first = await events(env, cookie);
    await waitFor(() => env.remote.streamCount === 1, "the first stream");
    env.remote.broadcast({ type: "thread-partial", threadId: "t1", text: "One" });
    const second = await events(env, cookie);
    await waitFor(() => env.remote.streamCount === 2, "the second stream");
    env.remote.broadcast({ type: "thread-partial", threadId: "t1", text: "One two" });
    env.remote.broadcast({ type: "thread-partial", threadId: "t1", text: "One two three" });
    await waitFor(() => texts(first).length === 3 && texts(second).length === 2, "the text");
    expect(texts(first)).toEqual(["One", " two", " three"]);
    expect(texts(second)).toEqual(["One two", " three"]);
    first.res.destroy();
    second.res.destroy();
  });

  it("compresses long answers for a page that takes them", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const threads = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, title: "Héllo" }));
    env.calls.listThreads.mockReturnValue(threads);
    // fetch asks for gzip and unpacks it, as browsers do.
    const long = await call(env, "listThreads", [], cookie);
    expect(long.headers.get("content-encoding")).toBe("gzip");
    expect(await long.json()).toEqual(threads);
    expect((await call(env, "listProjects", [], cookie)).headers.get("content-encoding")).toBeNull();
  });

  it("cuts a revoked device off at once, open streams included", async () => {
    const env = await setup();
    await env.enable();
    const phone = await paired(env, "Phone");
    const laptop = await paired(env, "Laptop");
    const phoneStream = await events(env, phone);
    const laptopStream = await events(env, laptop);
    const phoneId = env.remote.state().devices.find((d) => d.name === "Phone")!.id;

    const state = env.remote.revoke(phoneId);
    expect(state.devices.map((d) => d.name)).toEqual(["Laptop"]);
    // Before the phone's stream has finished closing: writing to it now would throw in the main process.
    env.remote.broadcast({ type: "thread-deleted", threadId: "t1" });
    await waitFor(() => laptopStream.text().includes("thread-deleted"), "the laptop to get the event");
    expect(phoneStream.text()).not.toContain("thread-deleted");
    await waitFor(phoneStream.closed, "the phone's stream to close");
    expect(laptopStream.closed()).toBe(false);
    expect((await call(env, "listProjects", [], phone)).status).toBe(401);
    expect((await call(env, "listProjects", [], laptop)).status).toBe(200);

    env.remote.revoke(null);
    expect(env.remote.state().devices).toEqual([]);
    await waitFor(laptopStream.closed, "the laptop's stream to close");
    expect((await call(env, "listProjects", [], laptop)).status).toBe(401);
  });

  it("stops listening when turned off, and keeps paired devices for next time", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const stream = await events(env, cookie);
    env.remote.startPairing();

    const off = await env.remote.update({ enabled: false });
    expect(off).toMatchObject({ enabled: false, url: null, pairing: null });
    await waitFor(stream.closed, "the stream to close");
    await expect(fetch(env.base)).rejects.toThrow();

    await env.enable();
    expect((await call(env, "listProjects", [], cookie)).status).toBe(200);
  });

  it("listens again after a restart when it was left on", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    await env.remote.stop();

    const again = new RemoteAccess({ store: env.store, serveApp: env.serveApp, onChange: () => {}, approvalThread: () => undefined, proposal: () => undefined });
    running.push(again);
    await again.start(env.calls as never);
    expect(again.state().url).toBe(env.base);
    expect((await call(env, "listProjects", [], cookie)).status).toBe(200);
  });

  it("listens on loopback only, not on this machine's other addresses", async () => {
    const env = await setup();
    await env.enable();
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    if (!lan) return; // No other address to try on this machine.
    const reached = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: lan, port: env.port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    expect(reached).toBe(false);
  });

  it("starts listening once a Tailscale address appears", async () => {
    let addresses: string[] = [];
    const env = await setup({ tailnetAddresses: () => addresses, tailnetRetryMs: 20 });
    const state = await env.remote.update({ enabled: true, bind: "tailnet", port: env.port });
    expect(state.error).toMatch(/no Tailscale address/);
    addresses = ["127.0.0.1"];
    await waitFor(() => env.remote.state().url === env.base, "it to listen");
    expect(env.remote.state().error).toBeNull();
  });

  it("stops looking for a Tailscale address once it no longer listens there", async () => {
    let addresses: string[] = [];
    const env = await setup({ tailnetAddresses: () => addresses, tailnetRetryMs: 20 });
    await env.remote.update({ enabled: true, bind: "tailnet", port: env.port });
    await env.remote.update({ bind: "localhost" });
    const cookie = await paired(env);
    const stream = await events(env, cookie);
    const changes = env.changes.length;
    addresses = ["127.0.0.1"];
    await new Promise((r) => setTimeout(r, 150));
    // A retry left running would restart the server, dropping the stream.
    expect(stream.closed()).toBe(false);
    expect(env.changes.length).toBe(changes);
    stream.res.destroy();
  });

  it("stops listening when a second Tailscale-like address appears after it started", async () => {
    // Another VPN came up first, then Tailscale: which one is the tailnet is now a guess.
    let addresses = ["127.0.0.1"];
    const env = await setup({ tailnetAddresses: () => addresses, tailnetRetryMs: 20 });
    expect((await env.remote.update({ enabled: true, bind: "tailnet", port: env.port })).url).toBe(env.base);
    addresses = ["127.0.0.1", "100.101.1.1"];
    await waitFor(() => env.remote.state().url === null, "it to stop listening");
    expect(env.remote.state().error).toMatch(/More than one address/);
  });

  it("won't guess between several addresses that look like Tailscale's", async () => {
    const env = await setup({ tailnetAddresses: () => ["100.101.1.1", "100.96.0.2"] });
    const state = await env.remote.update({ enabled: true, bind: "tailnet", port: env.port });
    expect(state.url).toBeNull();
    expect(state.error).toMatch(/More than one address.*100\.101\.1\.1, 100\.96\.0\.2/);
  });

  it("drops the stream of a device that stopped reading, and no other", async () => {
    const env = await setup();
    await env.enable();
    const reading = await events(env, await paired(env));
    const cookie = await paired(env, "Asleep");
    const asleep = createConnection(env.port, "127.0.0.1");
    asleep.on("error", () => {});
    asleep.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${env.port}\r\nCookie: ${cookie}\r\n\r\n`);
    asleep.pause();
    await waitFor(() => env.remote.streamCount === 2, "both streams");
    const text = "x".repeat(1024 * 1024);
    let sent = 0;
    // One event larger than the limit, then small ones, each taken by the device that reads before the next.
    const send = async (text: string) => {
      const threadId = `t${++sent}`;
      env.remote.broadcast({ type: "thread-partial", threadId, text });
      await waitFor(() => reading.text().includes(`"${threadId}"`) && reading.text().endsWith("\n\n"), "the event");
    };
    await send("x".repeat(MAX_UNREAD_EVENTS + 1));
    expect(env.remote.streamCount).toBe(2);
    while (env.remote.streamCount === 2 && sent < 40) await send(text);
    expect(env.remote.streamCount).toBe(1);
    await send("still here");
    expect(reading.closed()).toBe(false);
    // It can come straight back.
    const back = await events(env, cookie);
    env.remote.broadcast({ type: "thread-partial", threadId: "new", text: "hello" });
    await waitFor(() => back.text().includes('"hello"'), "the next event");
    asleep.destroy();
    for (const s of [reading, back]) s.res.destroy();
  });

  it("records when a device was last used, at most once a minute", async () => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const pairedAt = env.remote.state().devices[0].lastSeenAt;
    env.advance(30_000);
    await call(env, "listProjects", [], cookie);
    expect(env.remote.state().devices[0].lastSeenAt).toBe(pairedAt);
    const changes = env.changes.length;
    env.advance(31_000);
    await call(env, "listProjects", [], cookie);
    expect(env.remote.state().devices[0].lastSeenAt).toBe(pairedAt + 61_000);
    expect(env.changes.length).toBe(changes + 1);
  });

  describe("the voice shortcut", () => {
    const voice = (env: Env, token: string | null, body: string, type = "application/json") =>
      fetch(`${env.base}/voice`, { method: "POST", headers: { "content-type": type, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });

    it("gives the assistant what was said with the voice token, and answers with what to say back", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text), `You said ${text}.`) });
      await env.enable();
      expect(env.remote.state().voice).toBeNull();
      const { token, state } = env.remote.createVoiceToken();
      expect(state.voice).toEqual({ createdAt: 1_000_000, lastUsedAt: null });
      // Only its hash is kept.
      expect(JSON.stringify(env.store.getValue("remoteVoice"))).not.toContain(token);

      const res = await voice(env, token, JSON.stringify({ text: "hello there" }), "Application/JSON; charset=utf-8");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await res.text()).toBe("You said hello there.");
      // Plain text works too.
      expect(await (await voice(env, token, "and this", "text/plain")).text()).toBe("You said and this.");
      expect(heard).toEqual(["hello there", "and this"]);
      expect(env.remote.state().voice?.lastUsedAt).toBe(1_000_000);
    });

    it("never forwards a targeted shortcut to the default assistant", async () => {
      const heard = vi.fn(async () => "ok");
      const env = await setup({ voice: heard });
      await env.enable();
      const { token } = env.remote.createVoiceToken();
      for (const target of [{ assistantId: "private" }, { assistantId: "stale" }, { threadId: "hidden" }, { privacy: "incognito" }]) {
        expect((await voice(env, token, JSON.stringify({ text: "dictated", ...target }))).status).toBe(400);
      }
      const targeted = JSON.stringify({ text: "dictated", assistantId: "stale" });
      expect((await voice(env, token, targeted, "Application/JSON; charset=utf-8")).status).toBe(400);
      expect((await voice(env, token, targeted, "application/example+json")).status).toBe(415);
      const response = await fetch(env.base + "/voice?assistantId=stale", {
        method: "POST", headers: { authorization: "Bearer " + token }, body: "dictated",
      });
      expect(response.status).toBe(400);
      expect(heard).not.toHaveBeenCalled();
    });

    it("refuses a wrong, missing, replaced or revoked token, and a device's cookie", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text), "ok") });
      await env.enable();
      // None made yet.
      expect((await voice(env, "anything", "{}")).status).toBe(401);
      const { token: first } = env.remote.createVoiceToken();
      expect((await voice(env, null, JSON.stringify({ text: "hi" }))).status).toBe(401);
      expect((await voice(env, `${first}x`, JSON.stringify({ text: "hi" }))).status).toBe(401);
      const cookie = await paired(env);
      const withCookie = await fetch(`${env.base}/voice`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) });
      expect(withCookie.status).toBe(401);
      // A new token replaces the first.
      const { token: second } = env.remote.createVoiceToken();
      expect((await voice(env, first, JSON.stringify({ text: "hi" }))).status).toBe(401);
      expect((await voice(env, second, JSON.stringify({ text: "hi" }))).status).toBe(200);
      expect(env.remote.revokeVoiceToken().voice).toBeNull();
      const revoked = await voice(env, second, JSON.stringify({ text: "hi" }));
      expect(revoked.status).toBe(401);
      expect(await revoked.text()).toMatch(/Settings, Devices, Voice shortcut/);
      expect(heard).toEqual(["hi"]);
      // And the token is no key to the rest of nimis.
      const call = await fetch(`${env.base}/api/call/listProjects`, { method: "POST", headers: { authorization: `Bearer ${second}`, "content-type": "application/json" }, body: "[]" });
      expect(call.status).toBe(401);
    });

    it("refuses a request whose token was turned off while it came in, and tells the assistant when the shortcut stops waiting", async () => {
      const heard: string[] = [];
      let aborted: Promise<void> = Promise.resolve();
      const env = await setup({
        voice: (text, signal) => {
          heard.push(text);
          aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
          return new Promise<string>(() => {});
        },
      });
      await env.enable();
      const { token } = env.remote.createVoiceToken();
      const send = (onResponse: (res: IncomingMessage) => void) => {
        const req = request(`${env.base}/voice`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" } }, onResponse);
        req.on("error", () => {});
        return req;
      };

      // Turned off between the headers and the body.
      const status = await new Promise<number>((resolve) => {
        const req = send((res) => resolve(res.statusCode!));
        req.write("hel");
        setTimeout(() => {
          env.remote.revokeVoiceToken();
          req.end("lo");
        }, 50);
      });
      expect(status).toBe(401);
      expect(heard).toEqual([]);
      expect(env.remote.state().voice).toBeNull();

      // A new token; the shortcut hangs up while the assistant works.
      const { token: next } = env.remote.createVoiceToken();
      const req = request(`${env.base}/voice`, { method: "POST", headers: { authorization: `Bearer ${next}`, "content-type": "text/plain" } });
      req.on("error", () => {});
      req.end("hello");
      await waitFor(() => heard.length === 1, "the assistant hearing it");
      req.destroy();
      await aborted;
    });

    it("keeps a missing assistant folder out of the spoken failure", async () => {
      const dir = tempDir();
      const { backend, runnersCreated } = await makeBackend(dir);
      try {
        const folder = join(dir, "assistant");
        await backend.createAssistant({ folder });
        renameSync(folder, join(dir, "moved"));
        const env = await setup({ voice: (text, signal) => backend.askAssistant(text, { signal }) });
        await env.enable();
        const { token } = env.remote.createVoiceToken();
        const res = await voice(env, token, JSON.stringify({ text: "hi" }));
        expect(res.status).toBe(500);
        expect(await res.text()).toBe("Nimis couldn't answer your voice message.");
        expect(runnersCreated()).toBe(0);
      } finally {
        backend.shutdown();
      }
    });

    it("keeps token storage failures out of speech and stops before dispatch", async () => {
      const heard = vi.fn(async () => "ok");
      const env = await setup({ voice: heard });
      await env.enable();
      const { token } = env.remote.createVoiceToken();
      vi.spyOn(env.store, "setSetting").mockImplementationOnce(() => {
        throw new Error("Cannot write /synthetic/nimis.db");
      });
      const res = await voice(env, token, "hi", "text/plain");
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await res.text()).toBe("Nimis couldn't answer your voice message.");
      expect(heard).not.toHaveBeenCalled();
    });

    it("explains invalid shortcut input without sending it", async () => {
      const heard = vi.fn(async () => "ok");
      const env = await setup({ voice: heard });
      await env.enable();
      const { token } = env.remote.createVoiceToken();
      const res = await voice(env, token, JSON.stringify({ text: "   " }));
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("Nothing was said.");
      expect((await fetch(`${env.base}/voice`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
      expect((await voice(env, token, "{not json")).status).toBe(400);
      expect((await voice(env, token, "x".repeat(20_000), "text/plain")).status).toBe(413);
      expect(heard).not.toHaveBeenCalled();
    });
  });

  it.each(["createHubToken", "revokeHubToken", "desktop"])("checks pairing again before dispatching a pending %s request", async name => {
    const env = await setup();
    await env.enable();
    const cookie = await paired(env);
    const args = name === "desktop" ? [{ op: "thread" }] : [];
    const change = name === "desktop" ? env.calls.desktop : vi.fn(() => name === "createHubToken" ? env.remote.createHubToken() : env.remote.revokeHubToken());
    Object.assign(env.calls, { [name]: change });
    expect((await call(env, name, args, cookie)).status).toBe(200);
    change.mockClear();
    env.advance(65_000);
    const lastSeen = env.remote.state().devices[0].lastSeenAt;
    const req = request(env.base + "/api/call/" + name, { method: "POST", headers: { cookie, "content-type": "application/json" } });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.on("response", resolve).on("error", reject);
    });
    req.write("[");
    await waitFor(() => env.remote.state().devices[0].lastSeenAt !== lastSeen, "paired request started");
    env.remote.revoke(null);
    req.end(JSON.stringify(args).slice(1));
    const res = await response;
    res.resume();
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(change).not.toHaveBeenCalled();
  });

  describe("Even Hub audio", () => {
    function deferredText() {
      let resolve!: (value: string) => void;
      const promise = new Promise<string>(done => { resolve = done; });
      return { promise, resolve };
    }

    async function hub() {
      const voice = vi.fn(async (_text: string, _signal: AbortSignal, _from?: "glasses") => "Short reply");
      const env = await setup({ voice });
      const transcribe = vi.fn(async (_pcm: string) => "Where are we?");
      Object.assign(env.calls, { transcribe, getSettings: () => ({ voiceModel: "turbo" }) });
      vi.spyOn(env.store, "getAssistantThread").mockReturnValue({ id: "default" } as ReturnType<Store["getAssistantThread"]>);
      await env.enable();
      const { token } = env.remote.createHubToken();
      const headers = { origin: "null", authorization: "Bearer " + token, "content-type": "application/octet-stream" };
      const post = (body = Buffer.alloc(8000, 1), suffix = "", extra = {}) =>
        fetch(env.base + "/even/audio" + suffix, { method: "POST", headers: { ...headers, ...extra }, body });
      return { ...env, post, headers, token, transcribe, voice };
    }

    it("serves only the exact, self-contained QR page without a pairing cookie", async () => {
      const dir = tempDir();
      writeFileSync(join(dir, "even-hub.html"), "QR client");
      writeFileSync(join(dir, "index.html"), "private");
      const env = await setup({ serveHub: serveStatic(dir) });
      await env.enable();
      const page = await fetch(env.base + "/even-hub.html");
      expect(await page.text()).toBe("QR client");
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(page.headers.has("set-cookie")).toBe(false);
      for (const path of ["/index.html", "/even-hub.html?x=1", "/even-hub.html/", "/even-hub%2ehtml"]) {
        expect((await fetch(env.base + path, { redirect: "manual" })).status).toBe(303);
      }
      expect((await fetch(env.base + "/even-hub.html", { method: "POST" })).status).toBe(401);
      expect(env.serveApp).not.toHaveBeenCalled();
    });

    it("warns before teaching if Dictation is enabled but Whisper is missing", async () => {
      const env = await hub();
      Object.assign(env.calls, { speechState: async () => ({ status: "unavailable", error: "internal detail" }) });
      const response = await env.post(Buffer.alloc(0));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "Install whisper.cpp on the computer and try Dictation in Settings → Voice." });
      expect(env.transcribe).not.toHaveBeenCalled();
      expect(env.voice).not.toHaveBeenCalled();
    });

    it("allows same-host HTTPS QR audio only with its own bearer and no CORS grant", async () => {
      const env = await hub();
      const origin = env.base.replace("http:", "https:");
      const response = await env.post(undefined, "", { origin });
      expect(await response.json()).toEqual({ reply: "Short reply" });
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect((await env.post(undefined, "", { origin: env.base })).status).toBe(403);
      expect((await env.post(undefined, "", { origin: origin + "0" })).status).toBe(403);
      expect((await env.post(undefined, "", { origin, authorization: "", cookie: await paired(env) })).status).toBe(401);
      expect(env.voice).toHaveBeenCalledTimes(1);
    });

    it("scopes CORS, token and destination to installed audio requests independently of the Custom agent and pairing", async () => {
      const env = await hub();
      const url = env.base + "/even/audio";
      const preflight = await fetch(url, { method: "OPTIONS", headers: { origin: "null" } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
      expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);
      const refused = await env.post(undefined, "", { origin: "https://other.example" });
      expect(refused.status).toBe(403);
      expect(refused.headers.has("access-control-allow-origin")).toBe(false);
      expect((await fetch(url, { method: "POST" })).status).toBe(403);
      expect((await env.post(undefined, "?threadId=x")).status).toBe(400);
      expect((await env.post(undefined, "", { "content-type": "application/json" })).status).toBe(415);
      const custom = env.remote.createGlassesToken().token;
      expect((await env.post(undefined, "", { authorization: "Bearer " + custom })).status).toBe(401);
      expect((await env.post(undefined, "", { authorization: "", cookie: await paired(env) })).status).toBe(401);
      for (const path of ["/even", "/voice", "/api/call/listProjects"]) {
        expect((await fetch(env.base + path, { method: "POST", headers: env.headers })).status).toBe(401);
      }
      expect(JSON.stringify(env.store.getValue("remoteEvenHub"))).not.toContain(env.token);
      expect(await (await env.post(Buffer.alloc(0))).json()).toEqual({ ready: true });
      env.remote.createHubToken();
      expect((await env.post()).status).toBe(401);
      expect(env.transcribe).not.toHaveBeenCalled();
      expect(env.voice).not.toHaveBeenCalled();
    });

    it("transcribes locally, drops control phrases and noise, and never dispatches a stop check", async () => {
      const env = await hub();
      for (const text of ["Stop listening!", "please STOP, listening.", "Stop listenin’", "one thing. stop listening now", "[Stop listening]"]) {
        env.transcribe.mockResolvedValueOnce(text);
        expect(await (await env.post()).json()).toEqual({ stop: true });
      }
      env.transcribe.mockResolvedValueOnce("(Stop listening.)");
      expect(await (await env.post(undefined, "/stop")).json()).toEqual({ stop: true });
      env.transcribe.mockResolvedValueOnce("[BLANK_AUDIO]").mockResolvedValueOnce("Thank you.");
      for (const suffix of ["", "", "/stop"]) expect(await (await env.post(undefined, suffix)).json()).toEqual({ ignored: true });
      expect(env.voice).not.toHaveBeenCalled();
      const samples = Buffer.alloc(8000, 2);
      expect(await (await env.post(samples)).json()).toEqual({ reply: "Short reply" });
      expect(env.transcribe).toHaveBeenLastCalledWith(samples.toString("base64"));
      expect(env.voice).toHaveBeenCalledWith("Where are we?\n\n" + HUB_HINT, expect.any(AbortSignal), "glasses");
      expect(env.remote.state().hub?.lastUsedAt).toBe(1_000_000);
    });

    it("checks setup before capture and leads with a failure warning on a long partial reply", async () => {
      const env = await hub();
      env.voice.mockResolvedValueOnce("Done. ".repeat(100) + UNFINISHED_NOTE);
      expect(await (await env.post()).json()).toMatchObject({ reply: expect.stringMatching(/^Unfinished/) });
      Object.assign(env.calls, { getSettings: () => ({ voiceModel: "off" }) });
      expect((await env.post(Buffer.alloc(0))).status).toBe(503);
      expect((await env.post()).status).toBe(503);
      expect(env.transcribe).toHaveBeenCalledTimes(1);
    });

    it("bounds clips, simultaneous work and requests per minute and hides errors", async () => {
      const env = await hub();
      expect((await env.post(Buffer.alloc(640_002))).status).toBe(413);
      expect((await env.post(Buffer.alloc(6401))).status).toBe(400);
      expect((await env.post(Buffer.alloc(640))).status).toBe(400);
      expect(env.transcribe).not.toHaveBeenCalled();
      env.transcribe.mockRejectedValueOnce(new Error("private words"));
      expect(await (await env.post()).text()).not.toContain("private");
      for (let i = 0; i < 8; i++) expect((await env.post(Buffer.alloc(0))).status).toBe(200);
      expect((await env.post()).status).toBe(429);
      env.advance(60_000);
      const reply = deferredText();
      env.voice.mockReturnValueOnce(reply.promise);
      const asking = env.post();
      await waitFor(() => env.voice.mock.calls.length === 1, "question");
      expect((await env.post()).status).toBe(429);
      env.transcribe.mockResolvedValueOnce("stop listening");
      expect(await (await env.post(undefined, "/stop")).json()).toEqual({ stop: true });
      reply.resolve("done");
      expect((await asking).status).toBe(200);
      expect(env.voice).toHaveBeenCalledTimes(1);
    });

    it.each(["Voice off", "different assistant"])("rechecks before dispatch after %s", async change => {
      const env = await hub();
      const pending = deferredText();
      env.transcribe.mockReturnValueOnce(pending.promise);
      const response = env.post();
      await waitFor(() => env.transcribe.mock.calls.length === 1, "transcribing");
      if (change === "Voice off") Object.assign(env.calls, { getSettings: () => ({ voiceModel: "off" }) });
      else vi.mocked(env.store.getAssistantThread).mockReturnValue({ id: "another" } as ReturnType<Store["getAssistantThread"]>);
      pending.resolve("Late question");
      expect((await response).status).toBe(503);
      expect(env.voice).not.toHaveBeenCalled();
    });

    it("times out without dispatching even when Whisper finishes later", async () => {
      const env = await hub();
      const pending = deferredText();
      env.transcribe.mockReturnValueOnce(pending.promise);
      const schedule = globalThis.setTimeout;
      const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number, ...args: unknown[]) =>
        schedule(() => Reflect.apply(fn, undefined, args), ms === 30_000 ? 50 : ms)) as typeof setTimeout);
      try {
        expect((await env.post()).status).toBe(504);
        expect((await env.post()).status).toBe(429);
        pending.resolve("Late transcript");
        await new Promise(resolve => setImmediate(resolve));
        expect(env.voice).not.toHaveBeenCalled();
      } finally {
        timer.mockRestore();
      }
    });

    it("doesn't dispatch a late transcript after revocation or disconnect", async () => {
      const env = await hub();
      for (const disconnect of [true, false]) {
        const pending = deferredText();
        env.transcribe.mockReturnValueOnce(pending.promise);
        const controller = new AbortController();
        const response = fetch(env.base + "/even/audio", { method: "POST", headers: env.headers, body: Buffer.alloc(8000), signal: controller.signal }).catch(() => null);
        await waitFor(() => env.transcribe.mock.calls.length === (disconnect ? 1 : 2), "transcribing");
        expect((await env.post()).status).toBe(429);
        if (disconnect) {
          controller.abort();
          await response;
          await new Promise(resolve => setTimeout(resolve, 50));
        } else env.remote.revokeHubToken();
        pending.resolve("do something");
        if (!disconnect) expect((await response)?.status).toBe(401);
        await new Promise(resolve => setImmediate(resolve));
        expect(env.voice).not.toHaveBeenCalled();
      }
    });
  });

  describe("Even G2 glasses", () => {
    const ask = (env: Env, token: string | null, body: unknown, path = "/even/v1/chat/completions") =>
      fetch(`${env.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "EvenCore/1.0", "x-openclaw-agent-id": "main", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    type Answer = { id: string; choices: { message: { content: string } }[]; error: { message: string; type: string } };
    const json = async (res: Response) => (await res.json()) as Answer;
    /** What Even's Custom agent sends: only the current question, with a fixed model. */
    const question = (content: unknown) => ({ model: "openclaw", messages: [{ role: "user", content }] });

    it("answers the last user message as a chat completion, telling the assistant to be brief", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text), "  Blue lantern.\n") });
      await env.enable();
      expect(env.remote.state().glasses).toBeNull();
      const { token, state } = env.remote.createGlassesToken();
      expect(state.glasses).toEqual({ createdAt: 1_000_000, lastUsedAt: null });
      expect(JSON.stringify(env.store.getValue("remoteGlasses"))).not.toContain(token);
      // Separate from the voice shortcut's.
      expect(state.voice).toBeNull();

      const res = await ask(env, token, question("  What did I ask you to remember?  "));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      const body = await json(res);
      expect(body).toMatchObject({ object: "chat.completion", model: "nimis", choices: [{ index: 0, message: { role: "assistant", content: "Blue lantern." }, finish_reason: "stop" }] });
      expect(body.id).toMatch(/^chatcmpl-/);
      expect(heard).toEqual([`What did I ask you to remember?\n\n${GLASSES_HINT}`]);
      expect(env.remote.state().glasses?.lastUsedAt).toBe(1_000_000);
    });

    it("takes the question from odd but valid payloads, at the base or full address", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text.replace(`\n\n${GLASSES_HINT}`, "")), "ok") });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const history = { messages: [{ role: "system", content: "ignored" }, { role: "user", content: "first" }, { role: "assistant", content: "x" }, { role: "user", content: [{ type: "text", text: "second" }, { type: "image_url", image_url: { url: "data:" } }, { type: "text", text: "part" }] }] };
      for (const path of ["/even/v1/chat/completions", "/even/chat/completions", "/even/v1", "/even", "/even/"]) {
        expect((await ask(env, token, history, path)).status, path).toBe(200);
      }
      expect(heard).toEqual(Array(5).fill("second\npart"));
    });

    it("refuses requests with nothing to ask, without sending them", async () => {
      const heard = vi.fn(async () => "ok");
      const env = await setup({ voice: heard });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const empty = [{}, { messages: [] }, { messages: "hi" }, { messages: [{ role: "assistant", content: "hi" }] }, question("   "), question(null), question([{ type: "image_url" }]), question([null, 3]), null, [], JSON.stringify("hi")];
      for (const body of empty) {
        const res = await ask(env, token, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect((await json(res)).error.message).toBe("Nothing was asked.");
      }
      const broken = await ask(env, token, "{not json");
      expect(broken.status).toBe(400);
      expect((await json(broken)).error.type).toBe("invalid_request_error");
      expect((await ask(env, token, question("x".repeat(70_000)))).status).toBe(413);
      expect((await fetch(`${env.base}/even/v1/chat/completions`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
      expect(heard).not.toHaveBeenCalled();
      // Refused requests don't count as use.
      expect(env.remote.state().glasses?.lastUsedAt).toBeNull();
    });

    it("refuses a destination it can't honor instead of asking the default assistant", async () => {
      const heard = vi.fn(async () => "ok");
      const env = await setup({ voice: heard });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      for (const target of [{ assistantId: "private" }, { threadId: "hidden" }, { projectId: "p1" }, { privacy: "incognito" }, { incognito: true }]) {
        const res = await ask(env, token, { ...question("hi"), ...target });
        expect(res.status, JSON.stringify(target)).toBe(400);
        expect((await json(res)).choices[0].message.content).toBe("Unsupported destination.");
      }
      expect((await ask(env, token, question("hi"), "/even/v1/chat/completions?assistantId=private")).status).toBe(400);
      expect(heard).not.toHaveBeenCalled();
      // Ordinary OpenAI fields are ignored.
      expect((await ask(env, token, { ...question("hi"), temperature: 0.2, max_tokens: 100, user: "someone", stream: false })).status).toBe(200);
      expect(heard).toHaveBeenCalledOnce();
    });

    it("notes the token's use at most once a minute", async () => {
      const env = await setup({ voice: async () => "ok" });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      await ask(env, token, question("one"));
      env.advance(30_000);
      await ask(env, token, question("two"));
      expect(env.remote.state().glasses?.lastUsedAt).toBe(1_000_000);
      env.advance(31_000);
      await ask(env, token, question("three"));
      expect(env.remote.state().glasses?.lastUsedAt).toBe(1_061_000);
    });

    it("lists one model for the app's check, only with the token", async () => {
      const env = await setup({ voice: async () => "ok" });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      for (const path of ["/even/v1/models", "/even/models", "/even", "/even/v1", "/even/v1/"]) {
        const res = await fetch(`${env.base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status).toBe(200);
        expect(await json(res)).toEqual({ object: "list", data: [{ id: "nimis", object: "model", created: 0, owned_by: "nimis" }] });
        expect((await fetch(`${env.base}${path}`)).status).toBe(401);
      }
      expect((await fetch(`${env.base}/even/v1/models`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    });

    it("tells the assistant the question came from the glasses, and the shortcut's didn't", async () => {
      const from: unknown[] = [];
      const env = await setup({ voice: async (_text, _signal, source) => (from.push(source), "Short answer.") });
      await env.enable();
      const glasses = env.remote.createGlassesToken().token;
      expect((await ask(env, glasses, question("hi"))).status).toBe(200);
      const shortcut = env.remote.createVoiceToken().token;
      expect((await fetch(`${env.base}/voice`, { method: "POST", headers: { "content-type": "text/plain", authorization: `Bearer ${shortcut}` }, body: "hi" })).status).toBe(200);
      expect(from).toEqual(["glasses", undefined]);
    });

    it("streams the whole reply as one event when asked to", async () => {
      const env = await setup({ voice: async () => "Short answer." });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const res = await ask(env, token, { ...question("hi"), stream: true });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      const events = (await res.text()).split("\n\n").filter(Boolean);
      expect(events.at(-1)).toBe("data: [DONE]");
      const chunks = events.slice(0, -1).map((e) => JSON.parse(e.replace(/^data: /, "")));
      expect(chunks.map((c) => c.choices[0].delta.content ?? "").join("")).toBe("Short answer.");
      expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
      // Only a real true streams.
      const plain = await ask(env, token, { ...question("hi"), stream: "true" });
      expect(plain.headers.get("content-type")).toMatch(/^application\/json/);
    });

    it("streams a long reply cut short, answering the last user message", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text), "word ".repeat(200).trim()) });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const res = await ask(env, token, { stream: true, messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] });
      const content = (await res.text()).split("\n\n").filter((e) => e.startsWith("data: {")).map((e) => JSON.parse(e.slice(6)).choices[0].delta.content ?? "").join("");
      expect(content.length).toBeLessThanOrEqual(GLASSES_REPLY_CHARS);
      expect(content.endsWith("…")).toBe(true);
      expect(heard).toEqual([`c\n\n${GLASSES_HINT}`]);
    });

    it("cuts a long reply at a word to what the glasses show", async () => {
      const long = "word ".repeat(200).trim();
      const env = await setup({ voice: async () => long });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const content: string = (await json(await ask(env, token, question("hi")))).choices[0].message.content;
      expect(content.length).toBeLessThanOrEqual(GLASSES_REPLY_CHARS);
      expect(content).toMatch(/^word( word)*…$/);
    });

    it("keeps the note that a failed turn didn't finish when cutting its reply", async () => {
      const env = await setup({ voice: async () => `${"word ".repeat(100).trim()} (The assistant's turn didn't finish.)` });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const content = (await json(await ask(env, token, question("hi")))).choices[0].message.content;
      expect(content.length).toBeLessThanOrEqual(GLASSES_REPLY_CHARS);
      expect(content).toMatch(/^word( word)*… \(The assistant's turn didn't finish\.\)$/);
    });

    it("never cuts a character in half", async () => {
      const env = await setup({ voice: async () => "🙂".repeat(300) });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const content = (await json(await ask(env, token, question("hi")))).choices[0].message.content;
      expect(content.length).toBeLessThanOrEqual(GLASSES_REPLY_CHARS);
      expect(content).toMatch(/^(🙂)+…$/u);
    });

    it("refuses a wrong, missing, replaced or revoked token, the voice token and a device's cookie", async () => {
      const heard: string[] = [];
      const env = await setup({ voice: async (text) => (heard.push(text), "ok") });
      await env.enable();
      expect((await ask(env, "anything", question("hi"))).status).toBe(401);
      const { token: first } = env.remote.createGlassesToken();
      const { token: voiceToken } = env.remote.createVoiceToken();
      expect((await ask(env, null, question("hi"))).status).toBe(401);
      expect((await ask(env, `${first}x`, question("hi"))).status).toBe(401);
      expect((await ask(env, voiceToken, question("hi"))).status).toBe(401);
      const cookie = await paired(env);
      const withCookie = await fetch(`${env.base}/even/v1/chat/completions`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(question("hi")) });
      expect(withCookie.status).toBe(401);
      // And the glasses token isn't the voice shortcut's.
      expect((await fetch(`${env.base}/voice`, { method: "POST", headers: { authorization: `Bearer ${first}`, "content-type": "text/plain" }, body: "hi" })).status).toBe(401);
      const { token: second } = env.remote.createGlassesToken();
      expect((await ask(env, first, question("hi"))).status).toBe(401);
      // A live glasses token is no key to the rest of nimis.
      for (const [path, init] of [
        ["/api/call/listProjects", { method: "POST", body: "[]" }],
        ["/api/call/createGlassesToken", { method: "POST", body: "[]" }],
        ["/api/events", {}],
        ["/", {}],
        ["/even/v1/embeddings", { method: "POST", body: "{}" }],
        ["/evenx/v1/chat/completions", { method: "POST", body: JSON.stringify(question("hi")) }],
        ["/even/v1/chat%2Fcompletions", { method: "POST", body: JSON.stringify(question("hi")) }],
        ["/v1/chat/completions", { method: "POST", body: JSON.stringify(question("hi")) }],
      ] as const) {
        const res = await fetch(`${env.base}${path}`, { ...init, redirect: "manual", headers: { authorization: `Bearer ${second}`, "content-type": "application/json" } });
        expect([303, 401], path).toContain(res.status);
      }
      expect(env.calls.listProjects).not.toHaveBeenCalled();
      expect(env.serveApp).not.toHaveBeenCalled();
      expect(env.remote.state().glasses).not.toBeNull();
      expect((await ask(env, second, question("hi"))).status).toBe(200);
      expect(env.remote.revokeGlassesToken().glasses).toBeNull();
      // Turning the glasses off leaves the voice shortcut alone.
      expect(env.remote.state().voice).not.toBeNull();
      const revoked = await ask(env, second, question("hi"));
      expect(revoked.status).toBe(401);
      // The wearer sees why: the glasses reportedly show only the reply's content.
      const refusal = await json(revoked);
      expect(refusal.error.message).toMatch(/Even G2 glasses/);
      expect(refusal.choices[0].message.content).toBe(refusal.error.message);
      expect(heard).toEqual([`hi\n\n${GLASSES_HINT}`]);
    });

    it("refuses a request whose token was turned off while it came in, and tells the assistant when the glasses stop waiting", async () => {
      const heard: string[] = [];
      let aborted: Promise<void> = Promise.resolve();
      const env = await setup({
        voice: (text, signal) => {
          heard.push(text);
          aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
          return new Promise<string>(() => {});
        },
      });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const send = (bearer: string, onResponse?: (res: IncomingMessage) => void) => {
        const req = request(`${env.base}/even/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } }, onResponse);
        req.on("error", () => {});
        return req;
      };
      const body = JSON.stringify(question("hello"));
      const status = await new Promise<number>((resolve) => {
        const req = send(token, (res) => resolve(res.statusCode!));
        req.write(body.slice(0, 5));
        setTimeout(() => {
          env.remote.revokeGlassesToken();
          req.end(body.slice(5));
        }, 50);
      });
      expect(status).toBe(401);
      expect(heard).toEqual([]);

      const { token: next } = env.remote.createGlassesToken();
      const req = send(next);
      req.end(body);
      await waitFor(() => heard.length === 1, "the assistant hearing it");
      req.destroy();
      await aborted;
    });

    it("keeps backend failures and token storage failures off the glasses", async () => {
      const env = await setup({
        voice: async () => {
          throw new Error("Couldn't open /Users/someone/private/assistant");
        },
      });
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      const res = await ask(env, token, question("hi"));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: { message: "Nimis couldn't answer.", type: "server_error" },
        choices: [{ index: 0, message: { role: "assistant", content: "Nimis couldn't answer." }, finish_reason: "stop" }],
      });

      const heard = vi.fn(async () => "ok");
      const other = await setup({ voice: heard });
      await other.enable();
      const { token: otherToken } = other.remote.createGlassesToken();
      vi.spyOn(other.store, "setSetting").mockImplementationOnce(() => {
        throw new Error("Cannot write /synthetic/nimis.db");
      });
      const failed = await ask(other, otherToken, question("hi"));
      expect(failed.status).toBe(500);
      expect(JSON.stringify(await failed.json())).not.toContain("synthetic");
      expect(heard).not.toHaveBeenCalled();
    });

    it("says so when this Nimis can't take questions", async () => {
      const env = await setup();
      await env.enable();
      const { token } = env.remote.createGlassesToken();
      expect((await ask(env, token, question("hi"))).status).toBe(503);
    });

    it("asks the real assistant through askAssistant", async () => {
      const dir = tempDir();
      const { backend } = await makeBackend(dir);
      try {
        await backend.createAssistant({ folder: join(dir, "assistant") });
        const env = await setup({ voice: (text, signal) => backend.askAssistant(text, { signal }) });
        await env.enable();
        const { token } = env.remote.createGlassesToken();
        const res = await ask(env, token, question("remember blue lantern"));
        expect(res.status).toBe(200);
        // The fake agent repeats what it was sent: the question, with the hint to be brief.
        expect((await json(res)).choices[0].message.content).toMatch(/^You said: remember blue lantern\.\s+\(Asked through my Even G2 glasses/);
      } finally {
        backend.shutdown();
      }
    });
  });

  it("refuses an oversized pairing form without reading it all", async () => {
    const env = await setup();
    await env.enable();
    const { pairing } = env.remote.startPairing();
    const body = new URLSearchParams({ code: pairing!.code, name: "x".repeat(10_000) }).toString();
    const res = await fetch(`${env.base}/pair`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body }).catch(() => null);
    // A 413, unless the connection is closed before the answer is read.
    if (res) expect(res.status).toBe(413);
    expect(env.remote.state().devices).toEqual([]);
  });

  it("binds to the tailnet address, and says so when there's none", async () => {
    const none = await setup({ tailnetAddresses: () => [] });
    const state = await none.remote.update({ enabled: true, bind: "tailnet", port: none.port });
    expect(state.url).toBeNull();
    expect(state.error).toMatch(/no Tailscale address/);

    // Loopback stands in for the Tailscale address, which a test machine doesn't have.
    const env = await setup({ tailnetAddresses: () => ["127.0.0.1"] });
    expect((await env.remote.update({ enabled: true, bind: "tailnet", port: env.port })).url).toBe(env.base);
  });

  it("reports a port that's taken, and refuses bad settings", async () => {
    const env = await setup();
    await env.enable();
    const other = await setup();
    const state = await other.remote.update({ enabled: true, port: env.port });
    expect(state.url).toBeNull();
    expect(state.error).toMatch(/already in use/);

    await expect(env.remote.update({ port: 80 })).rejects.toThrow(/1024 to 65535/);
    await expect(env.remote.update({ port: 1.5 })).rejects.toThrow();
    await expect(env.remote.update({ bind: "0.0.0.0" as never })).rejects.toThrow(/Unknown address/);
    expect(env.remote.state()).toMatchObject({ bind: "localhost", port: env.port });
  });
});

describe("remote helpers", () => {
  it("recognizes Tailscale addresses", () => {
    expect(isTailnetAddress("100.64.0.1")).toBe(true);
    expect(isTailnetAddress("100.127.255.254")).toBe(true);
    expect(isTailnetAddress("100.128.0.1")).toBe(false);
    expect(isTailnetAddress("100.63.0.1")).toBe(false);
    expect(isTailnetAddress("192.168.1.5")).toBe(false);
  });

  it("finds the Tailscale address on Tailscale's interface only", () => {
    const v4 = (address: string, internal = false) => ({ address, family: "IPv4" as const, internal, netmask: "", mac: "", cidr: null });
    expect(
      tailnetAddresses({
        lo0: [v4("127.0.0.1", true)],
        en0: [v4("192.168.1.5"), v4("100.70.1.2")], // a carrier or hotspot handing out CGNAT addresses
        utun4: [v4("100.101.102.103"), { address: "fd7a:115c:a1e0::1", family: "IPv6", internal: false, netmask: "", mac: "", cidr: null, scopeid: 0 }],
        utun5: [v4("10.0.0.1")],
        tailscale0: [v4("100.64.0.9")],
      }),
    ).toEqual(["100.101.102.103", "100.64.0.9"]);
  });

  it("normalizes typed codes", () => {
    expect(normalizeCode(" abcd-ef23 ")).toBe("ABCDEF23");
  });
});

describe("serveStatic", () => {
  it("serves the built files and nothing outside them", async () => {
    const dir = tempDir();
    const root = join(dir, "renderer");
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<html></html>");
    writeFileSync(join(root, "assets", "app.js"), "console.log(1)");
    writeFileSync(join(dir, "secret.txt"), "secret");
    const serve = serveStatic(root);
    const { createServer: createHttp } = await import("node:http");
    const server = createHttp(serve);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const index = await fetch(`${base}/`);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await index.text()).toBe("<html></html>");
      expect(index.headers.get("cache-control")).toBe("no-cache");
      // Named after its contents, so it's fetched once per build.
      const script = await fetch(`${base}/assets/app.js`);
      expect(script.headers.get("content-type")).toContain("javascript");
      expect(script.headers.get("cache-control")).toContain("immutable");
      expect(script.headers.get("content-encoding")).toBe("gzip");
      expect(await script.text()).toBe("console.log(1)");
      const plain = await fetch(`${base}/assets/app.js`, { headers: { "accept-encoding": "identity" } });
      expect(plain.headers.get("content-length")).toBe("14");
      expect(await plain.text()).toBe("console.log(1)");
      expect((await fetch(`${base}/..%2Fsecret.txt`)).status).toBe(404);
      expect((await fetch(`${base}/assets/..%2F..%2Fsecret.txt`)).status).toBe(404);
      expect((await fetch(`${base}/assets`)).status).toBe(404);
      expect((await fetch(`${base}/missing.js`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it("closes the file when the page goes away partway", async () => {
    const root = tempDir();
    const file = join(root, "big.bin");
    writeFileSync(file, Buffer.alloc(32 * 1024 * 1024));
    const { ino } = statSync(file);
    const { createServer: createHttp, get } = await import("node:http");
    const server = createHttp(serveStatic(root));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    // Only this file's: earlier tests' files and connections may still be closing.
    const open = () =>
      readdirSync("/dev/fd").filter((fd) => {
        try {
          return fstatSync(Number(fd)).ino === ino;
        } catch {
          return false;
        }
      }).length;
    try {
      for (let i = 0; i < 10; i++) {
        // Takes the first piece of it, then hangs up.
        await new Promise<void>((done) => {
          const req = get({ port, path: "/big.bin", agent: false }, (res) => res.once("data", () => req.destroy()));
          req.on("error", () => {});
          req.on("close", done);
        });
      }
      await waitFor(() => open() === 0, "the files to be closed");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

it("never starts a private thread for a paired device, nor asks it about the ones left", async () => {
  const env = await setup();
  await env.enable();
  const cookie = await paired(env);
  const input = { projectId: "p", prompt: "x", workspace: "local" };
  for (const bad of [null, "x", 1, ...["private", "incognito", "unknown", null].map(privacy => ({ ...input, privacy }))]) {
    expect((await call(env, "createThread", [bad], cookie)).ok).toBe(false);
  }
  for (const good of [{ ...input, privacy: "ordinary" }, input, { ...input, account: "claude:work" }]) expect((await call(env, "createThread", [good], cookie)).ok).toBe(true);
  expect(env.calls.createThread).toHaveBeenCalledTimes(3);
  // A phone may pick an account, though not change any.
  expect(env.calls.createThread).toHaveBeenLastCalledWith(expect.objectContaining({ account: "claude:work" }));
  const table = env.calls as unknown as Record<string, ReturnType<typeof vi.fn>>;
  for (const name of ["listPrivateThreads", "keepPrivateThread"]) {
    table[name] = vi.fn();
    expect((await call(env, name, ["x"], cookie)).status, name).toBe(403);
    expect(table[name]).not.toHaveBeenCalled();
  }
});

it("refuses every paired call that names a private thread, its queue or its images", async () => {
  const env = await setup();
  await env.enable();
  const cookie = await paired(env);
  env.store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
  const row = { projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp",
    worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium",
    costUsd: 0, error: null, createdAt: 0, updatedAt: 0 } as const;
  const hidden = insertPrivate(env.store, { ...row, id: "hidden" });
  env.store.enqueue({ id: "q-hidden", threadId: hidden.id, text: "x", attachments: [], createdAt: 0 });
  const table = env.calls as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const scoped = Object.entries(REMOTE_CALLS).filter(([, scope]) => typeof scope === "string") as [string, string][];
  expect(scoped.length).toBeGreaterThan(20);
  expect(scoped.map(([name]) => name)).toEqual(expect.arrayContaining(["sideChat", "askSideChat", "stopSideChat", "closeSideChat", "latestReply"]));
  for (const [name, scope] of scoped) {
    table[name] ??= vi.fn();
    table[name].mockClear();
    const args = scope === "queued" ? ["q-hidden"] : scope === "image" ? ["/tmp/x.png", hidden.id] : scope === "reorder" ? ["p", [hidden.id]] : [hidden.id];
    expect((await call(env, name, args, cookie)).ok, name).toBe(false);
    expect(table[name], name).not.toHaveBeenCalled();
  }
});

it("finds an approval's thread itself, not from a list", async () => {
  const env = await setup({ approvalThread: id => (id === "a-hidden" ? "hidden" : undefined) });
  await env.enable();
  const cookie = await paired(env);
  env.store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
  insertPrivate(env.store, { projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp",
    worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium",
    costUsd: 0, error: null, createdAt: 0, updatedAt: 0, id: "hidden" });
  // No list has it.
  env.calls.pendingApprovals.mockReturnValue([]);
  expect((await call(env, "resolveApproval", ["a-hidden", true], cookie)).ok).toBe(false);
  expect((await call(env, "answerQuestion", ["a-hidden", {}], cookie)).ok).toBe(false);
  expect(env.calls.resolveApproval).not.toHaveBeenCalled();
  expect(env.calls.answerQuestion).not.toHaveBeenCalled();
});

it("says which device a dashboard answer came from, whatever the page says", async () => {
  const env = await setup();
  await env.enable();
  await paired(env, "Tablet");
  const cookie = await paired(env, "My phone");
  const calls = env.calls as unknown as Record<string, unknown>;
  const answer = (calls.answerDashboardItem = vi.fn(() => null));
  expect((await call(env, "answerDashboardItem", [{ id: "a", client: "page", device: "The Mac" }], cookie)).ok).toBe(true);
  expect(answer).toHaveBeenCalledWith({ id: "a", client: "page", device: "The Mac" }, "My phone");
});

it("doesn't tell a paired device that a project holds private threads", async () => {
  const env = await setup();
  await env.enable();
  const cookie = await paired(env);
  env.store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
  insertPrivate(env.store, { projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp",
    worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium",
    costUsd: 0, error: null, createdAt: 0, updatedAt: 0, id: "hidden" });
  const removeProject = vi.fn();
  (env.calls as unknown as Record<string, unknown>).removeProject = removeProject;
  const response = await call(env, "removeProject", ["p"], cookie);
  expect(response.ok).toBe(false);
  expect(JSON.stringify(await response.json())).not.toContain("private");
  expect(removeProject).not.toHaveBeenCalled();
  expect(() => env.store.assertRemovable("p")).toThrow("Answer what to do with this project's private threads before removing it.");
});
