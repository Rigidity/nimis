import { useEffect, useState } from "react";
import type { ApprovalRequest, PlanUsage, Project, Settings, StoredEvent, Thread, ThreadQueue } from "@shared/types";
import { bySidebarOrder } from "./reorder";

/** Live projects, threads, pending approvals, running subagents and plan usage, kept in sync with backend events. */
export function useBackendState() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<PlanUsage | null>(null);
  /** Threads whose title is being generated right now. */
  const [titling, setTitling] = useState<ReadonlySet<string>>(new Set());
  /** How many subagents each thread is running, by thread id; threads running none are left out. */
  const [subagents, setSubagents] = useState<Readonly<Record<string, number>>>({});

  useEffect(() => {
    const api = window.nimis;
    void api.listProjects().then(setProjects);
    void api.listThreads().then(setThreads);
    void api.pendingApprovals().then(setApprovals);
    void api.getSettings().then(setSettings);
    // A report that arrived while this was loading is newer than what it loaded.
    void api.getUsage().then((loaded) => setUsage((live) => live ?? loaded));
    void api.titlingThreads().then((ids) => setTitling(new Set(ids)));
    // As with usage, a thread's count that arrived while this was loading is newer than what it loaded.
    const subagentsLive = new Set<string>();
    void api.runningSubagents().then((loaded) =>
      setSubagents((live) => {
        const merged = Object.fromEntries(Object.entries(loaded).filter(([id]) => !subagentsLive.has(id)));
        for (const id of subagentsLive) if (live[id]) merged[id] = live[id];
        return merged;
      }),
    );
    return api.onEvent((e) => {
      switch (e.type) {
        case "projects-changed":
          void api.listProjects().then(setProjects);
          void api.listThreads().then(setThreads);
          break;
        case "thread-updated":
          setThreads((ts) => [...ts.filter((t) => t.id !== e.thread.id), e.thread].sort(bySidebarOrder));
          break;
        case "thread-deleted":
          setThreads((ts) => ts.filter((t) => t.id !== e.threadId));
          setSubagents(({ [e.threadId]: _gone, ...rest }) => rest);
          setApprovals((as) => as.filter((a) => a.threadId !== e.threadId));
          break;
        case "approval-requested":
          setApprovals((as) => [...as, e.request]);
          break;
        case "approval-resolved":
          setApprovals((as) => as.filter((a) => a.id !== e.id));
          break;
        case "usage-updated":
          setUsage(e.usage);
          break;
        case "thread-titling":
          setTitling((s) => {
            const next = new Set(s);
            if (e.titling) next.add(e.threadId);
            else next.delete(e.threadId);
            return next;
          });
          break;
        case "thread-event":
        case "thread-partial":
          break; // Per-thread; handled by useThreadEvents.
        case "relaunch-updated":
          break; // Handled by the settings page's relaunch section.
        case "queue-updated":
          break; // Per-thread; handled by useThreadQueue.
        case "subagents-updated":
          subagentsLive.add(e.threadId);
          setSubagents(({ [e.threadId]: _old, ...rest }) => (e.count ? { ...rest, [e.threadId]: e.count } : rest));
          break;
        case "thread-attention":
          break; // An alert; handled by useAttentionAlerts.
        default: {
          const unhandled: never = e;
          void unhandled;
        }
      }
    });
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
      void window.nimis.listProjects().then(setProjects);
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

  return { projects, threads, approvals, titling, subagents, settings, usage, setSettings, upsertProject, upsertThread, reorderProjects, reorderThreads };
}

/**
 * A thread's timeline, loaded once and then appended to from live events, plus the text
 * Claude is streaming right now (null when nothing is streaming).
 */
export function useThreadEvents(threadId: string): { events: StoredEvent[]; partial: string | null } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [partial, setPartial] = useState<string | null>(null);
  useEffect(() => {
    setEvents([]);
    setPartial(null);
    let live: StoredEvent[] = [];
    let loaded = false;
    const off = window.nimis.onEvent((e) => {
      if (e.type === "thread-partial" && e.threadId === threadId) setPartial(e.text);
      if (e.type !== "thread-event" || e.event.threadId !== threadId) return;
      if (loaded) setEvents((es) => (es.some((x) => x.seq === e.event.seq) ? es : [...es, e.event]));
      else live.push(e.event);
    });
    void window.nimis.getEvents(threadId).then((initial) => {
      loaded = true;
      const seen = new Set(initial.map((e) => e.seq));
      setEvents([...initial, ...live.filter((e) => !seen.has(e.seq))]);
      live = [];
    });
    return off;
  }, [threadId]);
  return { events, partial };
}

/** A thread's queued messages, loaded once and then kept current from queue-updated events. */
export function useThreadQueue(threadId: string): ThreadQueue | null {
  const [queue, setQueue] = useState<ThreadQueue | null>(null);
  useEffect(() => {
    setQueue(null);
    let live = false;
    const off = window.nimis.onEvent((e) => {
      if (e.type !== "queue-updated" || e.queue.threadId !== threadId) return;
      live = true;
      setQueue(e.queue);
    });
    // An update that arrived while this loaded is newer than what it loaded.
    void window.nimis.getQueue(threadId).then((loaded) => {
      if (!live) setQueue(loaded);
    });
    return off;
  }, [threadId]);
  return queue;
}
