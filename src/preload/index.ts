import { contextBridge, ipcRenderer } from "electron";
import { Rpc, type RpcMessage } from "@shared/rpc";
import type { BackendEvent, NimisApi } from "@shared/types";

// The page talks to the backend process over a MessagePort the main process hands it, so its calls
// and the backend's events skip the main process, whose thread also draws the window (see
// src/main/index.ts). Calls made before the port arrives wait for it.
/** The DOM's MessagePort, which this project's Node-side types don't include. */
type Port = Electron.IpcRendererEvent["ports"][number];
let port: Port | null = null;
const waiting: RpcMessage[] = [];
let receive: (message: unknown) => void = () => {};
const listeners = new Set<(event: BackendEvent) => void>();
const forms = new Map<string, import("@shared/elicitation").Prompt>();
let onForm: ((id: string, prompt?: import("@shared/elicitation").Prompt) => void) | undefined;
function clearForms() {
  for (const id of forms.keys()) onForm?.(id);
  forms.clear();
}
const backend = new Rpc(
  {
    send: (m) => (port ? port.postMessage(m) : waiting.push(m)),
    listen: (r) => (receive = r),
  },
  {},
  (name, args) => {
    if (name === "serverForm") {
      const [id, prompt] = args as [string, import("@shared/elicitation").Prompt?];
      if (prompt) forms.set(id, prompt);
      else forms.delete(id);
      onForm?.(id, prompt);
      return;
    }
    if (name !== "event") return;
    for (const listener of listeners) listener(args[0] as BackendEvent);
  },
);
ipcRenderer.on("nimis:port", (e) => {
  clearForms();
  port = e.ports[0] ?? null;
  if (!port) return;
  const active = port;
  port.onmessage = (m: { data: unknown }) => { if (port === active) receive(m.data); };
  port.onclose = () => { if (port === active) clearForms(); };
  for (const m of waiting.splice(0)) port.postMessage(m);
});
ipcRenderer.send("nimis:connect");

// NimisApi types each call's answer; the backend's handlers give it.
const call =
  (name: string) =>
  (...args: unknown[]) =>
    backend.call<never>(name, ...args);

const api: NimisApi = {
  capture: call("capture"),
  listProjects: call("listProjects"),
  addProject: call("addProject"),
  projectBeads: call("projectBeads"),
  projectBead: call("projectBead"),
  editBead: call("editBead"),
  beadSetup: call("beadSetup"),
  initializeBeads: call("initializeBeads"),
  beadSyncStatus: call("beadSyncStatus"),
  syncBeads: call("syncBeads"),
  listBeads: call("listBeads"),
  linkBead: call("linkBead"),
  updateProject: call("updateProject"),
  removeProject: call("removeProject"),
  toggleProjectCollapsed: call("toggleProjectCollapsed"),
  reorderProjects: call("reorderProjects"),
  privateThreads: call("privateThreads"),
  listThreads: call("listThreads"),
  reorderThreads: call("reorderThreads"),
  createThread: call("createThread"),
  manageAssistant: call("manageAssistant"),
  createAssistant: call("createAssistant"),
  inspectReplyMemory: call("inspectReplyMemory"),
  getAssistantInstructions: call("getAssistantInstructions"),
  getAssistantMemory: call("getAssistantMemory"),
  changeAssistantMemory: call("changeAssistantMemory"),
  getAssistantBrowserProfile: call("getAssistantBrowserProfile"),
  setAssistantBrowserProfile: call("setAssistantBrowserProfile"),
  connectAssistantCalendar: call("connectAssistantCalendar"),
  cancelAssistantCalendarConnection: call("cancelAssistantCalendarConnection"),
  disconnectAssistantCalendar: call("disconnectAssistantCalendar"),
  getAssistantIntegrationAccess: call("getAssistantIntegrationAccess"),
  getAssistantPreferences: call("getAssistantPreferences"),
  changeAssistantPreference: call("changeAssistantPreference"),
  assistantFolder: call("assistantFolder"),
  testNotification: call("testNotification"),
  startNewSession: call("startNewSession"),
  sendMessage: call("sendMessage"),
  startUpload: call("startUpload"),
  uploadChunk: call("uploadChunk"),
  cancelUpload: call("cancelUpload"),
  getQueue: call("getQueue"),
  updateQueuedMessage: call("updateQueuedMessage"),
  removeQueuedMessage: call("removeQueuedMessage"),
  reorderQueue: call("reorderQueue"),
  sendQueuedMessage: call("sendQueuedMessage"),
  resumeQueue: call("resumeQueue"),
  interruptThread: call("interruptThread"),
  setPermissionMode: call("setPermissionMode"),
  setEffort: call("setEffort"),
  setModel: call("setModel"),
  renameThread: call("renameThread"),
  regenerateTitle: call("regenerateTitle"),
  regenerateOpenTitles: call("regenerateOpenTitles"),
  titlingThreads: call("titlingThreads"),
  compactingThreads: call("compactingThreads"),
  settleThread: call("settleThread"),
  unsettleThread: call("unsettleThread"),
  setAutoSettle: call("setAutoSettle"),
  snoozeThread: call("snoozeThread"),
  unsnoozeThread: call("unsnoozeThread"),
  deleteThread: call("deleteThread"),
  composerCommands: call("composerCommands"),
  getEvents: call("getEvents"),
  searchThreads: call("searchThreads"),
  toolImage: call("toolImage"),
  addLink: call("addLink"),
  removeLink: call("removeLink"),
  setLinkRole: call("setLinkRole"),
  setAutoReview: call("setAutoReview"),
  setConflictResolution: call("setConflictResolution"),
  markThreadSeen: call("markThreadSeen"),
  dismissAlert: call("dismissAlert"),
  pendingApprovals: call("pendingApprovals"),
  resolveApproval: call("resolveApproval"),
  answerQuestion: call("answerQuestion"),
  liveTasks: call("liveTasks"),
  stopTask: call("stopTask"),
  backgroundTask: call("backgroundTask"),
  openThreadIn: call("openThreadIn"),
  openAttachment: call("openAttachment"),
  readAttachment: call("readAttachment"),
  previewAttachment: call("previewAttachment"),
  previewLocalImage: call("previewLocalImage"),
  previewLocalFile: call("previewLocalFile"),
  reviewCommits: call("reviewCommits"),
  reviewList: call("reviewList"),
  reviewFile: call("reviewFile"),
  viewedPaths: call("viewedPaths"),
  setViewed: call("setViewed"),
  getChanges: call("getChanges"),
  getFileDiff: call("getFileDiff"),
  changeTotals: call("changeTotals"),
  listDiskWorktrees: call("listDiskWorktrees"),
  measureWorktree: call("measureWorktree"),
  getStorage: call("getStorage"),
  removeDiskWorktree: call("removeDiskWorktree"),
  pruneMissingWorktrees: call("pruneMissingWorktrees"),
  getBrowser: call("getBrowser"),
  navigateBrowser: call("navigateBrowser"),
  closeBrowser: call("closeBrowser"),
  placeBrowser: call("placeBrowser"),
  setBrowserViewport: call("setBrowserViewport"),
  getUsage: call("getUsage"),
  getUsageHistory: call("getUsageHistory"),
  getCodexHistory: call("getCodexHistory"),
  respondDecision: call("respondDecision"),
  listPrAssignments: call("listPrAssignments"),
  getSettings: call("getSettings"),
  providerStatus: call("providerStatus"),
  updateSettings: call("updateSettings"),
  listSchedules: call("listSchedules"),
  createSchedule: call("createSchedule"),
  updateSchedule: call("updateSchedule"),
  setSchedulePaused: call("setSchedulePaused"),
  deleteSchedule: call("deleteSchedule"),
  runScheduleNow: call("runScheduleNow"),
  listTemplates: call("listTemplates"),
  reviewAssistantSettings: call("reviewAssistantSettings"),
  cancelAssistantSettings: call("cancelAssistantSettings"),
  approveAssistantSettings: call("approveAssistantSettings"),
  approveWorkerRole: call("approveWorkerRole"),
  createTemplate: call("createTemplate"),
  updateTemplate: call("updateTemplate"),
  deleteTemplate: call("deleteTemplate"),
  relaunchInfo: call("relaunchInfo"),
  buildForRelaunch: call("buildForRelaunch"),
  relaunch: call("relaunch"),
  speechState: call("speechState"),
  perfStats: call("perfStats"),
  recordPerfTrace: call("recordPerfTrace"),
  prepareSpeech: call("prepareSpeech"),
  transcribe: call("transcribe"),
  readAloudState: call("readAloudState"),
  spokenBrief: call("spokenBrief"),
  prepareReadAloud: call("prepareReadAloud"),
  readAloud: call("readAloud"),
  desktop: call("desktop"),
  getRemoteAccess: call("getRemoteAccess"),
  updateRemoteAccess: call("updateRemoteAccess"),
  startRemotePairing: call("startRemotePairing"),
  revokeRemoteDevice: call("revokeRemoteDevice"),
  createVoiceToken: call("createVoiceToken"),
  revokeVoiceToken: call("revokeVoiceToken"),
  createGlassesToken: call("createGlassesToken"),
  revokeGlassesToken: call("revokeGlassesToken"),
  onEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

contextBridge.exposeInMainWorld("nimis", api);
contextBridge.exposeInMainWorld("onServerForm", (listener: NonNullable<typeof onForm>) => {
  onForm = listener;
  for (const [id, prompt] of forms) listener(id, prompt);
  return () => { onForm = undefined; };
});
contextBridge.exposeInMainWorld("answerServerForm", (id: string, reply: import("@shared/elicitation").Reply) => {
  if (forms.delete(id)) void backend.call("answerServerForm", id, reply).catch(() => {});
});

// A global shortcut can create the window before React mounts.
let openCapture: (() => void) | undefined;
let pendingCapture = false;
ipcRenderer.on("nimis:quick-capture", () => {
  if (openCapture) openCapture();
  else pendingCapture = true;
});
contextBridge.exposeInMainWorld("captureRegistered", () => ipcRenderer.invoke("nimis:capture-registered"));
contextBridge.exposeInMainWorld("onQuickCapture", (open: () => void) => {
  openCapture = open;
  if (pendingCapture) {
    pendingCapture = false;
    open();
  }
  return () => { openCapture = undefined; };
});

// Desktop only: threads in windows of their own (see openThreadWindow in src/main/index.ts).
type ThreadWindows = { open: string[]; focused: string | null };
let threadWindows: ThreadWindows = { open: [], focused: null };
const threadWindowListeners = new Set<(state: ThreadWindows) => void>();
const setThreadWindows = (state: ThreadWindows | null) => {
  if (!state) return;
  threadWindows = state;
  for (const listener of threadWindowListeners) listener(state);
};
ipcRenderer.on("nimis:thread-windows", (_e, state: ThreadWindows) => setThreadWindows(state));
void ipcRenderer.invoke("nimis:thread-windows").then(setThreadWindows, () => {});
contextBridge.exposeInMainWorld("threadWindows", {
  open: (threadId: string) => ipcRenderer.invoke("nimis:open-thread-window", threadId),
  current: () => threadWindows,
  subscribe(listener: (state: ThreadWindows) => void) {
    threadWindowListeners.add(listener);
    return () => { threadWindowListeners.delete(listener); };
  },
  showInMain: (view: unknown) => ipcRenderer.send("nimis:show-in-main", view),
  onShowView(listener: (view: unknown) => void) {
    const handler = (_e: unknown, view: unknown) => listener(view);
    ipcRenderer.on("nimis:show-view", handler);
    return () => { ipcRenderer.off("nimis:show-view", handler); };
  },
});

// Mac desktop only. These actions have no remote bridge.
if (process.platform === "darwin") {
  contextBridge.exposeInMainWorld("viewLocalLink", (url: string) => ipcRenderer.invoke("nimis:view-local-link", url));
  contextBridge.exposeInMainWorld("testWakeAlarm", (start: boolean) => ipcRenderer.invoke("nimis:alarm-test", start));
  contextBridge.exposeInMainWorld("setReadingMusic", (active: boolean) => ipcRenderer.invoke("nimis:reading-music", active));
}
