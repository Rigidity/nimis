import { useEffect, useRef, useState } from "react";
import type { ApprovalRequest, Project, ProviderUsage, Settings, StoredEvent, TaskCounts, Thread, ThreadQueue } from "@shared/types";
import type { PromptTemplate } from "@shared/templates";
import { taskCount } from "./activity";
import { timelineSync } from "./mergeEvents";
import { bySidebarOrder, restoreProjectOrder } from "./reorder";
import { eventsConnected } from "./httpBridge";
import { RefreshFailure } from "./settingsDraft";
import { showError } from "./errors";
import { drafts } from "./drafts";

/** A thread's task counts from what the backend sent, keeping `old` when they're unchanged so rows showing them don't re-render. */
function taskCounts({ subagents, otherTasks }: TaskCounts, old?: TaskCounts): TaskCounts {
  return old && old.subagents === subagents && old.otherTasks === otherTasks ? old : { subagents, otherTasks };
}

/** Don't retire an edit until the latest overlapping refresh has been applied. */
async function latestRead<T>(load: () => Promise<T>, latest: { current: Promise<T> | null }) {
  try {
    let read = load();
    for (;;) {
      await read;
      if (!latest.current || latest.current === read) return;
      read = latest.current;
    }
  } catch (error) {
    throw new RefreshFailure(error, () => latestRead(load, latest));
  }
}

/** Live projects, threads, pending approvals, the tasks (sub-agents, background commands…) threads are running, and plan usage, kept in sync with backend events. */
export function useBackendState() {
  const [projects, setProjects] = useState<Project[]>([]);
  const pendingCollapse = useRef<Map<string, boolean> | undefined>(undefined);
  const projectRead = useRef<Promise<Project[]> | null>(null);
  const loadProjects = () => {
    const changes = new Map<string, boolean>();
    pendingCollapse.current = changes;
    const read = window.nimis.listProjects().then(projects => {
      if (pendingCollapse.current === changes) {
        pendingCollapse.current = undefined;
        setProjects(projects.map(p => ({ ...p, collapsed: changes.get(p.id) ?? p.collapsed })));
      }
      return projects;
    });
    projectRead.current = read;
    return read;
  };
  const syncProject = async (id: string, change: Partial<Project>) => {
    await window.nimis.updateProject(id, change);
    await latestRead(loadProjects, projectRead);
  };
  const [threads, setThreads] = useState<Thread[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [privacyReady, setPrivacyReady] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  // A refresh may arrive before a write returns. Keep the draft until a
  // snapshot requested after that write is actually applied.
  const revision = useRef(0);
  const refreshing = useRef<Promise<Settings> | null>(null);
  const loadSettings = () => {
    const request = ++revision.current;
    const connected = eventsConnected();
    const result = window.nimis.getSettings().then(latest => {
      if (request === revision.current) {
        setSettings(latest);
        setPrivacyReady(connected && eventsConnected());
      }
      return latest;
    });
    refreshing.current = result;
    return result;
  };
  const syncSettings = async (patch?: Partial<Settings>, base?: Partial<Settings>) => {
    if (!patch) return loadSettings();
    const before = revision.current;
    const saved = await window.nimis.updateSettings(patch, base);
    if (before === revision.current) {
      revision.current++;
      setSettings(saved);
    } else {
      // The write may have raced an unrelated client or a resync.
      await latestRead(loadSettings, refreshing);
    }
    return saved;
  };
  /** Every template and snippet, global and per project. */
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const templateRead = useRef<Promise<PromptTemplate[]> | null>(null);
  const loadTemplates = () => {
    const read = window.nimis.listTemplates().then(items => {
      if (templateRead.current === read) setTemplates(items);
      return items;
    });
    templateRead.current = read;
    return read;
  };
  const syncTemplate = async (...args: Parameters<typeof window.nimis.updateTemplate>) => {
    await window.nimis.updateTemplate(...args);
    await latestRead(loadTemplates, templateRead);
  };
  const [usage, setUsage] = useState<ProviderUsage>({});
  /** Threads whose title is being generated right now. */
  const [titling, setTitling] = useState<ReadonlySet<string>>(new Set());
  /** Threads whose session is compacting its conversation right now. */
  const [compacting, setCompacting] = useState<ReadonlySet<string>>(new Set());
  /** How many tasks that count as activity each thread is running, by thread id; threads running none are left out. */
  const [tasks, setTasks] = useState<Readonly<Record<string, TaskCounts>>>({});

  useEffect(() => {
    const api = window.nimis;
    let threadVersion = 0;
    // Also drops the drafts of threads and projects that are gone: deleted while the app was closed,
    // or the threads of a removed project, which get no thread-deleted each.
    const loadProjectsAndThreads = () => {
      const version = ++threadVersion;
      void Promise.all([loadProjects(), api.listThreads()]).then(([projects, threads]) => {
        if (threadVersion !== version) return;
        setThreads(threads);
        drafts.prune(new Set(threads.map((t) => t.id)), new Set(projects.map((p) => p.id)));
      }).catch(showError);
    };
    // As with usage, a thread's count that arrived while this was loading is newer than what it loaded.
    const tasksLive = new Set<string>();
    // Compacting can take a minute, so a thread opened partway through shows it too; as with tasks,
    // a thread's state that arrived while this was loading is newer than what it loaded.
    const compactingLive = new Set<string>();
    /** Loads everything; again after a resync, when events may have been missed. */
    const load = (resync: boolean) => {
      loadProjectsAndThreads();
      void api.pendingApprovals().then(setApprovals);
      void loadSettings().catch(showError);
      void loadTemplates().catch(showError);
      // Per provider: one that reported while this was loading is newer than what it loaded (but not one from before a resync).
      void api.getUsage().then((loaded) => setUsage((live) => (resync ? { ...live, ...loaded } : { ...loaded, ...live })));
      void api.titlingThreads().then((ids) => setTitling(new Set(ids)));
      compactingLive.clear();
      void api.compactingThreads().then((ids) =>
        setCompacting((live) => new Set([...ids.filter((id) => !compactingLive.has(id)), ...[...live].filter((id) => compactingLive.has(id))])),
      );
      tasksLive.clear();
      void api.liveTasks().then((loaded) =>
        setTasks((live) => {
          const merged: Record<string, TaskCounts> = {};
          for (const [id, t] of Object.entries(loaded)) if (!tasksLive.has(id) && taskCount(t)) merged[id] = taskCounts(t);
          for (const id of tasksLive) if (live[id]) merged[id] = live[id];
          return merged;
        }),
      );
    };
    load(false);
    const unsubscribe = api.onEvent((e) => {
      switch (e.type) {
        case "events-connected":
          void loadSettings().catch(showError);
          break;
        case "events-disconnected":
          setPrivacyReady(false);
          break;
        case "resync":
          load(true);
          break;
        case "projects-changed":
          loadProjectsAndThreads();
          break;
        case "project-collapse-changed":
          pendingCollapse.current?.set(e.projectId, e.collapsed);
          setProjects((ps) => ps.map((p) => p.id === e.projectId ? { ...p, collapsed: e.collapsed } : p));
          break;
        case "templates-changed":
          void loadTemplates().catch(showError);
          break;
        case "thread-updated":
          setThreads((ts) => [...ts.filter((t) => t.id !== e.thread.id), e.thread].sort(bySidebarOrder));
          break;
        case "thread-deleted":
          setThreads((ts) => ts.filter((t) => t.id !== e.threadId));
          drafts.discardThread(e.threadId);
          setTasks(({ [e.threadId]: _gone, ...rest }) => rest);
          setApprovals((as) => as.filter((a) => a.threadId !== e.threadId));
          break;
        case "approval-requested":
          setApprovals((as) => [...as, e.request]);
          break;
        case "approval-resolved":
          setApprovals((as) => as.filter((a) => a.id !== e.id));
          break;
        case "codex-tokens-updated":
          break; // Only the history view needs request counts.
        case "usage-updated":
          setUsage((u) => ({ ...u, [e.provider]: e.usage }));
          break;
        case "thread-titling":
          setTitling((s) => toggled(s, e.threadId, e.titling));
          break;
        case "thread-event":
          break; // Per-thread; handled by useThreadEvents.
        case "thread-partial":
          break; // Per-thread; handled by useThreadPartial.
        case "thread-compacting":
          compactingLive.add(e.threadId);
          setCompacting((s) => toggled(s, e.threadId, e.compacting));
          break;
        case "relaunch-updated":
          break; // Handled by the settings page's relaunch section.
        case "queue-updated":
          break; // Per-thread; handled by useThreadQueue.
        case "browser-updated":
          break; // Per-thread; handled by useBrowserPanel (BrowserPanel.tsx).
        case "viewed-changed":
          break; // Handled by ChangesPanel.
        case "changes-updated":
          break; // Handled by useChangeTotals (changeTotals.ts).
        case "tasks-changed":
          // The tasks themselves are per-thread, handled by useThreadEvents and useLiveTasks; this keeps the counts.
          tasksLive.add(e.threadId);
          setTasks(({ [e.threadId]: old, ...rest }) => (taskCount(e) ? { ...rest, [e.threadId]: taskCounts(e, old) } : rest));
          break;
        case "thread-attention":
          break; // An alert; handled by useAttentionAlerts.
        case "settings-changed":
          void loadSettings().catch(showError);
          break;
        case "remote-images-enabled":
          void loadSettings().catch(showError);
          setSettings((current) => current && { ...current, loadRemoteImages: e.enabled });
          break;
        case "read-aloud-enabled":
          void loadSettings().catch(showError);
          setSettings((current) => current && { ...current, readAloud: e.enabled });
          break;
        case "read-aloud-updated":
          break; // Handled by useReadAloudState (ReadAloud.tsx).
        case "speech-updated":
          break; // Handled by useSpeechState (VoiceInput.tsx).
        case "open-thread":
          break; // Handled by App.
        case "assignments-changed":
          break; // Handled by usePrAssignments (prAssignments.ts).
        case "schedules-changed":
          break; // Handled by useSchedules (Schedules.tsx).
        case "remote-access-updated":
          break; // Handled by the settings page's remote access section (RemoteAccess.tsx).
        default: {
          const unhandled: never = e;
          void unhandled;
        }
      }
    });
    return () => {
      pendingCollapse.current = undefined;
      threadVersion++;
      templateRead.current = null;
      revision.current++;
      unsubscribe();
    };
  }, []);

  /** Adds or replaces a project locally, ahead of the backend's projects-changed refresh. */
  const upsertProject = (project: Project) =>
    setProjects((ps) => [...ps.filter((p) => p.id !== project.id), project].sort(bySidebarOrder));

  /** Adds a thread locally if it isn't known yet, ahead of the backend's thread-updated event. */
  const upsertThread = (thread: Thread) =>
    setThreads((ts) => (ts.some((t) => t.id === thread.id) ? ts : [...ts, thread].sort(bySidebarOrder)));

  /** Shows the projects in this order right away, then saves it; the backend's refresh follows. */
  const reorderProjects = (ids: string[]) => {
    setProjects((ps) => ps.map((p) => ({ ...p, position: ids.indexOf(p.id) + 1 })).sort(bySidebarOrder));
    return window.nimis.reorderProjects(ids).catch((err: unknown) => {
      void window.nimis.listProjects().then((saved) => setProjects((live) => restoreProjectOrder(live, saved)));
      throw err;
    });
  };

  /** Shows one project's threads in this order right away, then saves it. */
  const reorderThreads = (projectId: string, ids: string[]) => {
    setThreads((ts) => ts.map((t) => (t.projectId === projectId ? { ...t, position: ids.indexOf(t.id) + 1 } : t)).sort(bySidebarOrder));
    return window.nimis.reorderThreads(projectId, ids).catch((err: unknown) => {
      void window.nimis.listThreads().then(setThreads);
      throw err;
    });
  };

  return { projects, threads, approvals, titling, compacting, tasks, settings, loadRemoteImages: privacyReady && !!settings?.loadRemoteImages, usage, templates, syncTemplate, syncSettings, syncProject, upsertProject, upsertThread, reorderProjects, reorderThreads };
}

/** A thread's timeline, loaded once and then appended to from live events. */
export function useThreadEvents(threadId: string, onError: (err: unknown) => void): { events: StoredEvent[]; loaded: boolean } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    setEvents([]);
    setLoaded(false);
    const sync = timelineSync(threadId, {
      getEvents: () => window.nimis.getEvents(threadId),
      setEvents,
      loaded: () => setLoaded(true),
      onError,
    });
    const off = window.nimis.onEvent((e) => sync.onEvent(e));
    sync.load();
    return () => {
      sync.cancel();
      off();
    };
  }, [threadId]);
  return { events, loaded };
}

/**
 * The text Claude is streaming in a thread right now (null when nothing is streaming). It changes
 * many times a second, so only the component showing it should use this, not one holding the timeline.
 */
export function useThreadPartial(threadId: string): string | null {
  const [partial, setPartial] = useState<string | null>(null);
  useEffect(() => {
    setPartial(null);
    return window.nimis.onEvent((e) => {
      if (e.type === "thread-partial" && e.threadId === threadId) setPartial(e.text);
      // The finished message may have arrived while the stream was down; the timeline shows it once loaded again.
      if (e.type === "resync") setPartial(null);
    });
  }, [threadId]);
  return partial;
}

/** `ids` with `id` in it or not. */
function toggled(ids: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(ids);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** A thread's queued messages, loaded once and then kept current from queue-updated events. */
export function useThreadQueue(threadId: string): ThreadQueue | null {
  const [queue, setQueue] = useState<ThreadQueue | null>(null);
  useEffect(() => {
    setQueue(null);
    let live = false;
    // An update that arrived while this loaded is newer than what it loaded. Again after a resync.
    const load = () => {
      live = false;
      void window.nimis.getQueue(threadId).then((loaded) => {
        if (!live) setQueue(loaded);
      });
    };
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") return load();
      if (e.type !== "queue-updated" || e.queue.threadId !== threadId) return;
      live = true;
      setQueue(e.queue);
    });
    load();
    return off;
  }, [threadId]);
  return queue;
}

/** The ids of the sub-agent tasks running right now in a thread's session. */
export function useLiveTasks(threadId: string): ReadonlySet<string> {
  const [tasks, setTasks] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setTasks(new Set());
    // A change that arrives while the snapshot loads is newer than it. Loaded again after a resync.
    let changed = false;
    const load = () => {
      changed = false;
      void window.nimis.liveTasks().then((all) => {
        if (!changed) setTasks(new Set(all[threadId]?.taskIds ?? []));
      });
    };
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") return load();
      if (e.type !== "tasks-changed" || e.threadId !== threadId) return;
      changed = true;
      setTasks(new Set(e.taskIds));
    });
    load();
    return off;
  }, [threadId]);
  return tasks;
}
