import { autoReadAllowed } from "@shared/attention";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Project, Thread } from "@shared/types";
import { showError } from "./errors";
import { drafts } from "./drafts";
import { loadHostPlatform } from "./hostPlatform";
import { localWindow } from "./localWindow";
import { useBrowserPanel } from "./BrowserPanel";
import { useLoadOnce } from "./firstLoad";
import { useSideChat } from "./SideChat";
import { useAssistantTracking, useBackendState, useDashboard, useLiveTasks, useThreadEvents, useQueueLoad, useThreadQueue } from "./state";

// Mount once and inspect state again after promise jobs drain. The actual
// subscription, event handlers, snapshot reads and pruning run unchanged.
const hooks = vi.hoisted(() => ({
  values: [] as unknown[], index: 0, mounted: false,
  effects: [] as { deps: unknown[]; cleanup: () => void }[], effect: 0,
}));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect(effect: () => () => void, deps: unknown[]) {
    const i = hooks.effect++;
    const before = hooks.effects[i];
    if (before && deps.every((dep, k) => Object.is(dep, before.deps[k]))) return;
    before?.cleanup?.();
    hooks.effects[i] = { deps, cleanup: effect() };
  },
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!hooks.mounted) hooks.values[i] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[i], (value: unknown) => {
      hooks.values[i] = typeof value === "function" ? value(hooks.values[i]) : value;
    }];
  },
  useRef(current: unknown) {
    const i = hooks.index++;
    if (!hooks.mounted) hooks.values[i] = { current };
    return hooks.values[i];
  },
  useCallback: (callback: unknown) => callback,
}));
const page = vi.hoisted(() => ({ viaHttp: false, collapseToolCalls: "routine" as "none" | "routine" }));
vi.mock("./httpBridge", async importOriginal => ({ ...await importOriginal<typeof import("./httpBridge")>(), viaHttp: () => page.viaHttp }));
vi.mock("./errors", async importOriginal => ({ ...await importOriginal<typeof import("./errors")>(), showError: vi.fn() }));
vi.mock("./hostPlatform", () => ({ loadHostPlatform: vi.fn(async () => {}) }));
vi.mock("./localWindow", () => ({ localWindow: vi.fn(() => true) }));
vi.mock("./drafts", () => ({ drafts: { prune: vi.fn(), discardThread: vi.fn() } }));

afterEach(() => {
  for (const { cleanup } of hooks.effects.splice(0)) cleanup?.();
  hooks.mounted = false;
  hooks.values.length = 0;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function mount() {
  const listeners = new Set<(event: unknown) => void>();
  const api = {
    onEvent(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listProjects: vi.fn(async (): Promise<unknown> => []),
    listThreads: vi.fn(async (): Promise<unknown> => []),
    pendingApprovals: vi.fn(async (): Promise<unknown> => []),
    getUsage: vi.fn(async (): Promise<unknown> => ({})),
    titlingThreads: vi.fn(async (): Promise<unknown> => []),
    compactingThreads: vi.fn(async (): Promise<unknown> => []),
    liveTasks: vi.fn(async (): Promise<unknown> => ({})),
    getQueue: vi.fn(async (_threadId?: string): Promise<unknown> => null),
    getDashboard: vi.fn(async (): Promise<unknown> => ({ items: [] })),
    getAssistantTracking: vi.fn(async (): Promise<unknown> => ({ checklist: [], paired: [] })),
    getEvents: vi.fn(async (): Promise<unknown> => ({ version: "a", events: [] })),
    toolOutput: vi.fn(async (): Promise<unknown> => "output"),
    getSettings: vi.fn(async (): Promise<unknown> => ({})),
    sideChat: vi.fn(async (): Promise<unknown> => []),
    getBrowser: vi.fn(async (): Promise<unknown> => null),
    once: vi.fn(async () => {}),
    updateProject: async () => {},
    reorderProjects: vi.fn(async () => {}),
    reorderThreads: vi.fn(async () => {}),
    listTemplates: vi.fn(async (): Promise<unknown[]> => []),
    listPrivateThreads: vi.fn(async (): Promise<unknown> => ({ threads: [], unread: 0, copies: [] })),
  };
  vi.stubGlobal("window", { nimis: api });
  function render() {
    hooks.index = hooks.effect = 0;
    const state = { ...useBackendState(), ...useQueueLoad("t"), side: useSideChat("t"), browser: useBrowserPanel("t"), once: useLoadOnce(api.once), dialogQueue: useThreadQueue("dialog"), live: useLiveTasks("t"), assistant: useAssistantTracking("t"), dashboard: useDashboard(), timeline: useThreadEvents("t", showError, page.collapseToolCalls) };
    hooks.mounted = true;
    return state;
  }
  return { api, render, emit: (event: unknown) => listeners.forEach(listener => listener(event)) };
}

const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));

it("asks for only the events a thread's page lacks after a resync", async () => {
  const { api, render, emit } = mount();
  const event = (seq: number) => ({ threadId: "t", seq, at: seq, event: { kind: "user", text: String(seq) } });
  api.getEvents.mockResolvedValueOnce({ version: "a", events: [event(1), event(2)] }).mockResolvedValueOnce({ version: "a", events: [event(3)] });
  render();
  await drain();
  emit({ type: "resync" });
  await drain();
  expect(api.getEvents.mock.calls).toEqual([["t", { version: null, seq: 0, count: 0 }], ["t", { version: "a", seq: 2, count: 2 }]]);
  expect(render().timeline).toMatchObject({ events: [event(1), event(2), event(3)], loaded: true });
});

it("says why a thread's history is missing, and offers to try again unless it already is", async () => {
  const { api, render } = mount();
  const event = { threadId: "t", seq: 1, at: 1, event: { kind: "user", text: "1" } };
  api.getEvents.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ version: "a", events: [event] });
  // The callback stays the first render's, as useCallback keeps it.
  const { retry } = render().timeline;
  await drain();
  expect(render().timeline).toMatchObject({ events: [], loaded: true, missing: "offline" });
  retry!();
  expect(render().timeline).toMatchObject({ missing: "offline", retry: undefined });
  await drain();
  expect(render().timeline).toMatchObject({ events: [event], missing: null });
  expect(showError).not.toHaveBeenCalled();
});

it("says in place why the lists or settings couldn't be loaded, tries again, and toasts only once they're there", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { api, render, emit } = mount();
  api.listThreads.mockRejectedValue(new Error("busy"));
  api.getSettings.mockRejectedValue(new Error("locked"));
  render();
  await vi.advanceTimersByTimeAsync(0);
  expect(render()).toMatchObject({ loaded: false, listsMissing: { reason: "busy" }, settings: null, settingsMissing: { reason: "locked" } });

  // By itself, and when asked: the button waits for the answer.
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.listThreads).toHaveBeenCalledTimes(2);
  api.listThreads.mockResolvedValueOnce([{ id: "t" }]);
  render().listsMissing!.retry!();
  expect(render().listsMissing).toEqual({ reason: "busy", retry: undefined });
  await vi.advanceTimersByTimeAsync(0);
  expect(render()).toMatchObject({ loaded: true, threads: [{ id: "t" }], listsMissing: null, settingsMissing: { reason: "locked", retry: expect.any(Function) } });
  api.getSettings.mockResolvedValueOnce({ jiraSite: "x" });
  render().settingsMissing!.retry!();
  await vi.advanceTimersByTimeAsync(0);
  expect(render()).toMatchObject({ settings: { jiraSite: "x" }, settingsMissing: null });
  expect(showError).not.toHaveBeenCalled();

  // The settings didn't ask for the lists again.
  expect(api.listThreads).toHaveBeenCalledTimes(3);

  // Both are on screen now, so a failed refresh leaves them there, and isn't repeated.
  const asked = api.listThreads.mock.calls.length;
  emit({ type: "resync" });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(render()).toMatchObject({ threads: [{ id: "t" }], listsMissing: null, settings: { jiraSite: "x" }, settingsMissing: null });
  expect(api.listThreads).toHaveBeenCalledTimes(asked + 1);
  expect(vi.mocked(showError).mock.calls.map(([err]) => (err as Error).message).sort()).toEqual(["busy", "locked"]);
});

it("doesn't repeat the toasts of everything else while it tries the lists again, and stops with the page", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { api, render, emit } = mount();
  for (const read of [api.listProjects, api.listThreads, api.getUsage, api.listTemplates, api.titlingThreads, api.getSettings]) read.mockRejectedValue(new Error("busy"));
  render();
  await vi.advanceTimersByTimeAsync(0);
  expect(showError).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(api.getUsage).toHaveBeenCalledTimes(3);
  expect(showError).toHaveBeenCalledTimes(3);
  // An event that reads the settings again takes over from a retry on its way, and still says and retries.
  emit({ type: "read-aloud-enabled", enabled: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(render().settingsMissing).toEqual({ reason: "busy", retry: expect.any(Function) });
  expect(showError).toHaveBeenCalledTimes(3);
  const slow = delayed<unknown>();
  api.getSettings.mockReturnValueOnce(slow.promise.then(() => { throw new Error("busy"); }));
  render().settingsMissing!.retry!();
  for (const { cleanup } of hooks.effects.splice(0)) cleanup?.();
  slow.resolve(null);
  const asked = api.getSettings.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(api.getSettings).toHaveBeenCalledTimes(asked);
});

it("runs a page's own load once, and again when asked after it failed", async () => {
  const { api, render } = mount();
  api.once.mockRejectedValueOnce(new Error("busy"));
  render();
  await drain();
  expect(render().once).toMatchObject({ reason: "busy" });
  render().once!.retry!();
  expect(render().once).toEqual({ reason: "busy", retry: undefined });
  await drain();
  expect(render().once).toBeNull();
  expect(api.once).toHaveBeenCalledTimes(2);
});

it("toasts a queue that fails to load where nothing else would say so", async () => {
  const { api, render } = mount();
  api.getQueue.mockImplementation(async (id?: string) => { if (id === "dialog") throw new Error("busy"); return null; });
  render();
  await drain();
  expect(vi.mocked(showError).mock.calls).toEqual([[new Error("busy")]]);
  expect(render().missing).toBeNull();
});

it("says why a thread's queue, side chat and page couldn't be loaded, until they are", async () => {
  const { api, render, emit } = mount();
  const answers = ["busy", "still busy"];
  api.getQueue.mockImplementation(async (id) => {
    if (id === "t" && answers.length) throw new Error(answers.shift());
    return null;
  });
  for (const read of [api.sideChat, api.getBrowser]) read.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("still busy"));
  render();
  await drain();
  expect(render()).toMatchObject({ queue: null, missing: { reason: "busy" }, side: { exchanges: [], missing: { reason: "busy" } }, browser: { state: null, known: false, missing: { reason: "busy" } } });
  const parts = () => { const { missing, side, browser } = render(); return [missing, side.missing, browser.missing]; };
  for (const part of parts()) part!.retry!();
  expect(parts()).toEqual(Array(3).fill({ reason: "busy", retry: undefined }));
  await drain();
  expect(parts()).toMatchObject(Array(3).fill({ reason: "still busy", retry: expect.any(Function) }));

  // An update can bring them before the user tries again. Part of a side chat isn't all of it.
  const exchange = { question: "Why?", answer: "Because.", status: "done", activity: null, error: null };
  emit({ type: "side-chat-updated", threadId: "t", from: 1, exchanges: [exchange] });
  expect(render().side).toMatchObject({ exchanges: [], missing: { reason: "still busy" } });
  emit({ type: "side-chat-updated", threadId: "t", exchanges: [exchange] });
  emit({ type: "queue-updated", queue: { threadId: "t", items: [] } });
  emit({ type: "browser-updated", threadId: "t", state: { url: "http://localhost/" } });
  expect(parts()).toEqual([null, null, null]);
  const there = { queue: { items: [] }, side: { exchanges: [exchange] }, browser: { known: true, state: { url: "http://localhost/" } } };
  expect(render()).toMatchObject(there);
  expect(showError).not.toHaveBeenCalled();
  // So a refresh that fails later leaves them.
  answers.push("busy again");
  for (const read of [api.sideChat, api.getBrowser]) read.mockRejectedValueOnce(new Error("busy again"));
  emit({ type: "resync" });
  await drain();
  expect(parts()).toEqual([null, null, null]);
  expect(render()).toMatchObject(there);
});

it("leaves out old tool output over HTTP, and puts it in the timeline when it's fetched", async () => {
  onTestFinished(() => void Object.assign(page, { viaHttp: false, collapseToolCalls: "routine" }));
  const first = { version: null, seq: 0, count: 0 };
  const event = (result: object, seq = 1) => ({ threadId: "t", seq, at: 1, event: { kind: "tool-results", results: [{ toolId: "a", isError: false, ...result }] } });
  const other = event({ text: "", leftOut: true }, 2);
  page.viaHttp = true;
  const { api, render, emit } = mount();
  api.getEvents.mockResolvedValueOnce({ version: "a", events: [event({ text: "", leftOut: true }), other] });
  const { loadOutput } = render().timeline;
  await drain();
  expect(api.getEvents.mock.calls).toEqual([["t", { ...first, leaveOutOldOutput: true }]]);
  api.toolOutput.mockRejectedValueOnce(new Error("offline"));
  await expect(loadOutput(1, "a")).rejects.toThrow("offline");
  await loadOutput(1, "a");
  expect(api.toolOutput).toHaveBeenCalledWith("t", 1, "a");
  expect(render().timeline.events).toEqual([event({ text: "output" }), other]);
  // Every card shows its output now, so it's all loaded, and stays when that changes back.
  api.getEvents.mockClear();
  api.getEvents.mockResolvedValue({ version: "a", events: [event({ text: "all of it" }), event({ text: "all of it" }, 2)] });
  page.collapseToolCalls = "none";
  expect(render().timeline).toMatchObject({ events: [event({ text: "output" }), other], loaded: true });
  await drain();
  const all = { version: null, seq: 2, count: 2 };
  expect(api.getEvents.mock.calls).toEqual([["t", all]]);
  page.collapseToolCalls = "routine";
  expect(render().timeline).toMatchObject({ events: [event({ text: "all of it" }), event({ text: "all of it" }, 2)], loaded: true });
  emit({ type: "resync" });
  await drain();
  expect(api.getEvents.mock.calls).toEqual([["t", all], ["t", { ...all, version: "a" }]]);
});

it("says where a thread may lack messages after a failed catch-up, and offers to try again", async () => {
  const { api, render, emit } = mount();
  const event = (seq: number) => ({ threadId: "t", seq, at: seq, event: { kind: "user", text: String(seq) } });
  api.getEvents.mockResolvedValueOnce({ version: "a", events: [event(1)] }).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ version: "a", events: [event(1), event(2), event(3)] });
  render();
  await drain();
  emit({ type: "resync" });
  emit({ type: "thread-event", event: event(3) });
  await drain();
  const { timeline } = render();
  expect(timeline).toMatchObject({ events: [event(1), event(3)], missing: null, gaps: { after: [1], reason: "offline" } });
  timeline.retry!();
  expect(render().timeline).toMatchObject({ gaps: { after: [1] }, retry: undefined });
  await drain();
  expect(render().timeline).toMatchObject({ events: [event(1), event(2), event(3)], gaps: null });
  expect(render().timeline.retry).toBeDefined();
  expect(showError).not.toHaveBeenCalled();
});

it("loads a thread once, with all tool output, when every card shows it", async () => {
  onTestFinished(() => void Object.assign(page, { viaHttp: false, collapseToolCalls: "routine" }));
  Object.assign(page, { viaHttp: true, collapseToolCalls: "none" });
  const { api, render } = mount();
  render();
  await drain();
  expect(api.getEvents.mock.calls).toEqual([["t", { version: null, seq: 0, count: 0 }]]);
});

it("asks which system runs Nimis on startup, and again after a resync in case that failed", () => {
  const { render, emit } = mount();
  render();
  expect(loadHostPlatform).toHaveBeenCalledOnce();
  emit({ type: "resync" });
  expect(loadHostPlatform).toHaveBeenCalledTimes(2);
});

it("distinguishes loading, failed and retried role reads before declaring a draft stale", async () => {
  const { api, render } = mount();
  const role = { id: "role" };
  api.listTemplates.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([role]);
  expect(render()).toMatchObject({ templatesLoaded: false, retryTemplates: undefined });
  await drain();
  const failed = render();
  expect(failed.templatesLoaded).toBe(false);
  failed.retryTemplates!();
  expect(render()).toMatchObject({ templatesLoaded: false, retryTemplates: undefined });
  await drain();
  expect(render()).toMatchObject({ templatesLoaded: true, templates: [role], retryTemplates: undefined });
});

it("offers retry after a failed role refresh without dropping the previous list", async () => {
  const { api, render, emit } = mount();
  const role = { id: "role", updatedAt: 1 };
  api.listTemplates.mockResolvedValueOnce([role]).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
  render();
  await drain();
  expect(render().templatesLoaded).toBe(true);
  emit({ type: "templates-changed" });
  await drain();
  const failed = render();
  expect(failed).toMatchObject({ templatesLoaded: false, templates: [role] });
  failed.retryTemplates!();
  expect(render().templatesLoaded).toBe(false);
  await drain();
  expect(render()).toMatchObject({ templatesLoaded: true, templates: [], retryTemplates: undefined });
});

it("replays approval requests once and removes even unseen resolved and deleted rows", async () => {
  const { api, render, emit } = mount();
  const read = delayed<unknown[]>();
  api.pendingApprovals.mockReturnValueOnce(read.promise);
  render();
  const request = { id: "a", threadId: "t" };
  emit({ type: "approval-requested", request });
  emit({ type: "approval-requested", request });
  emit({ type: "approval-requested", request: { id: "new" } });
  emit({ type: "approval-resolved", id: "done" });
  emit({ type: "thread-deleted", threadId: "gone" });
  read.resolve([{ id: "done" }, request, { id: "old", threadId: "gone" }, { id: "keep" }]);
  await drain();
  expect(render().approvals).toEqual([request, { id: "keep" }, { id: "new" }]);
});

it("keeps what was typed in a private thread that waits for an answer, and drops nothing when it can't tell", async () => {
  const { api, render, emit } = mount();
  api.listThreads.mockResolvedValue([{ id: "t" }]);
  api.listPrivateThreads.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ threads: [{ id: "withheld" }], unread: 0, copies: [] });
  render();
  await drain();
  expect(drafts.prune).not.toHaveBeenCalled();
  emit({ type: "resync" });
  await drain();
  expect(drafts.prune).toHaveBeenCalledExactlyOnceWith(new Set(["t", "withheld"]), new Set());
});

it("drops nothing by an outdated list while it asks about private threads", async () => {
  const { api, render, emit } = mount();
  const asked = delayed<unknown>();
  const threads = delayed<unknown[]>();
  api.listPrivateThreads.mockReturnValueOnce(asked.promise);
  render();
  await drain();
  api.listThreads.mockReturnValueOnce(threads.promise);
  emit({ type: "resync" });
  asked.resolve({ threads: [], unread: 0, copies: [] });
  await drain();
  expect(drafts.prune).not.toHaveBeenCalled();
  threads.resolve([{ id: "new" }]);
  await drain();
  expect(drafts.prune).toHaveBeenCalledExactlyOnceWith(new Set(["new"]), new Set());
});

it("doesn't ask about private threads on a paired device, which is refused", async () => {
  vi.mocked(localWindow).mockReturnValueOnce(false);
  const { api, render } = mount();
  render();
  await drain();
  expect(api.listPrivateThreads).not.toHaveBeenCalled();
  expect(drafts.prune).toHaveBeenCalledOnce();
});

it("prunes only against reconciled membership after both reads and a superseding project save", async () => {
  const { api, render, emit } = mount();
  const projects = delayed<unknown[]>();
  const threads = delayed<unknown[]>();
  api.listThreads.mockReturnValueOnce(threads.promise);
  // The superseded initial read never finishes.
  api.listProjects.mockReturnValueOnce(delayed<unknown>().promise).mockReturnValueOnce(projects.promise);
  const state = render();
  const save = state.syncProject("p", {});
  await drain();
  emit({ type: "project-collapse-changed", projectId: "p", collapsed: true });
  await state.upsertProject(Promise.resolve({ id: "local" } as Project));
  await state.upsertThread(Promise.resolve({ id: "new", position: 1 } as Thread));
  emit({ type: "thread-updated", thread: { id: "t", position: 2 } });
  emit({ type: "thread-deleted", threadId: "gone" });
  threads.resolve([{ id: "gone" }, { id: "t", position: 3 }]);
  await drain();
  expect(drafts.prune).not.toHaveBeenCalled();
  emit({ type: "thread-updated", thread: { id: "late", position: 4 } });
  projects.resolve([{ id: "p", collapsed: false }]);
  await save;
  await drain();
  expect(render().projects).toContainEqual({ id: "p", collapsed: true });
  expect(render().threads.map(t => [t.id, t.position])).toEqual([["new", 1], ["t", 2], ["late", 4]]);
  expect(drafts.prune).toHaveBeenCalledExactlyOnceWith(new Set(["new", "t", "late"]), new Set(["p", "local"]));
});

it("ignores previous reconnects and protects current activity, usage, queues and task IDs", async () => {
  const { api, render, emit } = mount();
  render();
  const stale = delayed<unknown[]>();
  const activity = delayed<unknown>();
  for (const read of [api.listThreads, api.listProjects, api.pendingApprovals, api.titlingThreads, api.compactingThreads, api.getQueue]) {
    read.mockReturnValueOnce(stale.promise);
  }
  api.getUsage.mockReturnValueOnce(stale.promise);
  api.liveTasks.mockReturnValueOnce(stale.promise).mockReturnValueOnce(stale.promise);
  emit({ type: "resync" });
  emit({ type: "thread-titling", threadId: "before", titling: true });
  api.liveTasks.mockReturnValue(activity.promise);
  const pending = {
    id: "t", model: "new", effort: "high", permissionMode: "plan",
    activeSettings: { model: "old", effort: "low", permissionMode: "auto" },
  };
  api.listThreads.mockResolvedValue([pending]);
  api.titlingThreads.mockResolvedValue(["gone", "keep"]);
  api.compactingThreads.mockResolvedValue(["gone", "t"]);
  api.getUsage.mockResolvedValue({ claude: 1, codex: 2 });
  emit({ type: "resync" });
  emit({ type: "thread-deleted", threadId: "gone" });
  emit({ type: "thread-titling", threadId: "t", titling: true });
  emit({ type: "thread-compacting", threadId: "t", compacting: false });
  emit({ type: "tasks-changed", threadId: "t", taskIds: ["a"], subagents: 1, otherTasks: 0 });
  emit({ type: "usage-updated", provider: "claude", usage: 3 });
  emit({ type: "queue-updated", queue: { threadId: "t" } });
  activity.resolve({ gone: { subagents: 3 }, t: { subagents: 2 } });
  await drain();
  stale.resolve([{ id: "stale" }]);
  await drain();
  const state = render();
  expect(state.approvals).toEqual([]);
  expect(state.threads).toEqual([pending]);
  expect(state.titling).toEqual(new Set(["keep", "t"]));
  expect(state.compacting.size).toBe(0);
  expect(state.usage).toEqual({ claude: 3, codex: 2 });
  expect(state.tasks).toEqual({ t: { subagents: 1, otherTasks: 0 } });
  expect(state.live).toEqual(new Set(["a"]));
  expect(state.queue).toEqual({ threadId: "t" });
  expect(drafts.prune).toHaveBeenCalledExactlyOnceWith(new Set(["t"]), new Set());
});

it("keeps local creation callbacks from restoring deletions or replacing newer project details", async () => {
  const { api, render, emit } = mount();
  api.listProjects.mockResolvedValue([{ id: "p", name: "new" }]);
  const state = render();
  emit({ type: "thread-deleted", threadId: "gone" });
  expect(await state.upsertThread(Promise.resolve({ id: "gone" } as Thread))).toBeNull();
  await state.upsertProject(Promise.resolve({ id: "p", name: "old" } as Project));
  await drain();
  expect(render().threads).toEqual([]);
  expect(render().projects).toEqual([{ id: "p", name: "new" }]);
});

it("drops stale queue and task reads even without a subsequent live update, and clears on deletion", async () => {
  const { api, render, emit } = mount();
  const stale = delayed<unknown>();
  api.getQueue.mockReturnValueOnce(stale.promise).mockResolvedValue({ threadId: "t" });
  api.liveTasks.mockReturnValueOnce(stale.promise).mockReturnValueOnce(stale.promise)
    .mockResolvedValue({ t: { taskIds: ["active"] } });
  render();
  emit({ type: "resync" });
  await drain();
  stale.resolve({});
  await drain();
  expect(render().queue).toEqual({ threadId: "t" });
  expect(render().live).toEqual(new Set(["active"]));
  emit({ type: "resync" });
  emit({ type: "thread-deleted", threadId: "t" });
  await drain();
  expect(render().queue).toBeNull();
  expect(render().live.size).toBe(0);
});

it("reads an assistant's tracking again on its own changes and reconnects, keeping the newest good read", async () => {
  const { api, render, emit } = mount();
  const stale = delayed<unknown>();
  const list = (text: string) => ({ checklist: [{ id: 1, text, createdAt: 0 }], paired: [] });
  api.getAssistantTracking.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(list("new"));
  expect(render().assistant).toBeNull();
  emit({ type: "assistant-tracking-changed", threadId: "other" });
  expect(api.getAssistantTracking).toHaveBeenCalledTimes(1);
  emit({ type: "assistant-tracking-changed", threadId: "t" });
  await drain();
  stale.resolve(list("old"));
  await drain();
  expect(render().assistant).toEqual(list("new"));
  // A failed read says so and keeps what was shown.
  api.getAssistantTracking.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(list("resynced"));
  emit({ type: "assistant-tracking-changed", threadId: "t" });
  await drain();
  expect(showError).toHaveBeenCalledOnce();
  expect(render().assistant).toEqual(list("new"));
  emit({ type: "resync" });
  await drain();
  expect(render().assistant).toEqual(list("resynced"));
});

it("reads the dashboard again as it changes, keeping the newest good read", async () => {
  const { api, render, emit } = mount();
  const stale = delayed<unknown>();
  api.getDashboard.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ items: ["new"] });
  render();
  emit({ type: "dashboard-changed" });
  await drain();
  stale.resolve({ items: ["old"] });
  await drain();
  expect(render().dashboard).toMatchObject({ dashboard: { items: ["new"] }, failed: null });
  api.getDashboard.mockRejectedValueOnce(new Error("offline"));
  emit({ type: "resync" });
  await drain();
  const { dashboard: { dashboard, failed, retry } } = render();
  expect([dashboard, failed]).toEqual([{ items: ["new"] }, "offline"]);
  retry();
  await drain();
  expect(render().dashboard.failed).toBeNull();
  // Coming back to the page shows the last ones at once.
  api.getDashboard.mockResolvedValueOnce({ items: ["last"] });
  render().dashboard.retry();
  await drain();
  hooks.mounted = false;
  hooks.values.length = 0;
  expect(render().dashboard.dashboard).toEqual({ items: ["last"] });
});

it("ignores obsolete project rollback and preserves thread deletion during reorder recovery", async () => {
  const { api, render, emit } = mount();
  const projects = [{ id: "p", position: 1 }, { id: "q", position: 2 }];
  api.listProjects.mockResolvedValue(projects);
  api.listThreads.mockResolvedValue([{ id: "t", projectId: "p" }]);
  const state = render();
  await drain();
  const rollback = delayed<unknown>();
  api.listProjects.mockReturnValueOnce(rollback.promise);
  api.reorderProjects.mockRejectedValueOnce(new Error("failed"));
  await expect(state.reorderProjects(["q", "p"])).rejects.toThrow("failed");
  await state.reorderProjects(["q", "p"]);
  rollback.resolve(projects);
  await drain();
  expect(render().projects.map(p => p.id)).toEqual(["q", "p"]);
  api.reorderThreads.mockRejectedValueOnce(new Error("failed"));
  const threads = delayed<unknown>();
  api.listThreads.mockReturnValueOnce(threads.promise);
  await expect(state.reorderThreads("p", ["t"])).rejects.toThrow("failed");
  expect(api.listProjects).toHaveBeenCalledTimes(2);
  emit({ type: "thread-deleted", threadId: "t" });
  threads.resolve([{ id: "t", projectId: "p" }]);
  await drain();
  expect(render().threads).toEqual([]);
});

it.each(["during", "after"])("ignores late creation responses %s a project removal refresh", async timing => {
  const { api, render, emit } = mount();
  const project = { id: "p" } as Project;
  const thread = { id: "t", projectId: "p" } as Thread;
  api.listProjects.mockResolvedValueOnce([project]);
  const state = render();
  await drain();
  const add = delayed<Project>();
  const create = delayed<Thread>();
  const added = state.upsertProject(add.promise);
  const created = state.upsertThread(create.promise);
  emit({ type: "thread-updated", thread });
  const removed = delayed<unknown[]>();
  api.listProjects.mockReturnValueOnce(removed.promise);
  api.listThreads.mockReturnValueOnce(removed.promise);
  emit({ type: "projects-changed" });
  if (timing === "after") {
    removed.resolve([]);
    await drain();
  }
  add.resolve(project);
  create.resolve(thread);
  await drain();
  removed.resolve([]);
  await drain();
  expect(render().threads).toEqual([]);
  expect(render().projects).toEqual([]);
  expect(await created).toBeNull();
  expect(await added).toBeNull();
  expect(drafts.prune).toHaveBeenLastCalledWith(new Set(), new Set());
});

it("confirms a successful creation when an intervening list was too early to include it", async () => {
  const { api, render, emit } = mount();
  const state = render();
  await drain();
  const create = delayed<Thread>();
  const created = state.upsertThread(create.promise);
  emit({ type: "projects-changed" });
  await drain();
  const thread = { id: "new" } as Thread;
  api.listThreads.mockResolvedValueOnce([thread]);
  create.resolve(thread);
  expect(await created).toEqual(thread);
  expect(render().threads).toEqual([thread]);
});

it("skips pruning incomplete membership and ignores superseded failures", async () => {
  const { api, render, emit } = mount();
  api.listThreads.mockRejectedValueOnce(new Error("offline"));
  render();
  await drain();
  expect(render().listsMissing?.reason).toBe("offline");
  expect(drafts.prune).not.toHaveBeenCalled();
  api.listProjects.mockRejectedValueOnce(new Error("superseded"));
  emit({ type: "resync" });
  api.listProjects.mockResolvedValueOnce([{ id: "p" }]);
  emit({ type: "resync" });
  await drain();
  expect(render().listsMissing).toBeNull();
  expect(showError).not.toHaveBeenCalled();
  expect(drafts.prune).toHaveBeenCalledExactlyOnceWith(new Set(), new Set(["p"]));
});

it("does not invite a second send if creation succeeded but confirmation failed", async () => {
  const { api, render, emit } = mount();
  const state = render();
  await drain();
  const create = delayed<Thread>();
  const created = state.upsertThread(create.promise);
  emit({ type: "projects-changed" });
  await drain();
  api.listThreads.mockRejectedValueOnce(new Error("offline"));
  create.resolve({ id: "new" } as Thread);
  await expect(created).resolves.toBeNull();
  expect(showError).toHaveBeenCalledTimes(1);
  expect(render().threads).toEqual([]);
});

it("withholds automatic speech and metadata permissions until fresh settings arrive", async () => {
  const { api, render, emit } = mount();
  api.getSettings.mockImplementation(async () => ({ readAloud: true, alertPreview: true }));
  render();
  await drain();
  expect(render().attentionSettings?.readAloud).toBe(true);
  api.getSettings.mockImplementation(() => delayed<object>().promise);
  emit({ type: "settings-changed", hidePreview: true });
  await drain();
  expect(render().attentionSettings).toMatchObject({ readAloud: true, alertPreview: false });
  emit({ type: "events-disconnected" });
  expect(render().attentionSettings).toBeNull();
  const fresh = delayed<object>();
  api.getSettings.mockImplementation(() => fresh.promise);
  emit({ type: "resync" });
  await drain();
  expect(render().attentionSettings).toBeNull();
  fresh.resolve({ readAloud: true, alertPreview: false });
  await drain();
  expect(render().attentionSettings?.alertPreview).toBe(false);
  api.getSettings.mockImplementation(() => delayed<object>().promise);
  emit({ type: "settings-changed", attention: { attentionMode: "normal", routineUpdates: { b: "silent" } } });
  await drain();
  const eligible = (assistantId: string) => autoReadAllowed(render().attentionSettings,
    { assistant: true, assistantId, snoozedUntil: null } as Thread);
  expect(eligible("a")).toBe(true);
  expect(eligible("b")).toBe(false);
});

it("has loaded only once every list the dashboard reads has", async () => {
  const { api, render } = mount();
  const lists = [api.listProjects, api.listThreads, api.pendingApprovals, api.liveTasks];
  const held = lists.map((list) => {
    const answer = delayed<unknown>();
    list.mockReturnValueOnce(answer.promise);
    return answer;
  });
  expect(render().loaded).toBe(false);
  for (const [i, answer] of held.entries()) {
    expect(render().loaded, `before list ${i}`).toBe(false);
    answer.resolve(i === 3 ? {} : []);
    await drain();
  }
  expect(render().loaded).toBe(true);
});

it("tries again by itself until the lists have loaded once", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { api, render } = mount();
  api.pendingApprovals.mockRejectedValueOnce(new Error("offline"));
  render();
  await vi.advanceTimersByTimeAsync(10);
  expect(render().loaded).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(render().loaded).toBe(true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(api.pendingApprovals).toHaveBeenCalledTimes(2);
});
