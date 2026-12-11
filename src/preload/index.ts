import { contextBridge, ipcRenderer } from "electron";
import type { BackendEvent, NimisApi } from "@shared/types";

const call =
  (name: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(`nimis:${name}`, ...args);

const api: NimisApi = {
  listProjects: call("listProjects"),
  addProject: call("addProject"),
  updateProject: call("updateProject"),
  removeProject: call("removeProject"),
  reorderProjects: call("reorderProjects"),
  listThreads: call("listThreads"),
  reorderThreads: call("reorderThreads"),
  createThread: call("createThread"),
  sendMessage: call("sendMessage"),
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
  settleThread: call("settleThread"),
  unsettleThread: call("unsettleThread"),
  snoozeThread: call("snoozeThread"),
  unsnoozeThread: call("unsnoozeThread"),
  deleteThread: call("deleteThread"),
  getEvents: call("getEvents"),
  searchThreads: call("searchThreads"),
  toolImage: call("toolImage"),
  addLink: call("addLink"),
  removeLink: call("removeLink"),
  setLinkRole: call("setLinkRole"),
  markThreadSeen: call("markThreadSeen"),
  pendingApprovals: call("pendingApprovals"),
  resolveApproval: call("resolveApproval"),
  liveTasks: call("liveTasks"),
  stopTask: call("stopTask"),
  backgroundTask: call("backgroundTask"),
  openThreadIn: call("openThreadIn"),
  openAttachment: call("openAttachment"),
  getChanges: call("getChanges"),
  getFileDiff: call("getFileDiff"),
  changeTotals: call("changeTotals"),
  getBrowser: call("getBrowser"),
  navigateBrowser: call("navigateBrowser"),
  closeBrowser: call("closeBrowser"),
  placeBrowser: call("placeBrowser"),
  getUsage: call("getUsage"),
  getUsageHistory: call("getUsageHistory"),
  getSettings: call("getSettings"),
  updateSettings: call("updateSettings"),
  listSchedules: call("listSchedules"),
  createSchedule: call("createSchedule"),
  updateSchedule: call("updateSchedule"),
  setSchedulePaused: call("setSchedulePaused"),
  deleteSchedule: call("deleteSchedule"),
  runScheduleNow: call("runScheduleNow"),
  listTemplates: call("listTemplates"),
  createTemplate: call("createTemplate"),
  updateTemplate: call("updateTemplate"),
  deleteTemplate: call("deleteTemplate"),
  relaunchInfo: call("relaunchInfo"),
  buildForRelaunch: call("buildForRelaunch"),
  relaunch: call("relaunch"),
  onEvent(listener) {
    const handler = (_e: unknown, event: BackendEvent) => listener(event);
    ipcRenderer.on("nimis:event", handler);
    return () => ipcRenderer.removeListener("nimis:event", handler);
  },
};

contextBridge.exposeInMainWorld("nimis", api);
