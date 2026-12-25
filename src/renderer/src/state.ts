import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovalRequest, Project, ProviderUsage, Settings, StoredEvent, TaskCounts, Thread, ThreadQueue } from "@shared/types";
import type { AssistantTracking } from "@shared/checklist";
import type { DashboardSnapshot } from "@shared/dashboard";
import type { PromptTemplate } from "@shared/templates";
import { taskCount } from "./activity";
import { timelineSync } from "./mergeEvents";
import { bySidebarOrder, restoreProjectOrder } from "./reorder";
import { eventsConnected, viaHttp } from "./httpBridge";
import { RefreshFailure } from "./settingsDraft";
import { errorText, showError } from "./errors";
import { drafts } from "./drafts";
import { type Missing, useFirstLoad } from "./firstLoad";
import { loadHostPlatform } from "./hostPlatform";
import { localWindow } from "./localWindow";
import type { Gaps } from "./timelineItems";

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

/** Keep just the current read's changes. Replay even a removal that found no
 * local row yet, since the response may still contain it. Publish concrete
 * values so React never has to consult a mutable journal in a queued updater. */
function snapshot<T>(initial: T, publish: (value: T) => void) {
  type Change = (value: T) => T;
  let value = initial;
  let ready = false;
  let pending: Change[] | undefined;
  const latest: { current: Promise<void> | null } = { current: null };
  return {
    latest,
    get ready() { return ready; },
    get value() { return value; },
    change(update: Change) {
      pending?.push(update);
      value = update(value);
      publish(value);
    },
    load(response: Promise<T>, applied?: () => void) {
      ready = false;
      const changes: Change[] = [];
      pending = changes;
      const read = response.then((loaded) => {
        if (pending === changes) {
          pending = undefined;
          value = changes.reduce((current, update) => update(current), loaded);
          publish(value);
          ready = true;
          applied?.();
        }
      }, (error) => {
        if (pending !== changes) return;
        pending = undefined;
        throw error;
      });
      latest.current = read;
      return read;
    },
    cancel() {
      pending = undefined;
      latest.current = null;
      ready = false;
    },
  };
}

function useSnapshot<T>(initial: T) {
  const [value, publish] = useState(initial);
  const [sync] = useState(() => snapshot(initial, publish));
  return [value, sync] as const;
}

/** A whole project can disappear without individual deletion events. If a
 * membership refresh crossed the write, a missing row could mean either a
 * stale list or a later deletion. Resolve that ambiguity with a post-write read. */
async function createdRow<T extends Project | Thread>(
  response: Promise<T | null>,
  sync: ReturnType<typeof snapshot<T[]>>,
  load: () => Promise<void>,
  deleted?: ReadonlySet<string>,
): Promise<T | null> {
  const before = sync.latest.current;
  const row = await response;
  if (!row || !sync.latest.current || deleted?.has(row.id)) return null;
  const existing = () => sync.value.find(item => item.id === row.id);
  if (before !== sync.latest.current) {
    if (!sync.ready || !existing()) {
      try {
        await latestRead(load, sync.latest);
      } catch (error) {
        // Creation already succeeded. Don't tell the composer to retry the send.
        showError(error);
        return null;
      }
    }
    return existing() ?? null;
  }
  sync.change(rows => rows.some(item => item.id === row.id) ? rows : [...rows, row].sort(bySidebarOrder));
  return existing() ?? null;
}

/** Live projects, threads, approvals and activity, kept in sync with backend events. */
export function useBackendState() {
  const [projects, projectSync] = useSnapshot<Project[]>([]);
  const [threads, threadSync] = useSnapshot<Thread[]>([]);
  /** Whether the lists have all loaded once, so an empty one means there's nothing rather than nothing yet. */
  const [loaded, setLoaded] = useState(false);
  const hasLoaded = useRef(false);
  const { missing: listsMissing, first: firstLists } = useFirstLoad();
  const checkLoaded = () => {
    if ([projectSync, threadSync, approvalSync, taskSync].every((sync) => sync.ready)) {
      hasLoaded.current = true;
      setLoaded(true);
      firstLists.clear();
    }
  };
  // A create response can trail its deletion. Thread IDs are never reused.
  const deletedThreads = useRef(new Set<string>());
  const prunePending = useRef(false);
  // Removing a project doesn't send individual thread-deleted events. Wait for
  // both current reads, even when a project save supersedes just one of them.
  const prune = async () => {
    const ready = () => prunePending.current && projectSync.ready && threadSync.ready;
    if (!ready()) return;
    // Private threads waiting for an answer aren't listed, but what was typed in one is still the user's.
    let withheld: string[] = [];
    try {
      if (localWindow()) withheld = (await window.nimis.listPrivateThreads()).threads.map(t => t.id);
    } catch {
      return; // Better a stale draft than a lost one. The next load tries again.
    }
    if (!ready()) return;
    prunePending.current = false;
    drafts.prune(new Set([...threadSync.value.map(t => t.id), ...withheld]), new Set(projectSync.value.map(p => p.id)));
  };
  const listed = () => {
    checkLoaded();
    void prune();
  };
  const loadProjects = () => projectSync.load(window.nimis.listProjects(), listed);
  const loadThreads = () => threadSync.load(window.nimis.listThreads(), listed);
  const loadProjectsAndThreads = (onError: (err: unknown) => void) => {
    prunePending.current = true;
    void loadProjects().catch(onError);
    void loadThreads().catch(onError);
  };
  const syncProject = async (id: string, change: Partial<Project>) => {
    await window.nimis.updateProject(id, change);
    await latestRead(loadProjects, projectSync.latest);
  };
  const [approvals, approvalSync] = useSnapshot<ApprovalRequest[]>([]);
  const [privacyReady, setPrivacyReady] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const hasSettings = useRef(false);
  const { missing: settingsMissing, first: firstSettings } = useFirstLoad();
  // A refresh may arrive before a write returns. Keep the draft until a
  // snapshot requested after that write is actually applied.
  const revision = useRef(0);
  const refreshing = useRef<Promise<Settings> | null>(null);
  const loadSettings = () => {
    const request = ++revision.current;
    const connected = eventsConnected();
    const result = window.nimis.getSettings().then(latest => {
      if (request === revision.current) {
        hasSettings.current = true;
        setSettings(latest);
        firstSettings.clear();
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
  const [templateStatus, setTemplateStatus] = useState<"loading" | "loaded" | "failed">("loading");
  const templateRead = useRef<Promise<PromptTemplate[]> | null>(null);
  const loadTemplates = () => {
    setTemplateStatus(previous => previous === "failed" ? "loading" : previous);
    const read = window.nimis.listTemplates().then(items => {
      if (templateRead.current === read) {
        setTemplates(items);
        setTemplateStatus("loaded");
      }
      return items;
    }, error => {
      if (templateRead.current === read) setTemplateStatus("failed");
      throw error;
    });
    templateRead.current = read;
    return read;
  };
  const retryTemplates = templateStatus === "failed" ? () => { void loadTemplates().catch(showError); } : undefined;
  const syncTemplate = async (...args: Parameters<typeof window.nimis.updateTemplate>) => {
    await window.nimis.updateTemplate(...args);
    await latestRead(loadTemplates, templateRead);
  };
  const [usage, usageSync] = useSnapshot<ProviderUsage>({});
  /** Threads whose title is being generated right now. */
  const [titling, titlingSync] = useSnapshot<ReadonlySet<string>>(new Set());
  /** Threads whose session is compacting its conversation right now. */
  const [compacting, compactingSync] = useSnapshot<ReadonlySet<string>>(new Set());
  /** How many tasks that count as activity each thread is running, by thread id; threads running none are left out. */
  const [tasks, taskSync] = useSnapshot<Readonly<Record<string, TaskCounts>>>({});

  useEffect(() => {
    const api = window.nimis;
    let live = true;
    const timers = new Map<unknown, ReturnType<typeof setTimeout>>();
    /** Pages wait for the lists and the settings, so until each has loaded once they say why and it keeps trying. */
    const failed = (first: typeof firstLists, had: { current: boolean }) => (err: unknown) => {
      if (!live) return;
      if (had.current) return showError(err);
      first.failed(err);
      clearTimeout(timers.get(first));
      timers.set(first, setTimeout(first.load, 5000));
    };
    const listFailed = failed(firstLists, hasLoaded);
    const settingsFailed = failed(firstSettings, hasSettings);
    firstSettings.load = () => {
      clearTimeout(timers.get(firstSettings));
      void loadSettings().catch(settingsFailed);
    };
    /** Everything but the settings. Trying the lists again brings the rest too, but its failures were already told. */
    const loadRest = (onError: (err: unknown) => void) => {
      clearTimeout(timers.get(firstLists));
      loadProjectsAndThreads(listFailed);
      void approvalSync.load(api.pendingApprovals(), checkLoaded).catch(listFailed);
      void loadHostPlatform().catch(onError);
      void loadTemplates().catch(onError);
      void usageSync.load(api.getUsage()).catch(onError);
      void titlingSync.load(api.titlingThreads().then(ids => new Set(ids))).catch(onError);
      void compactingSync.load(api.compactingThreads().then(ids => new Set(ids))).catch(onError);
      void taskSync.load(api.liveTasks().then(loaded => {
        const counts: Record<string, TaskCounts> = {};
        for (const [id, t] of Object.entries(loaded)) if (taskCount(t)) counts[id] = taskCounts(t);
        return counts;
      }), checkLoaded).catch(listFailed);
    };
    firstLists.load = () => loadRest(() => {});
    const load = () => {
      loadRest(showError);
      firstSettings.load();
    };
    load();
    const unsubscribe = api.onEvent((e) => {
      switch (e.type) {
        case "events-connected":
          void loadSettings().catch(settingsFailed);
          break;
        case "events-disconnected":
          setPrivacyReady(false);
          break;
        case "resync":
          setPrivacyReady(false);
          load();
          break;
        case "projects-changed":
          loadProjectsAndThreads(listFailed);
          break;
        case "project-collapse-changed":
          projectSync.change((ps) => ps.map((p) => p.id === e.projectId ? { ...p, collapsed: e.collapsed } : p));
          break;
        case "templates-changed":
          void loadTemplates().catch(showError);
          break;
        case "thread-updated":
          threadSync.change((ts) => [...ts.filter((t) => t.id !== e.thread.id), e.thread].sort(bySidebarOrder));
          break;
        case "thread-deleted":
          deletedThreads.current.add(e.threadId);
          threadSync.change((ts) => ts.filter((t) => t.id !== e.threadId));
          titlingSync.change(s => toggled(s, e.threadId, false));
          compactingSync.change(s => toggled(s, e.threadId, false));
          drafts.discardThread(e.threadId);
          taskSync.change(({ [e.threadId]: _gone, ...rest }) => rest);
          approvalSync.change((as) => as.filter((a) => a.threadId !== e.threadId));
          break;
        case "approval-requested":
          approvalSync.change((as) => as.some(a => a.id === e.request.id)
            ? as.map(a => a.id === e.request.id ? e.request : a)
            : [...as, e.request]);
          break;
        case "approval-resolved":
          approvalSync.change((as) => as.filter((a) => a.id !== e.id));
          break;
        case "codex-tokens-updated":
          break; // Only the history view needs request counts.
        case "usage-updated":
          usageSync.change((u) => ({ ...u, [e.provider]: e.usage }));
          break;
        case "thread-titling":
          titlingSync.change((s) => toggled(s, e.threadId, e.titling));
          break;
        case "thread-event":
          break; // Per-thread; handled by useThreadEvents.
        case "thread-partial":
          break; // Per-thread; handled by useThreadPartial.
        case "thread-compacting":
          compactingSync.change((s) => toggled(s, e.threadId, e.compacting));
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
        case "turn-changes-updated":
          break; // Per-thread; handled by useTurnChanges (turnChanges.tsx).
        case "tasks-changed":
          // The tasks themselves are per-thread, handled by useThreadEvents and useLiveTasks; this keeps the counts.
          taskSync.change(({ [e.threadId]: old, ...rest }) => (taskCount(e) ? { ...rest, [e.threadId]: taskCounts(e, old) } : rest));
          break;
        case "paired-attention":
        case "paired-clear":
        case "thread-attention":
          break; // An alert; handled by useAttentionAlerts.
        case "settings-changed":
          if (e.attention || e.hidePreview) setSettings(current => current && {
            ...current, ...e.attention, ...(e.hidePreview && { alertPreview: false }),
          });
          void loadSettings().catch(settingsFailed);
          break;
        case "themes-changed":
          break; // Handled by appearance.ts, outside React.
        case "remote-images-enabled":
          void loadSettings().catch(settingsFailed);
          setSettings((current) => current && { ...current, loadRemoteImages: e.enabled });
          break;
        case "read-aloud-enabled":
          void loadSettings().catch(settingsFailed);
          setSettings((current) => current && { ...current, readAloud: e.enabled });
          break;
        case "read-aloud-updated":
          break; // Handled by useReadAloudState (ReadAloud.tsx).
        case "disk-warning-changed":
          break; // Handled by useDiskWarning (BuildOutput.tsx).
        case "speech-updated":
          break; // Handled by useSpeechState (VoiceInput.tsx).
        case "open-thread":
          break; // Handled by App.
        case "assignments-changed":
          break;
        case "schedules-changed":
          break; // Handled by useSchedules (Schedules.tsx).
        case "assistant-settings-changed":
          break; // Open assistant settings cards refresh their own home.
        case "assistant-tracking-changed":
          break; // Per-thread; handled by useAssistantTracking.
        case "dashboard-changed":
          break; // Handled by useDashboard.
        case "side-chat-updated":
          break; // Per-thread; handled by the side chat's panel (SideChat.tsx).
        case "remote-access-updated":
          break; // Handled by the settings page's remote access section (RemoteAccess.tsx).
        default: {
          const unhandled: never = e;
          void unhandled;
        }
      }
    });
    return () => {
      for (const sync of [projectSync, threadSync, approvalSync, usageSync, titlingSync, compactingSync, taskSync]) sync.cancel();
      templateRead.current = null;
      revision.current++;
      live = false;
      for (const timer of timers.values()) clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const upsertProject = (response: Promise<Project | null>) => createdRow(response, projectSync, loadProjects);
  const upsertThread = (response: Promise<Thread>) => createdRow(response, threadSync, loadThreads, deletedThreads.current);

  /** Shows the projects in this order right away, then saves it; the backend's refresh follows. */
  const projectOrder = useRef(0);
  const reorderProjects = (ids: string[]) => {
    const order = ++projectOrder.current;
    projectSync.change((ps) => ps.map((p) => ({ ...p, position: ids.indexOf(p.id) + 1 })).sort(bySidebarOrder));
    return window.nimis.reorderProjects(ids).catch((err: unknown) => {
      const read = projectSync.latest.current;
      void window.nimis.listProjects().then(saved => {
        if (read && read === projectSync.latest.current && order === projectOrder.current) {
          projectSync.change(live => restoreProjectOrder(live, saved));
        }
      }).catch(showError);
      throw err;
    });
  };

  /** Shows one project's threads in this order right away, then saves it. */
  const reorderThreads = (projectId: string, ids: string[]) => {
    threadSync.change((ts) => ts.map((t) => (t.projectId === projectId ? { ...t, position: ids.indexOf(t.id) + 1 } : t)).sort(bySidebarOrder));
    return window.nimis.reorderThreads(projectId, ids).catch((err: unknown) => {
      void loadThreads().catch(showError);
      throw err;
    });
  };

  const refreshUsage = () => void usageSync.load(window.nimis.getUsage()).catch(showError);
  return { refreshUsage, loaded, listsMissing, settingsMissing, projects, threads, approvals, titling, compacting, tasks, settings, attentionSettings: privacyReady ? settings : null, loadRemoteImages: privacyReady && !!settings?.loadRemoteImages, usage, templates, templatesLoaded: templateStatus === "loaded", retryTemplates, syncTemplate, syncSettings, syncProject, upsertProject, upsertThread, reorderProjects, reorderThreads };
}

/** Fetches a tool call's output that the thread's timeline left out, and puts it there. Rejects if it can't. */
export type LoadOutput = (seq: number, toolId: string) => Promise<void>;

/**
 * A thread's timeline, loaded once and then appended to from live events. `missing` says why its history
 * couldn't be loaded. A phone or browser gets older tool output only through `loadOutput`, unless every
 * tool call shows its own.
 */
export function useThreadEvents(threadId: string, onError: (err: unknown) => void, collapseToolCalls: Settings["collapseToolCalls"] | undefined): { events: StoredEvent[]; loaded: boolean; missing: string | null; gaps: Gaps | null; retry?: () => void; loadOutput: LoadOutput } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const [gaps, setGaps] = useState<Gaps | null>(null);
  const [retrying, setRetrying] = useState(false);
  const latest = useRef<ReturnType<typeof timelineSync>>(undefined);
  const retry = useCallback(() => {
    setRetrying(true);
    void latest.current?.load();
  }, []);
  const loadOutput = useCallback<LoadOutput>(async (...args) => latest.current?.loadOutput(...args), []);
  const showsOutput = collapseToolCalls === "none";
  useEffect(() => {
    setEvents([]);
    setLoaded(false);
    setMissing(null);
    setGaps(null);
    setRetrying(false);
    const sync = timelineSync(threadId, {
      getEvents: window.nimis.getEvents,
      toolOutput: window.nimis.toolOutput,
      leaveOutOldOutput: viaHttp() && !showsOutput,
      setEvents,
      loaded: () => setLoaded(true),
      missing: (err) => {
        setMissing(err === null ? null : errorText(err));
        setRetrying(false);
      },
      gaps: (after, err) => {
        setGaps(after.length ? { after, reason: errorText(err) } : null);
        setRetrying(false);
      },
      onError,
    });
    latest.current = sync;
    const off = window.nimis.onEvent((e) => sync.onEvent(e));
    void sync.load();
    return () => {
      sync.cancel();
      off();
    };
  }, [threadId]);
  useEffect(() => {
    if (showsOutput) latest.current?.loadAll();
  }, [showsOutput]);
  return { events, loaded, missing, gaps, retry: retrying ? undefined : retry, loadOutput };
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

/**
 * A thread's queued messages, loaded once and then kept current from queue-updated events. `missing` says
 * why there's none yet, for QueuePanel to show. `report` tells the user in a toast, where nothing shows it.
 */
export function useQueueLoad(threadId: string, report = false): { queue: ThreadQueue | null; missing: Missing | null } {
  const [queue, setQueue] = useState<ThreadQueue | null>(null);
  const { missing, first } = useFirstLoad();
  useEffect(() => {
    setQueue(null);
    first.clear();
    /** Whether it has loaded, or an update brought all of it. */
    let had = false;
    const got = () => {
      had = true;
      first.clear();
    };
    const sync = snapshot<ThreadQueue | null>(null, setQueue);
    const load = () => void sync.load(window.nimis.getQueue(threadId), got).catch((err) => {
      if (!had) first.failed(err);
      if (had || report) showError(err);
    });
    first.load = load;
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") return load();
      if (e.type === "thread-deleted" && e.threadId === threadId) sync.change(() => null);
      if (e.type === "queue-updated" && e.queue.threadId === threadId) {
        sync.change(() => e.queue);
        got();
      }
    });
    load();
    return () => { sync.cancel(); off(); };
  }, [threadId]);
  return { queue, missing };
}

export const useThreadQueue = (threadId: string): ThreadQueue | null => useQueueLoad(threadId, true).queue;

/** An assistant's checklist and its watches on linked Macs, read again as they change. */
export function useAssistantTracking(threadId: string): AssistantTracking | null {
  const [tracking, setTracking] = useState<AssistantTracking | null>(null);
  useEffect(() => {
    setTracking(null);
    const sync = snapshot<AssistantTracking | null>(null, setTracking);
    const load = () => void sync.load(window.nimis.getAssistantTracking(threadId)).catch(showError);
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync" || (e.type === "assistant-tracking-changed" && e.threadId === threadId)) load();
    });
    load();
    return () => { sync.cancel(); off(); };
  }, [threadId]);
  return tracking;
}

/** The last answer, so coming back to the page shows it at once while a new one loads. */
let lastDashboard: DashboardSnapshot | null = null;

/** The dashboard's saved items, read again as they change. Null until they're first read, with why if that `failed`. */
export function useDashboard(): { dashboard: DashboardSnapshot | null; failed: string | null; retry: () => void } {
  const [dashboard, setDashboard] = useState(lastDashboard);
  const [failed, setFailed] = useState<string | null>(null);
  const load = useRef(() => {});
  useEffect(() => {
    const sync = snapshot<DashboardSnapshot | null>(null, (next) => setDashboard(lastDashboard = next));
    load.current = () => void sync.load(window.nimis.getDashboard(), () => setFailed(null)).catch((err) => setFailed(errorText(err)));
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync" || e.type === "dashboard-changed") load.current();
    });
    load.current();
    return () => { sync.cancel(); off(); };
  }, []);
  return { dashboard, failed, retry: () => load.current() };
}

/** The ids of the sub-agent tasks running right now in a thread's session. */
export function useLiveTasks(threadId: string | null): ReadonlySet<string> {
  const [tasks, setTasks] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!threadId) return;
    setTasks(new Set());
    const sync = snapshot<ReadonlySet<string>>(new Set(), setTasks);
    const load = () => void sync.load(window.nimis.liveTasks().then(all => new Set(all[threadId]?.taskIds))).catch(showError);
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") return load();
      if (e.type === "thread-deleted" && e.threadId === threadId) sync.change(() => new Set());
      if (e.type === "tasks-changed" && e.threadId === threadId) sync.change(() => new Set(e.taskIds));
    });
    load();
    return () => { sync.cancel(); off(); };
  }, [threadId]);
  return tasks;
}
