import type { BackendEvent, NimisApi } from "@shared/types";

/**
 * `window.nimis` for the browser sandbox (src/sandbox/server.ts) and for remote access from a paired
 * device (src/main/remote.ts). The Electron app gets the same API from its preload script over IPC;
 * this one goes over HTTP and server-sent events.
 */
export function installHttpBridge(): void {
  // The response type is whatever the named handler returns; NimisApi types the callers.
  async function call<T>(name: string, ...args: unknown[]): Promise<T> {
    const res = await fetch(`/api/call/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    const body = await res.json();
    // Remote access, from a device that was revoked (or never paired): pair it again.
    if (res.status === 401 && body?.unpaired) window.location.assign("/pair");
    if (!res.ok) throw new Error(body?.error ?? `${name} failed (${res.status})`);
    return body as T;
  }

  const listeners = new Set<(event: BackendEvent) => void>();
  const source = new EventSource("/api/events");
  source.onmessage = (e) => {
    const event = JSON.parse(e.data) as BackendEvent;
    for (const listener of listeners) listener(event);
  };
  // Events sent while the stream was down (a phone asleep, a server restart) are gone, and with them
  // maybe an approval, so load everything again once it's back. A stream refused outright (a revoked
  // device) closes for good; reloading then lands on the pairing page.
  let opened = false;
  source.onopen = () => {
    if (opened) window.location.reload();
    opened = true;
  };
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) setTimeout(() => window.location.reload(), 3000);
  };

  const fn =
    (name: string) =>
    (...args: unknown[]) =>
      call<never>(name, ...args);

  const api: NimisApi = {
    listProjects: fn("listProjects"),
    async addProject() {
      const path = window.prompt("Path to a git repository on the sandbox host:");
      return path ? call("addProjectAtPath", path) : null;
    },
    updateProject: fn("updateProject"),
    removeProject: fn("removeProject"),
    reorderProjects: fn("reorderProjects"),
    listThreads: fn("listThreads"),
    reorderThreads: fn("reorderThreads"),
    createThread: fn("createThread"),
    sendMessage: fn("sendMessage"),
    getQueue: fn("getQueue"),
    updateQueuedMessage: fn("updateQueuedMessage"),
    removeQueuedMessage: fn("removeQueuedMessage"),
    reorderQueue: fn("reorderQueue"),
    sendQueuedMessage: fn("sendQueuedMessage"),
    resumeQueue: fn("resumeQueue"),
    interruptThread: fn("interruptThread"),
    setPermissionMode: fn("setPermissionMode"),
    setEffort: fn("setEffort"),
    setModel: fn("setModel"),
    renameThread: fn("renameThread"),
    regenerateTitle: fn("regenerateTitle"),
    regenerateOpenTitles: fn("regenerateOpenTitles"),
    titlingThreads: fn("titlingThreads"),
    settleThread: fn("settleThread"),
    unsettleThread: fn("unsettleThread"),
    snoozeThread: fn("snoozeThread"),
    unsnoozeThread: fn("unsnoozeThread"),
    deleteThread: fn("deleteThread"),
    getEvents: fn("getEvents"),
    searchThreads: fn("searchThreads"),
    toolImage: fn("toolImage"),
    addLink: fn("addLink"),
    removeLink: fn("removeLink"),
    setLinkRole: fn("setLinkRole"),
    markThreadSeen: fn("markThreadSeen"),
    pendingApprovals: fn("pendingApprovals"),
    resolveApproval: fn("resolveApproval"),
    liveTasks: fn("liveTasks"),
    stopTask: fn("stopTask"),
    backgroundTask: fn("backgroundTask"),
    openThreadIn: fn("openThreadIn"),
    openAttachment: fn("openAttachment"),
    getChanges: fn("getChanges"),
    getFileDiff: fn("getFileDiff"),
    changeTotals: fn("changeTotals"),
    listDiskWorktrees: fn("listDiskWorktrees"),
    measureWorktree: fn("measureWorktree"),
    removeDiskWorktree: fn("removeDiskWorktree"),
    pruneMissingWorktrees: fn("pruneMissingWorktrees"),
    getBrowser: fn("getBrowser"),
    navigateBrowser: fn("navigateBrowser"),
    closeBrowser: fn("closeBrowser"),
    placeBrowser: fn("placeBrowser"),
    setBrowserViewport: fn("setBrowserViewport"),
    getUsage: fn("getUsage"),
    getUsageHistory: fn("getUsageHistory"),
    getSettings: fn("getSettings"),
    updateSettings: fn("updateSettings"),
    listSchedules: fn("listSchedules"),
    createSchedule: fn("createSchedule"),
    updateSchedule: fn("updateSchedule"),
    setSchedulePaused: fn("setSchedulePaused"),
    deleteSchedule: fn("deleteSchedule"),
    runScheduleNow: fn("runScheduleNow"),
    listTemplates: fn("listTemplates"),
    createTemplate: fn("createTemplate"),
    updateTemplate: fn("updateTemplate"),
    deleteTemplate: fn("deleteTemplate"),
    relaunchInfo: fn("relaunchInfo"),
    buildForRelaunch: fn("buildForRelaunch"),
    relaunch: fn("relaunch"),
    speechState: fn("speechState"),
    prepareSpeech: fn("prepareSpeech"),
    transcribe: fn("transcribe"),
    getRemoteAccess: fn("getRemoteAccess"),
    updateRemoteAccess: fn("updateRemoteAccess"),
    startRemotePairing: fn("startRemotePairing"),
    revokeRemoteDevice: fn("revokeRemoteDevice"),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  window.nimis = api;
}
