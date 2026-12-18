import type { BackendEvent, NimisApi } from "@shared/types";

/**
 * `window.nimis` for the browser sandbox (src/sandbox/server.ts) and for remote access from a paired
 * device (src/main/remote.ts). The Electron app gets the same API from its preload script over IPC;
 * this one goes over HTTP and server-sent events.
 */
/** How often to check whether nimis is back, once the event stream has given up. */
export const RECONNECT_MS = 5_000;

/** The part of an EventSource connectEvents uses. */
export interface EventStream {
  onmessage: ((e: MessageEvent<string>) => void) | null;
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
  readonly readyState: number;
  addEventListener(type: "hello", listener: (e: MessageEvent<string>) => void): void;
  close(): void;
}

/** What connectEvents needs from the page; tests stand in for it. */
export interface EventsHost {
  open(): EventStream;
  deliver(event: BackendEvent): void;
  /** Whether nimis answers this device now: as a paired device, as one that isn't (revoked), or not at all. */
  reach(): Promise<"paired" | "unpaired" | "down">;
  /** Goes to the pairing page. */
  pair(): void;
  /** Loads the page again, for the code of a relaunched or restarted nimis. */
  reload(): void;
  later(fn: () => void, ms: number): void;
}

/** EventSource.CLOSED, which isn't defined outside a browser. */
const CLOSED = 2;

/**
 * Delivers the backend's events. Events sent while the stream was down (a phone asleep, a server
 * restart) are lost, and with them maybe an approval, so when it comes back a `resync` event tells the
 * page to load everything again, keeping what's typed in it. The browser reconnects by itself after a
 * network error; a stream answered with an error (a revoked device, a proxy whose nimis is gone) closes
 * for good, so this checks every few seconds until nimis answers, then reconnects, or goes to pairing
 * if this device isn't paired any more. Coming back to another run of nimis (relaunched, perhaps into
 * another build), it reloads the page, to run that build's code.
 */
export function connectEvents(host: EventsHost): void {
  // Whether the stream failed since it was last open, so events (or, before it ever opened, the
  // page's first loads) may have been missed.
  let missed = false;
  // The run of nimis the stream first greeted this page from (see INSTANCE in src/main/httpApi.ts).
  let instance: string | null = null;
  const connect = () => {
    const source = host.open();
    source.onmessage = (e) => host.deliver(JSON.parse(e.data) as BackendEvent);
    // Another run answers after a relaunch or restart, maybe of another build, which this page's code may not match.
    source.addEventListener("hello", (e) => {
      if (instance !== null && e.data !== instance) host.reload();
      instance = e.data;
    });
    source.onopen = () => {
      host.deliver({ type: missed ? "resync" : "events-connected" });
      missed = false;
    };
    source.onerror = () => {
      if (!missed) host.deliver({ type: "events-disconnected" });
      missed = true;
      if (source.readyState !== CLOSED) return;
      source.close();
      const check = async () => {
        const reached = await host.reach();
        if (reached === "paired") connect();
        else if (reached === "unpaired") host.pair();
        else host.later(() => void check(), RECONNECT_MS);
      };
      host.later(() => void check(), RECONNECT_MS);
    };
  };
  connect();
}

let installed = false;
let connected = false;

/** The stream can open before React subscribes. Desktop IPC is ready from launch. */
export const eventsConnected = () => !installed || connected;

/** Whether window.nimis is this HTTP bridge (the sandbox, or a paired device) rather than the desktop app's IPC. */
export const viaHttp = () => installed;

/** One request to a window.nimis handler: its arguments as a JSON array. */
function post(name: string, args: unknown[]): Promise<Response> {
  return fetch(`/api/call/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
}

/** A fixed Share Sheet link opens the same editor as the pencil.
 * Consume the fragment so the next invocation also works in a reused tab. */
export function listenForCaptureLink(open: () => void): () => void {
  const check = () => {
    if (window.location.href !== window.location.origin + "/#capture") return;
    window.history.replaceState(window.history.state, "", "/");
    open();
  };
  window.addEventListener("hashchange", check);
  check();
  return () => window.removeEventListener("hashchange", check);
}

export function installHttpBridge(): void {
  installed = true;
  // The response type is whatever the named handler returns; NimisApi types the callers.
  async function call<T>(name: string, ...args: unknown[]): Promise<T> {
    const res = await post(name, args);
    const body = await res.json();
    // Remote access, from a device that was revoked (or never paired): pair it again.
    if (res.status === 401 && body?.unpaired) window.location.assign("/pair");
    if (!res.ok) throw new Error(body?.error ?? `${name} failed (${res.status})`);
    return body as T;
  }

  const listeners = new Set<(event: BackendEvent) => void>();
  connectEvents({
    open: () => new EventSource("/api/events"),
    deliver: (event) => {
      if (event.type === "events-connected" || event.type === "resync") connected = true;
      if (event.type === "events-disconnected") connected = false;
      for (const listener of listeners) listener(event);
    },
    async reach() {
      try {
        const res = await post("getSettings", []);
        return res.ok ? "paired" : res.status === 401 ? "unpaired" : "down";
      } catch {
        return "down";
      }
    },
    pair: () => window.location.assign("/pair"),
    reload: () => window.location.reload(),
    later: (fn, ms) => setTimeout(fn, ms),
  });

  const fn =
    (name: string) =>
    (...args: unknown[]) =>
      call<never>(name, ...args);

  const api: NimisApi = {
    capture: fn("capture"),
    listProjects: fn("listProjects"),
    // There's no folder dialog to show here, so the path is typed (or a thread adds it with its add_project tool).
    async addProject() {
      const path = window.prompt("The full path of a git repository on the Mac running Nimis (like ~/code/app):");
      return path?.trim() ? call("addProject", path) : null;
    },
    projectBeads: fn("projectBeads"),
    projectBead: fn("projectBead"),
    editBead: fn("editBead"),
    beadSetup: fn("beadSetup"),
    initializeBeads: fn("initializeBeads"),
    beadSyncStatus: fn("beadSyncStatus"),
    syncBeads: fn("syncBeads"),
    listBeads: fn("listBeads"),
    linkBead: fn("linkBead"),
    updateProject: fn("updateProject"),
    removeProject: fn("removeProject"),
    toggleProjectCollapsed: fn("toggleProjectCollapsed"),
    reorderProjects: fn("reorderProjects"),
    privateThreads: fn("privateThreads"),
    listThreads: fn("listThreads"),
    reorderThreads: fn("reorderThreads"),
    createThread: fn("createThread"),
    manageAssistant: fn("manageAssistant"),
    createAssistant: fn("createAssistant"),
    inspectReplyMemory: fn("inspectReplyMemory"),
    getAssistantInstructions: fn("getAssistantInstructions"),
    getAssistantMemory: fn("getAssistantMemory"),
    changeAssistantMemory: fn("changeAssistantMemory"),
    getAssistantBrowserProfile: fn("getAssistantBrowserProfile"),
    setAssistantBrowserProfile: fn("setAssistantBrowserProfile"),
    connectAssistantCalendar: async () => { throw new Error("Use the desktop app."); },
    cancelAssistantCalendarConnection: async () => { throw new Error("Use the desktop app."); },
    disconnectAssistantCalendar: async () => { throw new Error("Use the desktop app."); },
    getAssistantIntegrationAccess: fn("getAssistantIntegrationAccess"),
    getAssistantPreferences: fn("getAssistantPreferences"),
    changeAssistantPreference: fn("changeAssistantPreference"),
    assistantFolder: fn("assistantFolder"),
    testNotification: fn("testNotification"),
    startNewSession: fn("startNewSession"),
    sendMessage: fn("sendMessage"),
    startUpload: fn("startUpload"),
    uploadChunk: fn("uploadChunk"),
    cancelUpload: fn("cancelUpload"),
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
    compactingThreads: fn("compactingThreads"),
    settleThread: fn("settleThread"),
    unsettleThread: fn("unsettleThread"),
    setAutoSettle: fn("setAutoSettle"),
    snoozeThread: fn("snoozeThread"),
    unsnoozeThread: fn("unsnoozeThread"),
    deleteThread: fn("deleteThread"),
    composerCommands: fn("composerCommands"),
    getEvents: fn("getEvents"),
    searchThreads: fn("searchThreads"),
    toolImage: fn("toolImage"),
    addLink: fn("addLink"),
    removeLink: fn("removeLink"),
    setLinkRole: fn("setLinkRole"),
    setAutoReview: fn("setAutoReview"),
    setConflictResolution: fn("setConflictResolution"),
    markThreadSeen: fn("markThreadSeen"),
    dismissAlert: fn("dismissAlert"),
    pendingApprovals: fn("pendingApprovals"),
    resolveApproval: fn("resolveApproval"),
    answerQuestion: fn("answerQuestion"),
    liveTasks: fn("liveTasks"),
    stopTask: fn("stopTask"),
    backgroundTask: fn("backgroundTask"),
    openThreadIn: fn("openThreadIn"),
    openAttachment: fn("openAttachment"),
    readAttachment: fn("readAttachment"),
    previewAttachment: fn("previewAttachment"),
    previewLocalImage: fn("previewLocalImage"),
    previewLocalFile: fn("previewLocalFile"),
    reviewCommits: fn("reviewCommits"),
    reviewList: fn("reviewList"),
    reviewFile: fn("reviewFile"),
    viewedPaths: fn("viewedPaths"),
    setViewed: fn("setViewed"),
    getChanges: fn("getChanges"),
    getFileDiff: fn("getFileDiff"),
    changeTotals: fn("changeTotals"),
    draftCommitPr: fn("draftCommitPr"),
    commitAndPr: fn("commitAndPr"),
    listDiskWorktrees: fn("listDiskWorktrees"),
    measureWorktree: fn("measureWorktree"),
    getStorage: fn("getStorage"),
    removeDiskWorktree: fn("removeDiskWorktree"),
    pruneMissingWorktrees: fn("pruneMissingWorktrees"),
    getBrowser: fn("getBrowser"),
    navigateBrowser: fn("navigateBrowser"),
    closeBrowser: fn("closeBrowser"),
    placeBrowser: fn("placeBrowser"),
    setBrowserViewport: fn("setBrowserViewport"),
    getUsage: fn("getUsage"),
    getUsageHistory: fn("getUsageHistory"),
    getCodexHistory: fn("getCodexHistory"),
    respondDecision: fn("respondDecision"),
    listPrAssignments: fn("listPrAssignments"),
    getSettings: fn("getSettings"),
    providerStatus: fn("providerStatus"),
    updateSettings: fn("updateSettings"),
    listSchedules: fn("listSchedules"),
    createSchedule: fn("createSchedule"),
    updateSchedule: fn("updateSchedule"),
    setSchedulePaused: fn("setSchedulePaused"),
    deleteSchedule: fn("deleteSchedule"),
    runScheduleNow: fn("runScheduleNow"),
    listTemplates: fn("listTemplates"),
    reviewAssistantSettings: fn("reviewAssistantSettings"),
    cancelAssistantSettings: fn("cancelAssistantSettings"),
    approveAssistantSettings: fn("approveAssistantSettings"),
    approveWorkerRole: fn("approveWorkerRole"),
    createTemplate: fn("createTemplate"),
    updateTemplate: fn("updateTemplate"),
    deleteTemplate: fn("deleteTemplate"),
    relaunchInfo: fn("relaunchInfo"),
    buildForRelaunch: fn("buildForRelaunch"),
    relaunch: fn("relaunch"),
    speechState: fn("speechState"),
    perfStats: fn("perfStats"),
    recordPerfTrace: fn("recordPerfTrace"),
    prepareSpeech: fn("prepareSpeech"),
    transcribe: fn("transcribe"),
    readAloudState: fn("readAloudState"),
    spokenBrief: fn("spokenBrief"),
    prepareReadAloud: fn("prepareReadAloud"),
    readAloud: fn("readAloud"),
    desktop: fn("desktop"),
    getRemoteAccess: fn("getRemoteAccess"),
    updateRemoteAccess: fn("updateRemoteAccess"),
    startRemotePairing: fn("startRemotePairing"),
    revokeRemoteDevice: fn("revokeRemoteDevice"),
    createVoiceToken: fn("createVoiceToken"),
    revokeVoiceToken: fn("revokeVoiceToken"),
    createGlassesToken: fn("createGlassesToken"),
    revokeGlassesToken: fn("revokeGlassesToken"),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  window.onQuickCapture = listenForCaptureLink;
  window.nimis = api;
}
