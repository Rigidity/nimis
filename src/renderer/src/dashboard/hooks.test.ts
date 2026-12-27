import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardSnapshot } from "@shared/dashboard";
import type { Thread } from "@shared/types";
import { useSavedFailure } from "../dashboardItems";
import { pairRevision } from "@shared/readyMerges";
import { useConflicts } from "./ReadyMerges";
import { useDashboardLive } from "./useDashboardLive";
import { useReport } from "./useReport";

// As in state.test.ts: mount once, and look again once promises have settled.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0, effects: [] as { deps: unknown[]; cleanup?: () => void }[], effect: 0, focused: true }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
    const i = hooks.effect++;
    const before = hooks.effects[i];
    if (before && deps.every((dep, k) => Object.is(dep, before.deps[k]))) return;
    before?.cleanup?.();
    hooks.effects[i] = { deps, cleanup: effect() };
  },
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!(i in hooks.values)) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => void (hooks.values[i] = typeof value === "function" ? value(hooks.values[i]) : value)];
  },
  useRef(current: unknown) {
    const i = hooks.index++;
    return (hooks.values[i] ??= { current });
  },
  useCallback(callback: unknown) {
    const i = hooks.index++;
    return (hooks.values[i] ??= callback);
  },
}));
const errors = vi.hoisted(() => vi.fn());
vi.mock("../errors", async (original) => ({ ...(await original<object>()), showError: errors }));
vi.mock("../alerts", () => ({ useWindowFocused: () => hooks.focused }));

const api = { readyConflicts: vi.fn(), latestReply: vi.fn(), markThreadSeen: vi.fn(), dashboardLive: vi.fn(), onEvent: vi.fn((_: (e: { type: string }) => void) => () => {}) };
let listeners: Record<string, () => void> = {};
beforeEach(() => {
  vi.useFakeTimers();
  api.markThreadSeen.mockResolvedValue(undefined);
  api.dashboardLive.mockResolvedValue({ since: 1, open: {}, merged: {} });
  listeners = {};
  vi.stubGlobal("window", { nimis: api, addEventListener: (type: string, f: () => void) => (listeners[type] = f), removeEventListener: (type: string) => delete listeners[type] });
});
afterEach(() => {
  for (const { cleanup } of hooks.effects.splice(0)) cleanup?.();
  hooks.values.length = 0;
  hooks.focused = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const run = <T>(hook: () => T): T => {
  hooks.index = hooks.effect = 0;
  return hook();
};
const settle = () => vi.advanceTimersByTimeAsync(0);

const thread = (extra: Partial<Thread> = {}) => ({ id: "t", attentionAt: 5, activityAt: 4, createdAt: 1, ...extra }) as Thread;

it("marks a thread as read once its report is there to read, not before", async () => {
  api.latestReply.mockResolvedValue({ at: 4, text: "Done." });
  run(() => useReport(thread()));
  expect(api.markThreadSeen).not.toHaveBeenCalled();
  await settle();
  expect(run(() => useReport(thread())).reply?.text).toBe("Done.");
  expect(api.markThreadSeen).toHaveBeenCalledExactlyOnceWith("t", { attentionAt: 5 });
});

it("leaves a thread unread when its report can't load", async () => {
  api.latestReply.mockRejectedValue(new Error("offline"));
  run(() => useReport(thread()));
  await settle();
  expect(run(() => useReport(thread())).failed).toBe("offline");
  expect(api.markThreadSeen).not.toHaveBeenCalled();
});

it("leaves news unread while the user is elsewhere, and until the new reply has replaced the old", async () => {
  api.latestReply.mockResolvedValue({ at: 4, text: "Old." });
  run(() => useReport(thread({ attentionAt: null })));
  await settle();
  hooks.focused = false;
  const again = thread({ activityAt: 9, attentionAt: 10 });
  run(() => useReport(again));
  await settle();
  run(() => useReport(again));
  expect(api.markThreadSeen).not.toHaveBeenCalled();
  hooks.focused = true;
  const newest = thread({ activityAt: 11, attentionAt: 12 });
  expect(run(() => useReport(newest)).reply).toBeUndefined();
  expect(api.markThreadSeen).not.toHaveBeenCalled();
  await settle();
  run(() => useReport(newest));
  expect(api.markThreadSeen).toHaveBeenCalledOnce();
});

it("keeps the newest report, and loads one again on request", async () => {
  const held: ((reply: object) => void)[] = [];
  api.latestReply.mockImplementation(() => new Promise((done) => held.push(done)));
  run(() => useReport(thread()));
  run(() => useReport(thread({ activityAt: 9 })));
  held[1]({ at: 9, text: "New." });
  held[0]({ at: 4, text: "Old." });
  await settle();
  expect(run(() => useReport(thread({ activityAt: 9 }))).reply?.text).toBe("New.");
  api.latestReply.mockRejectedValueOnce(new Error("offline"));
  run(() => useReport(thread({ activityAt: 10 })));
  await settle();
  const failed = run(() => useReport(thread({ activityAt: 10 })));
  expect(failed.failed).toBe("offline");
  api.latestReply.mockResolvedValue({ at: 10, text: "Again." });
  failed.retry();
  run(() => useReport(thread({ activityAt: 10 })));
  await settle();
  expect(run(() => useReport(thread({ activityAt: 10 })))).toMatchObject({ failed: null, reply: { text: "Again." } });
});

const looks = () => api.dashboardLive.mock.calls.filter(([looking]) => looking).length;

it("records a look only when the page is showing in a window the user is at", async () => {
  hooks.focused = false;
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(400);
  expect(api.dashboardLive.mock.calls).toEqual([[false]]);
  hooks.focused = true;
  run(() => useDashboardLive("", false));
  expect(looks()).toBe(0);
  run(() => useDashboardLive("", true));
  expect(looks()).toBe(1);
});

it("reads again every minute, recording a look only if the user did something", async () => {
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(400);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.dashboardLive.mock.calls).toEqual([[true], [false], [false]]);
  listeners.keydown();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(looks()).toBe(2);
});

it("says why it couldn't load, until it does", async () => {
  api.dashboardLive.mockRejectedValue(new Error("offline"));
  run(() => useDashboardLive("", true));
  await settle();
  const failed = run(() => useDashboardLive("", true));
  expect(failed.failed).toBe("offline");
  api.dashboardLive.mockResolvedValue({ since: 1, open: {}, merged: {} });
  failed.retry();
  await settle();
  expect(run(() => useDashboardLive("", true)).failed).toBeNull();
});

it("reads again when a thread finishes, without counting that as a look", async () => {
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(400);
  api.dashboardLive.mockClear();
  run(() => useDashboardLive("t", true));
  await vi.advanceTimersByTimeAsync(400);
  expect(api.dashboardLive.mock.calls).toEqual([[false]]);
});

it("reads again on reconnect and when a watch report joins a turn", async () => {
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(400);
  api.dashboardLive.mockClear();
  api.onEvent.mock.calls[0][0]({ type: "threads" });
  expect(api.dashboardLive).not.toHaveBeenCalled();
  api.onEvent.mock.calls[0][0]({ type: "resync" });
  const steered = { type: "thread-event", event: { event: { kind: "user", watchUpdates: [{ id: "worker" }] } } };
  api.onEvent.mock.calls[0][0](steered);
  expect(api.dashboardLive.mock.calls).toEqual([[false], [false]]);
});

it("ignores the failure of a read that a newer one replaced", async () => {
  const held: { done: (live: object) => void; fail: (err: Error) => void }[] = [];
  api.dashboardLive.mockImplementation(() => new Promise((done, fail) => held.push({ done, fail })));
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(300);
  held[1].done({ since: 2, open: {}, merged: {} });
  held[0].fail(new Error("offline"));
  await settle();
  expect(run(() => useDashboardLive("", true)).failed).toBeNull();
});

it("keeps the newest answer when an older one comes in after it", async () => {
  const held: ((live: object) => void)[] = [];
  api.dashboardLive.mockImplementation(() => new Promise((done) => held.push(done)));
  run(() => useDashboardLive("", true));
  await vi.advanceTimersByTimeAsync(300);
  held[1]({ since: 2, open: {}, merged: {} });
  held[0]({ since: 1, open: {}, merged: {} });
  await settle();
  expect(run(() => useDashboardLive("", true)).live?.since).toBe(2);
});

it("says once that saved items never loaded, and not while the dashboard says it", () => {
  const look = (failed: string | null, onDashboard: boolean, snapshot: DashboardSnapshot | null = null) => run(() => useSavedFailure({ failed, snapshot }, onDashboard));
  const said = () => errors.mock.calls.splice(0).flat();
  look(null, false);
  look("offline", true);
  look("offline", false);
  expect(said()).toEqual([]);
  look(null, false);
  look("offline", false);
  look("offline", true);
  look("offline", false);
  expect(said()).toEqual(["offline"]);
  // What loaded before is still shown.
  look("gone", false, { items: [], closed: [] });
  expect(said()).toEqual([]);
});

it("loads conflicts independently, ignores late results and retries while the page is visible", async () => {
  vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const held: ((result: string[]) => void)[] = [];
  api.readyConflicts.mockImplementation(() => new Promise(resolve => held.push(resolve)));
  const links = (head: string) => ["a", "b", "c"].map((name, i) => ({ ref: `a/b#${i + 1}`, pr: { head: i ? name : head } })) as unknown as Thread["links"];
  /** What #1 conflicts with. */
  const read = (head: string) => { const all = links(head); return run(() => useConflicts(all))(all[0]).map(l => l.ref); };
  const pair = (head: string, other: number) => { const all = links(head); return pairRevision(all[0], all[other - 1]); };
  expect(read("a")).toEqual([]);
  expect(api.readyConflicts).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(api.readyConflicts).toHaveBeenCalledTimes(1);
  read("new");
  await vi.advanceTimersByTimeAsync(300);
  held[1]([pair("new", 2)]);
  held[0]([pair("new", 3)]);
  await settle();
  expect(read("new")).toEqual(["a/b#2"]);
  // What was found for one commit says nothing about the next, even before that's checked.
  expect(read("newer")).toEqual([]);
  read("new");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(held.length).toBeGreaterThan(2);
});
