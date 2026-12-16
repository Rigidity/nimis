import { afterEach, expect, it, vi } from "vitest";
import type { Project, Thread } from "@shared/types";
import { drafts } from "./drafts";
import { useBackendState, useLiveTasks, useThreadQueue } from "./state";

// Run one mount and inspect state again after promise jobs drain. The actual
// subscription, event handlers, snapshot reads and pruning run unchanged.
const hooks = vi.hoisted(() => ({
  values: [] as unknown[], index: 0, mounted: false, cleanup: [] as (() => void)[],
}));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect(effect: () => () => void) {
    if (!hooks.mounted) hooks.cleanup.push(effect());
  },
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!hooks.mounted) hooks.values[i] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[i], (value: unknown) => {
      hooks.values[i] = typeof value === "function" ? value(hooks.values[i]) : value;
    }];
  },
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("./drafts", () => ({ drafts: { prune: vi.fn(), discardThread: vi.fn() } }));

afterEach(() => {
  for (const off of hooks.cleanup.splice(0)) off();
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
    getQueue: vi.fn(async (): Promise<unknown> => null),
    getSettings: async () => ({}),
    updateProject: async () => {},
    reorderProjects: vi.fn(async () => {}),
    reorderThreads: vi.fn(async () => {}),
    listTemplates: async () => [],
  };
  vi.stubGlobal("window", { nimis: api });
  function render() {
    hooks.index = 0;
    const state = { ...useBackendState(), queue: useThreadQueue("t"), live: useLiveTasks("t") };
    hooks.mounted = true;
    return state;
  }
  return { api, render, emit: (event: unknown) => listeners.forEach(listener => listener(event)) };
}

const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));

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
  state.upsertProject({ id: "local" } as Project);
  state.upsertThread({ id: "new", position: 1 } as Thread);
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
  api.listThreads.mockResolvedValue([{ id: "t" }]);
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
  expect(state.threads).toEqual([{ id: "t" }]);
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
  state.upsertThread({ id: "gone" } as Thread);
  state.upsertProject({ id: "p", name: "old" } as Project);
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
  emit({ type: "thread-deleted", threadId: "t" });
  threads.resolve([{ id: "t", projectId: "p" }]);
  await drain();
  expect(render().threads).toEqual([]);
});
