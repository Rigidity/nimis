import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { canPreviewText } from "@shared/textPreview";
import { previewLocalFile, previewLocalImage, readTextPreview } from "./localLink";
import { openPresets, type OpenTarget } from "@shared/openIn";
import type { TemplateInput } from "@shared/templates";
import type {
  AttachmentUpload,
  BeadView,
  BrowserNavigation,
  BrowserRect,
  BrowserViewport,
  ChangeSection,
  CommitPrRequest,
  CreateAssistantInput,
  CreateThreadInput,
  EffortLevel,
  EventsHeld,
  LinkRole,
  NimisApi,
  PermissionMode,
  Project,
  QueuedMessagePatch,
  RemoteAccessPatch,
  QueueSend,
  ReadAloudVoice,
  ScheduleInput,
  Settings,
  SpeechContext,
  SpeechModel,
  StorageScope,
} from "@shared/types";
import { checkRemoteDownload } from "@shared/types";
import type { ThemeChoice } from "@shared/theme";
import { cachedCodexModels } from "./codex/models";
import type { Backend } from "./backend";
import { decodePcm16 } from "@shared/pcm";
import { installedTerminals } from "./linuxTerminals";
import { openCommand, type OpenCommand } from "./openIn";
import type { Relauncher } from "./relaunch";
import type { SpeechEngine } from "./speech";
import type { ReadAloudEngine } from "./readAloud";
import type { RemoteAccess } from "./remote";
import { LoopSampler, machineLoad, startCpuProfile } from "./perf";
import type { LoopSample, MainPerfStats, PerfProcess } from "@shared/perf";

/** What differs between hosts: the Electron app uses native dialogs, the browser sandbox does not. */
export interface HostServices {
  /** The fake sandbox supplies its own catalog. */
  codexModels?: () => Promise<import("@shared/providers").ModelChoice[]>;
  pickDirectory(): Promise<string | null>;
  openPath(path: string): Promise<void>;
  /** Starts the process that opens a folder in an editor or terminal (see openIn.ts). */
  launch(command: OpenCommand): Promise<void>;
  /** Running nimis from a branch, where the host can: the Electron app, and the fake sandbox (pretending). */
  relaunch?: Pick<Relauncher, "info" | "build" | "relaunch">;
  /** What transcribes voice input: whisper.cpp, or a stand-in in the fake sandbox. */
  speech: SpeechEngine;
  /**
   * The main process's own sample and every process of the app, for the performance monitor. Only the
   * Electron app has them, where the backend runs in a process of its own; elsewhere the backend's
   * process is the main one.
   */
  mainPerf?: () => Promise<{ main: LoopSample; processes: PerfProcess[] }>;
  /**
   * Records a trace of every process for the performance monitor, with a CPU profile of the main
   * process, saves them and resolves with the trace's path (ending .json); the Electron app only.
   */
  recordTrace?: (seconds: number) => Promise<string>;
  /** What speaks replies for Read aloud: Kokoro, or a stand-in in the fake sandbox. */
  readAloud?: ReadAloudEngine;
  /** Remote access to this nimis from paired devices (see remote.ts). */
  remote?: Pick<RemoteAccess, "state" | "update" | "startPairing" | "revoke" | "createVoiceToken" | "revokeVoiceToken" | "createGlassesToken" | "revokeGlassesToken">;
}

/** The speech model Settings chose for voice input. Throws if voice input is off. */
function voiceModel(backend: Backend): SpeechModel {
  const model = backend.getSettings().voiceModel;
  if (model === "off") throw new Error("Voice input is off in Settings.");
  return model;
}

// Prefer identifiers and proper names to ordinary title prose. Project names bypass this filter.
const commonTitleWords = new Set(
  "add all and are assistant build change check clean create delete docs enable fix for from how improve into make new now off open project pull refactor remove rename request review run set show support test tests the this thread update use voice when with".split(" "),
);

function assistantPrompt(backend: Backend, id: string, vocabulary: string): string {
  // Each UTF-8 byte costs at most one Whisper token. Leave room for a leading space.
  // Settings is user-supplied and stays intact even if it alone exceeds the window.
  let remaining = 223 - Buffer.byteLength(vocabulary);
  const seen = new Set(vocabulary.toLowerCase().split(",").map((term) => term.trim()));
  const names: string[] = [];
  const words: string[] = [];
  function add(value: string, target: string[]) {
    const term = value.trim();
    const key = term.toLowerCase();
    const cost = Buffer.byteLength(term) + (vocabulary || names.length || words.length ? 2 : 0);
    if (!term || seen.has(key) || cost > remaining) return;
    remaining -= cost;
    seen.add(key);
    target.push(term);
  }

  add("Assistant", names);
  for (const project of backend.listProjects()) add(project.name, names);

  if (remaining < 4) return [vocabulary, ...names].filter(Boolean).join(", ");
  const work = backend.listThreads()
    .filter((t) => t.parentId === id && t.settledAt === null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  titles: for (const thread of work) {
    for (const title of [thread.title, ...thread.links.map((link) => link.title)]) {
      for (const word of title?.match(/[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu) ?? []) {
        if (words.length >= 8 || remaining < 4) break titles;
        if (word.length < 2 || commonTitleWords.has(word.toLowerCase())) continue;
        if (/\p{L}/u.test(word) && /[\p{Lu}\p{N}_-]/u.test(word)) add(word, words);
      }
    }
  }
  // Reserve room for names first and keep them at the end Whisper retains.
  return [vocabulary, ...words, ...names].filter(Boolean).join(", ");
}

export function speechPrompt(backend: Backend, context: SpeechContext = {}): string {
  const thread = context.threadId ? backend.getThread(context.threadId) : null;
  const vocabulary = backend.getSettings().voiceVocabulary.trim();
  if (thread?.assistant) return assistantPrompt(backend, thread.id, vocabulary);

  const projectId = context.projectId ?? thread?.projectId;
  const project = projectId ? backend.listProjects().find((p) => p.id === projectId) : undefined;
  const parts = [vocabulary, project?.name, thread?.title].filter((s): s is string => !!s?.trim());
  return parts.join(", ").slice(0, 600);
}

/** Read aloud's engine. Throws if Read aloud is off in Settings, or this host has none. */
function readAloudEngine(backend: Backend, host: HostServices): ReadAloudEngine {
  if (!backend.getSettings().readAloud) throw new Error("Read aloud is off in Settings.");
  if (!host.readAloud) throw new Error("Read aloud isn't available here.");
  return host.readAloud;
}

const noRelaunch = () => Promise.reject(new Error("Relaunching is only possible in the Nimis app."));
const noRemote = () => {
  throw new Error("Remote access isn't available here.");
};

export type Handlers = { [K in Exclude<keyof NimisApi, "onEvent">]: (...args: Parameters<NimisApi[K]>) => unknown };

/** Whether the user sends, starts or answers something in a linked computer's thread, rather than reads it. */
const actsElsewhere = (action: import("@shared/desktop").DesktopAction): boolean =>
  (action.op === "human" && action.method !== "getEvents") || (action.op === "thread" && ["create", "send", "queue", "steer"].includes(action.request.kind));

/**
 * The request handlers behind `window.nimis`, independent of transport. Electron serves them
 * from its backend process over a MessagePort to the window (backendProcess.ts); the sandbox serves
 * them over HTTP (src/sandbox/server.ts).
 */
export function createHandlers(backend: Backend, host: HostServices): Handlers {
  /** What only a person does in Nimis, which ends sleep mode. Their messages and new threads do too (see Backend.userActive). */
  const byUser = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    backend.userActive();
    return run(...args);
  };
  const perf = new LoopSampler();
  const codexModels = cachedCodexModels(host.codexModels);
  backend.discoveredCodexModels = codexModels.peek;
  return {
    listProjects: () => backend.listProjects(),
    addProject: async (path?: string) => {
      // A path comes from a device that has no folder dialog to show (a phone, the sandbox's page).
      if (path !== undefined) return backend.addProject(path);
      const picked = await host.pickDirectory();
      return picked ? backend.addProject(picked) : null;
    },
    projectBeads: (projectId, view) => backend.projectBeads(projectId, view),
    projectBead: (projectId, id) => backend.projectBead(projectId, id),
    editBead: (projectId, edit) => backend.editBead(projectId, edit),
    projectIssues: (projectId, filter, page) => backend.projectIssues(projectId, filter, page),
    projectIssue: (projectId, number) => backend.projectIssue(projectId, number),
    beadSetup: (projectId) => backend.beadSetup(projectId),
    initializeBeads: (projectId, confirmation) => backend.initializeBeads(projectId, confirmation),
    beadSyncStatus: (projectId) => backend.beadSyncStatus(projectId),
    syncBeads: (projectId, confirmation) => backend.syncBeads(projectId, confirmation),
    listBeads: (threadId: string, view: BeadView) => backend.listBeads(threadId, view),
    linkBead: (threadId, id, ifUnlinkedIn) => backend.linkBead(threadId, id, undefined, ifUnlinkedIn),
    updateProject: (id: string, patch: Partial<Pick<Project, "name" | "setupScript" | "beads" | "defaults">>) => backend.updateProject(id, patch),
    removeProject: (id: string) => backend.removeProject(id),
    toggleProjectCollapsed: (id: string) => backend.toggleProjectCollapsed(id),
    reorderProjects: (ids: string[]) => backend.reorderProjects(ids),

    listThreads: (projectId?: string) => backend.listThreads(projectId),
    reorderThreads: (projectId: string, ids: string[]) => backend.reorderThreads(projectId, ids),
    createThread: (input: CreateThreadInput) => backend.createThread({ ...input, fromUser: true }),
    listSessions: (projectId: string) => backend.imports.list(projectId),
    importSession: (projectId: string, sessionId: string) => backend.imports.import(projectId, sessionId),
    listPrivateThreads: () => backend.listPrivateThreads(),
    keepPrivateThread: (threadId: string) => backend.keepPrivateThread(threadId),
    manageAssistant: (id: string, action: Parameters<Backend["manageAssistant"]>[1]) => backend.manageAssistant(id, action),
    createAssistant: (input: CreateAssistantInput) => backend.createAssistant(input),
    inspectReplyMemory: (assistantId, threadId, seq) => backend.inspectReplyMemory(assistantId, threadId, seq),
    getAssistantBrowserProfile: (...args) => backend.getAssistantBrowserProfile(...args),
    setAssistantBrowserProfile: (...args) => backend.setAssistantBrowserProfile(...args),
    // The user confirms in Nimis, on the Mac or a paired phone, before the token is sent.
    connectAssistantCalendar: (home, primary, revision, attempt, { confirmed, ...input }) =>
      backend.integrations.connectCalendar(home, primary, revision, attempt, input, async () => confirmed === true),
    cancelAssistantCalendarConnection: (primary, attempt) => backend.integrations.cancelCalendarConnection(primary, attempt),
    disconnectAssistantCalendar: (home, primary, revision, choiceId) =>
      backend.integrations.disconnectCalendar(home, primary, revision, choiceId),
    getAssistantIntegrationAccess: (home, primary) => backend.integrations.settingsAccess(home, primary),
    getAssistantMemory: (...args) => backend.getAssistantMemory(...args),
    changeAssistantMemory: (...args) => backend.changeAssistantMemory(...args),
    getAssistantPreferences: (...args) => backend.getAssistantPreferences(...args),
    changeAssistantPreference: (...args) => backend.changeAssistantPreference(...args),
    assistantFolder: async () => backend.assistantFolder(),
    testNotification: (topic: string, token: string) => backend.testNotification(topic, token),
    startNewSession: (...args) => backend.startNewSession(...args),
    getAssistantInstructions: id => backend.getAssistantInstructions(id),
    getAssistantTracking: id => backend.getAssistantTracking(id),
    getDashboard: () => backend.dashboard.snapshot(),
    answerDashboardItem: byUser((input, device) => backend.dashboard.answer(input, device)),
    keepDashboardItems: byUser((input, device) => backend.dashboard.keep(input, device)),
    askBackDashboardItem: byUser((input, device) => backend.dashboard.askBack(input, device)),
    resendDashboardAnswer: (id) => backend.dashboard.resend(id),
    holdOnDashboard: (...args) => backend.dashboard.hold(...args),
    dismissDashboardItem: (id) => backend.dashboard.dismiss(id),
    reopenDashboardItem: (id) => backend.dashboard.reopen(id),
    startDashboardItem: byUser((id) => backend.dashboard.start(id)),
    answerQuestionLater: (id) => backend.dashboard.answerLater(id),
    setQuestionMode: (...args) => backend.dashboard.setMode(...args),
    getAssistantPresetUpdate: id => backend.getAssistantPresetUpdate(id),
    keepAssistantInstructions: (id, version) => backend.keepAssistantInstructions(id, version),
    sendMessage: (threadId: string, text: string, attachments?: AttachmentUpload[], duringSetup?: boolean, plainNames?: number[]) => backend.sendUserMessage(threadId, text, attachments, duringSetup, plainNames),
    startUpload: (size: number) => backend.startUpload(size),
    uploadChunk: (id: string, offset: number, data: string) => backend.uploadChunk(id, offset, data),
    cancelUpload: (id: string) => backend.cancelUpload(id),
    getQueue: (threadId: string) => backend.getQueue(threadId),
    updateQueuedMessage: (id: string, patch: QueuedMessagePatch) => backend.updateQueuedMessage(id, patch),
    removeQueuedMessage: (id: string) => backend.removeQueuedMessage(id),
    reorderQueue: (threadId: string, ids: string[]) => backend.reorderQueue(threadId, ids),
    sendQueuedMessage: (id: string, how: QueueSend) => backend.sendQueuedMessage(id, how),
    resumeQueue: (threadId: string) => backend.resumeQueue(threadId),
    interruptThread: (threadId: string) => backend.interruptThread(threadId),
    setPermissionMode: (threadId: string, mode: PermissionMode) => backend.setPermissionMode(threadId, mode),
    setEffort: (threadId: string, effort: EffortLevel) => backend.setEffort(threadId, effort),
    setModel: (threadId: string, model: string) => backend.setModel(threadId, model),
    previewProviderSwitch: async (threadId, provider) => backend.previewProviderSwitch(threadId, provider),
    switchProvider: (threadId, to) => backend.switchProvider(threadId, to),
    previewRollback: (threadId, seq) => backend.previewRollback(threadId, seq),
    rollBack: (threadId, seq, state) => backend.rollbacks.run(threadId, seq, state),
    sideChat: async (threadId) => backend.sideChats.get(threadId),
    askSideChat: (threadId, question) => backend.sideChats.ask(threadId, question),
    stopSideChat: (threadId) => backend.sideChats.stop(threadId),
    closeSideChat: (threadId) => backend.sideChats.close(threadId),
    renameThread: (threadId: string, title: string) => backend.renameThread(threadId, title),
    regenerateTitle: (threadId: string) => backend.regenerateTitle(threadId),
    regenerateOpenTitles: () => backend.regenerateOpenTitles(),
    titlingThreads: () => backend.titlingThreads(),
    compactingThreads: () => backend.compactingThreads(),
    settleThread: (threadId: string) => backend.settleThread(threadId),
    unsettleThread: (threadId: string) => backend.unsettleThread(threadId),
    setAutoSettle: (threadId: string, on: boolean) => backend.setAutoSettle(threadId, on),
    setHideFromComputers: (threadId: string, hide: boolean) => backend.setHideFromComputers(threadId, hide),
    snoozeThread: (threadId: string, minutes: number) => backend.snoozeThread(threadId, minutes),
    unsnoozeThread: (threadId: string) => backend.unsnoozeThread(threadId),
    deleteThread: (threadId: string, removeWorktree: boolean) => backend.deleteThread(threadId, removeWorktree),
    composerCommands: (threadId: string) => backend.composerCommands(threadId),
    getEvents: (threadId: string, held?: EventsHeld) => (held ? backend.eventsSince(threadId, held) : backend.getEvents(threadId)),
    searchThreads: (query: string) => backend.searchThreads(query),
    toolImage: (threadId: string, name: string) => backend.toolImage(threadId, name),
    toolOutput: (threadId: string, seq: number, toolId: string) => backend.toolOutput(threadId, seq, toolId),
    addLink: (threadId: string, target: string, role?: LinkRole) => backend.addLink(threadId, target, role, "user"),
    removeLink: (threadId: string, linkId: string) => backend.removeLink(threadId, linkId, "user"),
    setLinkRole: (threadId: string, linkId: string, role: LinkRole) => backend.setLinkRole(threadId, linkId, role, "user"),
    setAutoReview: (threadId: string, linkId: string, on: boolean) => backend.setAutoReview(threadId, linkId, on),
    setConflictResolution: (threadId: string, linkId: string, on: boolean) => backend.setConflictResolution(threadId, linkId, on),
    dashboardLive: (looking: boolean) => backend.dashboardLive(looking === true),
    latestReply: (threadId: string) => backend.latestReply(threadId),
    markThreadSeen: (threadId: string, silentReplySeq?: number) => backend.markThreadSeen(threadId, silentReplySeq),
    dismissAlert: (id, stamp) => {
      if (typeof id !== "string" || typeof stamp !== "string" || !stamp) throw new Error("Invalid alert.");
      if (id.startsWith("paired/")) backend.desktops.dismissRemote(id, stamp);
      else backend.desktops.dismiss(id, stamp, true);
    },
    pendingApprovals: () => backend.pendingApprovals(),
    resolveApproval: (id: string, allow: boolean, message?: string) => backend.resolveApproval(id, allow, message),
    answerQuestion: (id: string, answers: Record<string, string>) => backend.answerQuestion(id, answers),
    liveTasks: () => backend.liveTasks(),
    stopTask: (threadId: string, taskId: string) => backend.stopTask(threadId, taskId),
    backgroundTask: (threadId: string, toolUseId: string) => backend.backgroundTask(threadId, toolUseId),
    openThreadIn: async (threadId: string, target: OpenTarget) => {
      const thread = backend.getThread(threadId);
      if (!thread) throw new Error("That thread no longer exists.");
      // Until its worktree exists, a worktree thread's cwd is the project's own checkout, which isn't the thread's to open.
      if (thread.workspace === "worktree" && !thread.worktreePath) throw new Error("This thread's worktree hasn't been created.");
      // A worktree removed by hand has no folder to open.
      if (!existsSync(thread.cwd)) throw new Error(`${thread.cwd} doesn't exist.`);
      if (target === "finder") return host.openPath(thread.cwd);
      return host.launch(await openCommand(target, backend.getSettings(), thread.cwd));
    },
    hostPlatform: () => process.platform,
    listTerminals: async () => process.platform === "linux" ? installedTerminals() : openPresets("terminal", process.platform).map((p) => p.id),
    openAttachment: (threadId: string, path: string) => host.openPath(backend.attachmentPath(threadId, path)),
    readAttachment: (threadId: string, path: string) => {
      const file = backend.attachmentPath(threadId, path);
      // Sent whole as base64 in one reply, so a big one isn't read at all.
      checkRemoteDownload(basename(file), statSync(file).size);
      return readFileSync(file).toString("base64");
    },
    previewAttachment: async (threadId: string, path: string) => {
      const file = backend.attachmentPath(threadId, path);
      if (!canPreviewText(file)) throw new Error("No text preview for this file.");
      return readTextPreview(file);
    },
    previewLocalImage: (src: string, threadId: string) => previewLocalImage(src, homedir(), backend.getThread(threadId)?.cwd),
    previewLocalFile: (url: string) => previewLocalFile(url, { home: homedir(), ...backend.localFileRoots() }),

    reviewCommits: (id) => backend.reviewCommits(id),
    reviewList: (id, source) => backend.reviewList(id, source),
    reviewFile: (id, request) => backend.reviewFile(id, request),
    viewedPaths: (id) => backend.viewedPaths(id),
    setViewed: (id, key, text, mode) => backend.setViewed(id, key, text, mode),
    turnChanges: (threadId) => backend.turnChanges(threadId),
    getChanges: (threadId: string) => backend.getChanges(threadId),
    getFileDiff: (threadId: string, section: ChangeSection, path: string, untracked: boolean) => backend.getFileDiff(threadId, section, path, untracked),
    changeTotals: () => backend.changeTotals(),
    draftCommitPr: (threadId: string, write?: boolean) => backend.draftCommitPr(threadId, write !== false),
    commitAndPr: (threadId: string, request: CommitPrRequest) => backend.commitAndPr(threadId, request),

    listDiskWorktrees: () => backend.listDiskWorktrees(),
    measureWorktree: (path: string, refresh?: boolean) => backend.measureWorktree(path, refresh),
    getStorage: (scope: StorageScope, refresh?: boolean) => backend.getStorage(scope, refresh),
    removeDiskWorktree: (path: string) => backend.removeDiskWorktree(path),
    pruneMissingWorktrees: () => backend.pruneMissingWorktrees(),
    getBuildOutput: (refresh?: boolean) => backend.getBuildOutput(refresh),
    clearBuildOutput: (threadId: string) => backend.clearBuildOutput(threadId),
    getDiskSpace: () => backend.space.check(),
    dismissDiskWarning: () => backend.space.dismiss(),

    getBrowser: (threadId: string) => backend.getBrowser(threadId),
    navigateBrowser: (threadId: string, navigation: BrowserNavigation) => backend.navigateBrowser(threadId, navigation),
    closeBrowser: (threadId: string) => backend.closeBrowser(threadId),
    placeBrowser: (threadId: string, rect: BrowserRect | null) => backend.placeBrowser(threadId, rect),
    setBrowserViewport: (threadId: string, viewport: BrowserViewport) => backend.setBrowserViewport(threadId, viewport),

    getUsage: () => backend.getUsage(),
    getUsageHistory: (since: number) => backend.getUsageHistory(since),
    getCodexHistory: (since: number) => backend.getCodexHistory(since),
    getPrOutcomes: (since: number) => backend.getPrOutcomes(since),
    listSchedules: () => backend.listSchedules(),
    createSchedule: (input: ScheduleInput) => backend.createSchedule(input),
    updateSchedule: (id: string, input: ScheduleInput) => backend.scheduleTools.withOwner(id, () => backend.updateSchedule(id, input), true),
    setSchedulePaused: (id: string, paused: boolean) => paused ? backend.setSchedulePaused(id, true)
      : backend.scheduleTools.withOwner(id, () => backend.setSchedulePaused(id, false), true),
    deleteSchedule: (id: string) => backend.deleteSchedule(id),
    runScheduleNow: (id: string) => backend.runScheduleNow(id),

    respondDecision: (response: import("@shared/workDecision").DecisionResponse) => backend.respondDecision(response),
    listPrAssignments: () => backend.listPrAssignments(),
    getSettings: () => backend.getSettings(),
    providerStatus: async (includeModels) => {
      const status = backend.providerStatus();
      const codex = status.find((s) => s.provider === "codex");
      if (includeModels === true && codex?.installed && backend.getSettings().providers.includes("codex")) {
        codex.models = await codexModels();
      }
      return status;
    },
    updateSettings: async (patch: Partial<Settings>, base?: Partial<Settings>) => {
      const settings = await backend.updateSettings(patch, base);
      if (patch.readAloud === false && !backend.getSettings().readAloud) host.readAloud?.reset();
      return settings;
    },

    themeState: (device?: string) => backend.themes.state(device),
    chooseTheme: (choice: ThemeChoice | null, where: "shared" | "device", device?: string) => {
      if (where !== "shared" && where !== "device") throw new Error("Pick a theme for every device or for this one.");
      if (where === "device" && device === undefined) throw new Error("Only a paired device can have a theme of its own.");
      backend.themes.choose(choice, where === "device" ? { device } : {});
      return backend.themes.state(device);
    },
    deleteTheme: (id: string) => backend.themes.delete(id),
    themeImage: (file: string) => backend.themes.image(file),
    setThemeImage: (choice: ThemeChoice, data: string | null, device?: string) => {
      backend.themes.setImage(choice, data === null ? null : Buffer.from(data, "base64"), device);
      return backend.themes.state(device);
    },

    listTemplates: () => backend.listTemplates(),
    reviewAssistantSettings: (id: string) => backend.reviewAssistantSettings(id),
    cancelAssistantSettings: (id: string) => backend.cancelAssistantSettings(id),
    approveAssistantSettings: byUser((id: string, text: string, creationName?: string) => backend.approveAssistantSettings(id, text, creationName)),
    approveWorkerRole: byUser((id: string, draft: TemplateInput) => backend.approveWorkerRole(id, draft)),
    createTemplate: (input: TemplateInput) => backend.createTemplate(input),
    updateTemplate: (id: string, input: Partial<TemplateInput>) => backend.updateTemplate(id, input),
    deleteTemplate: (id: string, expectedUpdatedAt?: number) => backend.deleteTemplate(id, expectedUpdatedAt),

    relaunchInfo: () => host.relaunch?.info() ?? Promise.resolve(null),
    buildForRelaunch: (branch: string) => host.relaunch?.build(branch) ?? noRelaunch(),
    relaunch: (confirmed: string | null, macSeal?: string) => host.relaunch?.relaunch(confirmed, macSeal) ?? noRelaunch(),

    speechState: async () => host.speech.state(),
    prepareSpeech: async () => host.speech.prepare(voiceModel(backend)),
    transcribe: async (audio, context) =>
      host.speech.transcribe(voiceModel(backend), decodePcm16(audio), speechPrompt(backend, context)),
    readAloudState: async () => host.readAloud?.state() ?? { status: "idle" },
    spokenBrief: (threadId: string, seq: number) => backend.spokenBrief(threadId, seq),
    prepareReadAloud: async (renew = false) => {
      const engine = readAloudEngine(backend, host);
      // Don't repeatedly download a broken archive in the background. An explicit prepare or speech retries.
      if (!renew || engine.state().status !== "failed") engine.prepare();
    },
    readAloud: async (text: string, voice: ReadAloudVoice, reading: string) => {
      if (typeof text !== "string" || typeof reading !== "string") throw new Error("Read aloud needs the text to speak.");
      return (await readAloudEngine(backend, host).speak(text, voice, reading)).toString("base64");
    },
    desktop: (action: import("@shared/desktop").DesktopAction) => {
      if (actsElsewhere(action)) backend.userActive();
      return backend.desktops.ui(action);
    },
    getRemoteAccess: () => (host.remote ?? noRemote()).state(),
    updateRemoteAccess: (patch: RemoteAccessPatch) => (host.remote ?? noRemote()).update(patch),
    startRemotePairing: () => (host.remote ?? noRemote()).startPairing(),
    revokeRemoteDevice: (id: string | null) => (host.remote ?? noRemote()).revoke(id),
    createVoiceToken: () => (host.remote ?? noRemote()).createVoiceToken(),
    revokeVoiceToken: () => (host.remote ?? noRemote()).revokeVoiceToken(),
    createGlassesToken: () => (host.remote ?? noRemote()).createGlassesToken(),
    revokeGlassesToken: () => (host.remote ?? noRemote()).revokeGlassesToken(),
    perfStats: async (): Promise<MainPerfStats> => {
      const own = perf.sample();
      const fromMain = host.mainPerf ? await host.mainPerf() : null;
      return { at: Date.now(), main: fromMain?.main ?? own, backend: fromMain ? own : null, ...machineLoad(), processes: fromMain?.processes ?? null };
    },
    recordPerfTrace: async (seconds: number) => {
      if (!host.recordTrace) throw new Error("Recording a trace is only possible in the Nimis app.");
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) throw new Error("A trace lasts 1 to 60 seconds.");
      // The trace doesn't name the backend's JavaScript functions, so profile this process alongside it.
      const stopProfile = await startCpuProfile();
      let profile: object = {};
      const path = await host.recordTrace(seconds).finally(async () => {
        profile = await stopProfile();
      });
      writeFileSync(`${path.replace(/\.json$/, "")}-backend.cpuprofile`, JSON.stringify(profile));
      return path;
    },
  };
}
