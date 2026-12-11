import type { CreateThreadInput, EffortLevel, NimisApi, PermissionMode, Project, RelaunchInfo, Settings } from "@shared/types";
import type { Backend } from "./backend";

/** What differs between hosts: the Electron app uses native dialogs, the browser sandbox does not. */
export interface HostServices {
  pickDirectory(): Promise<string | null>;
  openPath(path: string): Promise<void>;
  /** Running nimis from a branch, where the host can (the Electron app). */
  relaunch?: {
    info(): Promise<RelaunchInfo | null>;
    build(branch: string): Promise<void>;
    relaunch(confirmed: boolean): Promise<void>;
  };
}

const noRelaunch = () => Promise.reject(new Error("Relaunching is only possible in the nimis app."));

type Handlers = { [K in Exclude<keyof NimisApi, "onEvent">]: (...args: Parameters<NimisApi[K]>) => unknown };

/**
 * The request handlers behind `window.nimis`, independent of transport. Electron serves them
 * over IPC (src/main/index.ts); the sandbox serves them over HTTP (src/sandbox/server.ts).
 */
export function createHandlers(backend: Backend, host: HostServices): Handlers {
  return {
    listProjects: () => backend.listProjects(),
    addProject: async () => {
      const path = await host.pickDirectory();
      return path ? backend.addProject(path) : null;
    },
    updateProject: (id: string, patch: Partial<Pick<Project, "name" | "setupScript">>) => backend.updateProject(id, patch),
    removeProject: (id: string) => backend.removeProject(id),
    reorderProjects: (ids: string[]) => backend.reorderProjects(ids),

    listThreads: (projectId?: string) => backend.listThreads(projectId),
    reorderThreads: (projectId: string, ids: string[]) => backend.reorderThreads(projectId, ids),
    createThread: (input: CreateThreadInput) => backend.createThread(input),
    sendMessage: (threadId: string, text: string) => backend.sendMessage(threadId, text),
    interruptThread: (threadId: string) => backend.interruptThread(threadId),
    setPermissionMode: (threadId: string, mode: PermissionMode) => backend.setPermissionMode(threadId, mode),
    setEffort: (threadId: string, effort: EffortLevel) => backend.setEffort(threadId, effort),
    renameThread: (threadId: string, title: string) => backend.renameThread(threadId, title),
    regenerateTitle: (threadId: string) => backend.regenerateTitle(threadId),
    titlingThreads: () => backend.titlingThreads(),
    settleThread: (threadId: string) => backend.settleThread(threadId),
    unsettleThread: (threadId: string) => backend.unsettleThread(threadId),
    deleteThread: (threadId: string, removeWorktree: boolean) => backend.deleteThread(threadId, removeWorktree),
    getEvents: (threadId: string) => backend.getEvents(threadId),
    pendingApprovals: () => backend.pendingApprovals(),
    resolveApproval: (id: string, allow: boolean, message?: string) => backend.resolveApproval(id, allow, message),
    openPath: (path: string) => host.openPath(path),

    getUsage: () => backend.getUsage(),
    getSettings: () => backend.getSettings(),
    updateSettings: (patch: Partial<Settings>) => backend.updateSettings(patch),

    relaunchInfo: () => host.relaunch?.info() ?? Promise.resolve(null),
    buildForRelaunch: (branch: string) => host.relaunch?.build(branch) ?? noRelaunch(),
    relaunch: (confirmed: boolean) => host.relaunch?.relaunch(confirmed) ?? noRelaunch(),
  };
}
