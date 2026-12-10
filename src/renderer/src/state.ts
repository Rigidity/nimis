import { useEffect, useState } from "react";
import type { ApprovalRequest, Project, Settings, StoredEvent, Thread } from "@shared/types";

/** Live projects, threads and pending approvals, kept in sync with backend events. */
export function useBackendState() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);

  useEffect(() => {
    const api = window.nimis;
    void api.listProjects().then(setProjects);
    void api.listThreads().then(setThreads);
    void api.pendingApprovals().then(setApprovals);
    void api.getSettings().then(setSettings);
    return api.onEvent((e) => {
      switch (e.type) {
        case "projects-changed":
          void api.listProjects().then(setProjects);
          void api.listThreads().then(setThreads);
          break;
        case "thread-updated":
          setThreads((ts) => {
            const rest = ts.filter((t) => t.id !== e.thread.id);
            return [e.thread, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
          });
          break;
        case "thread-deleted":
          setThreads((ts) => ts.filter((t) => t.id !== e.threadId));
          setApprovals((as) => as.filter((a) => a.threadId !== e.threadId));
          break;
        case "approval-requested":
          setApprovals((as) => [...as, e.request]);
          break;
        case "approval-resolved":
          setApprovals((as) => as.filter((a) => a.id !== e.id));
          break;
        case "thread-event":
        case "thread-partial":
          break; // Per-thread; handled by useThreadEvents.
        default: {
          const unhandled: never = e;
          void unhandled;
        }
      }
    });
  }, []);

  /** Adds or replaces a project locally, ahead of the backend's projects-changed refresh. */
  const upsertProject = (project: Project) =>
    setProjects((ps) => [...ps.filter((p) => p.id !== project.id), project].sort((a, b) => a.name.localeCompare(b.name)));

  /** Adds a thread locally if it isn't known yet, ahead of the backend's thread-updated event. */
  const upsertThread = (thread: Thread) =>
    setThreads((ts) => (ts.some((t) => t.id === thread.id) ? ts : [thread, ...ts]));

  return { projects, threads, approvals, settings, setSettings, upsertProject, upsertThread };
}

/**
 * A thread's timeline, loaded once and then appended to from live events, plus the text
 * Claude is streaming right now (null when nothing is streaming).
 */
export function useThreadEvents(threadId: string | null): { events: StoredEvent[]; partial: string | null } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [partial, setPartial] = useState<string | null>(null);
  useEffect(() => {
    setEvents([]);
    setPartial(null);
    if (!threadId) return;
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
