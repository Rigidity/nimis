// What PairedThread.tsx does besides rendering: all of its effects run here after each render, and the page it gives
// everything to is replaced by one that keeps what it was given. How that page looks is in pairedPage.test.ts.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopDirectory, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS_FEATURE } from "@shared/pairedCalls";
import type { Settings, Thread } from "@shared/types";
import { type PairedHost, pairedSession, setPairedPeers, startKey, unsure, withPairedThreads } from "./pairedApi";
import { pairedId } from "./pairedId";
import { PairedNewThread, PairedThread } from "./PairedThread";

const page = vi.hoisted(() => ({ props: {} as Record<string, unknown>, effects: [] as (() => unknown)[], focused: true, loaded: undefined as unknown }));
const keep = vi.hoisted(() => (props: Record<string, unknown>) => ((page.props = props), null));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    // What a new thread's page loads is there at once.
    useState: (first: unknown) => (page.loaded ? [page.loaded, () => {}] : real.useState(first)),
    useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
    useEffect: (effect: () => unknown) => void page.effects.push(effect),
  };
});
vi.mock("@shared/attention", async (original) => ({ ...await original<object>(), autoReadAllowed: () => true }));
vi.mock("./ThreadView", () => ({ ThreadView: keep, HostNotices: ({ host }: { host: PairedHost }) => host.unconfirmed?.text ?? null }));
vi.mock("./NewThread", () => ({ NewThread: keep }));
vi.mock("./firstLoad", () => ({ useLoadOnce: (load: () => Promise<void>) => void load() }));
vi.mock("./alerts", () => ({ useWindowFocused: () => page.focused }));

const ID = pairedId("trust", "t1");
const settings = { voice: {}, autoRead: "all", accounts: [{ key: "claude:here" }] } as unknown as Settings;
const thread = { id: "t1", projectId: "p", title: "Work", status: "idle", links: [], attentionAt: 7 } as unknown as Thread;
const directory = { grant: "g", control: true, projects: [{ id: "p", name: "demo", path: "/demo" }], threads: [thread], tasks: {} } as unknown as DesktopDirectory;
const peer = { trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory } as unknown as DesktopState;
let read: object, asked: Record<string, unknown>[];
const open = vi.fn();

beforeEach(() => {
  page.focused = true;
  page.loaded = undefined;
  open.mockClear();
  asked = [];
  read = { events: [], conversation: { thread, approvals: [{ id: "a1", threadId: "t1" }], wake: "w", partial: null, more: false, turns: [], queue: { threadId: "t1", paused: null, items: [] }, page: { settings: {}, usage: {} } } };
  const api = withPairedThreads({ onEvent: () => () => {}, desktop: async ({ request }: { request: { kind: string } }) => {
    if (request.kind === "read") return read;
    asked.push(request);
    return { value: {} };
  } } as never);
  vi.stubGlobal("window", { nimis: api });
  setPairedPeers([]);
  setPairedPeers([peer]);
});

function show(there: Partial<DesktopState> = {}, props: object = {}) {
  page.effects = [];
  page.props = {};
  const html = renderToStaticMarkup(createElement(PairedThread, {
    id: "t1", peer: { ...peer, ...there }, directory, error: "", open, onOpenReading() {}, settings, attentionSettings: settings, loadRemoteImages: false, commands: { current: null }, onStatus() {}, onFork() {}, ...props,
  } as never));
  const undo = page.effects.map((effect) => effect()).filter((f): f is () => void => typeof f === "function");
  return { html, props: page.props, close: () => undo.forEach((f) => f()) };
}

it("tells the thread's computer what was seen here, while it's looked at and can be told", async () => {
  await pairedSession(ID).load();
  const told = (there?: Partial<DesktopState>) => {
    asked = [];
    show(there).close();
    return asked;
  };
  expect(told()).toEqual([{ kind: "seen", at: 7, id: "t1", wake: "w" }, { kind: "dismiss", approval: "a1", id: "t1", wake: "w" }]);
  expect(told({ online: false })).toEqual([]);
  page.focused = false;
  expect(told()).toEqual([]);
});

it("tells the app how the thread stands, and gives the page what its computer sent with it", async () => {
  read = { ...read, conversation: { ...(read as { conversation: object }).conversation, thread: { ...thread, attentionAt: null }, replyReceipt: "r1", canSteer: true, page: { settings: {}, usage: {}, tasks: { subagents: 2, otherTasks: 0 } } } };
  await pairedSession(ID).load();
  const onStatus = vi.fn();
  const fork = { ...thread, id: "t2", title: "Fork", forkedFrom: { threadId: "t1", seq: 3 } };
  const { props, close } = show({}, { onStatus, directory: { ...directory, threads: [thread, fork] } });
  expect(onStatus).toHaveBeenCalledWith({ id: "t1", status: "idle", attentionAt: null });
  // Without a time to wait on, what it's told it saw is the reply.
  expect(asked[0]).toMatchObject({ kind: "seen", at: "r1" });
  expect(props).toMatchObject({ tasks: { subagents: 2, otherTasks: 0 }, onOpenThread: open, host: { canSteer: true } });
  expect(JSON.stringify(props.family)).toContain('"t2"');
  close();
  expect(onStatus).toHaveBeenLastCalledWith();
});

it("lets another message go once the user has checked on an unsure one", async () => {
  await pairedSession(ID).load();
  unsure.set(ID, "It may not have arrived.");
  const before = show();
  const { unconfirmed } = before.props.host as PairedHost;
  expect(unconfirmed!.text).toBe("It may not have arrived.");
  unconfirmed!.onChecked();
  const after = show();
  expect((after.props.host as PairedHost).unconfirmed).toBeUndefined();
  after.close();
  before.close();
});

it("forks the thread its computer knows, and goes by that computer's settings", async () => {
  read = { ...read, conversation: { ...(read as { conversation: object }).conversation, page: { settings: { bypassAsks: "approve" }, usage: {} } } };
  await pairedSession(ID).load();
  const onFork = vi.fn();
  const { props, close } = show({}, { onFork, settings: { ...settings, bypassAsks: "ask" } });
  expect(props.settings).toMatchObject({ voice: {}, bypassAsks: "approve" });
  // Its accounts aren't shared, and this computer's aren't the thread's.
  expect((props.settings as Settings).accounts).toBeUndefined();
  (props.onFork as (...args: unknown[]) => void)("p", ID, 3);
  expect(onFork).toHaveBeenCalledWith("p", "t1", 3);
  close();
});

it("reads replies aloud only once what came before has been shown", async () => {
  const session = pairedSession(ID);
  await session.load();
  const { props, close } = show();
  expect(props.automaticReading).toBe(false);
  await vi.waitFor(() => expect(session.get().current).toBe(true), 5000);
  const later = show();
  expect(later.props.automaticReading).toBe(true);
  later.close();
  close();
});

it("says a thread is gone once it was deleted or hidden there", async () => {
  const session = pairedSession(ID);
  await session.load();
  read = { missingThread: true };
  const { close } = show();
  await vi.waitFor(() => expect(session.get().missing).toBe(true));
  const gone = show();
  expect(gone.html).toContain("no longer available on Studio");
  gone.close();
  close();
});

it("asks for a new thread's settings there again once the user is back", () => {
  page.loaded = { settings: {}, usage: {}, templates: [] };
  const asks = (focused: boolean, online = true) => {
    [page.focused, page.effects, asked] = [focused, [], []];
    renderToStaticMarkup(createElement(PairedNewThread, { peer: { ...peer, online }, directory, error: "", open, projectId: "p", request: 0, settings } as never));
    asked = [];
    page.effects.forEach((effect) => effect());
    return asked.map((r) => r.call);
  };
  expect(asks(true)).toEqual(["getSettings", "getUsage", "listTemplates"]);
  expect(asks(false)).toEqual([]);
  expect(asks(true, false)).toEqual([]);
});

it("opens a thread started there by the id its computer knows, and holds another while one is unsure", async () => {
  const start = (there: object = {}) => {
    page.props = {};
    return renderToStaticMarkup(createElement(PairedNewThread, { peer, directory, error: "", open, projectId: "p", request: 0, settings, ...there } as never));
  };
  page.loaded = { settings: { branchPrefix: "there/" }, usage: { claude: "theirs" }, templates: [{ id: "x" }] };
  start();
  expect(page.props).toMatchObject({ held: false, machine: "Studio", settings: { voice: {}, branchPrefix: "there/" }, usage: { claude: "theirs" }, templates: [{ id: "x" }] });
  expect((page.props.settings as Settings).accounts).toBeUndefined();
  (page.props.onCreated as (thread: unknown, here: boolean) => void)({ id: pairedId("trust", "t2"), title: "New" }, true);
  expect(open).toHaveBeenCalledWith("t2");
  // The user has gone elsewhere meanwhile, so it's only mentioned.
  (page.props.onCreated as (thread: unknown, here: boolean) => void)({ id: pairedId("trust", "t3"), title: "Other" }, false);
  expect(open).toHaveBeenCalledTimes(1);
  start({ peer: { ...peer, online: false } });
  expect(page.props.held).toBe(true);
  unsure.set(startKey(pairedId("trust", "p")), "It may not have started.");
  expect(start()).toContain("It may not have started.");
  expect(page.props.held).toBe(true);
  unsure.set(startKey(pairedId("trust", "p")), null);
});
